import { chmod, mkdir, readdir, readFile, rm, stat, statfs, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { ProgramStatus } from '@izoom/shared';
import { newId, newSecret } from './auth.ts';
import type { Db } from './db.ts';
import type { Encoder, LiveProcess } from './encoder.ts';
import { HttpError } from './errors.ts';
import type { Media } from './livekit.ts';
import { meetingById, type MeetingRow } from './meetings.ts';

export interface RunRow { id: string; meeting_id: string; egress_id: string; started_at: number; ended_at: number | null; key: string | null }
export interface RecordingRow {
  id: string; meeting_id: string | null; host_user_id: string; title: string; status: 'recording' | 'processing' | 'ready' | 'failed';
  started_at: number; stopped_at: number | null; duration_ms: number; size: number; share_key: string | null; keep: number;
}
interface Segment { file: string; start: number; end: number }

/** 解析 egress 的完整播放列表；每个切片都带绝对时间 */
export function parseSegments(playlist: string): Segment[] {
  const segments: Segment[] = [];
  let start = NaN;
  let duration = 0;
  for (const line of playlist.split('\n').map((l) => l.trim())) {
    if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) start = Date.parse(line.slice(25));
    else if (line.startsWith('#EXTINF:')) duration = parseFloat(line.slice(8)) * 1000;
    else if (line && !line.startsWith('#')) {
      if (!Number.isNaN(start)) segments.push({ file: line, start, end: start + duration });
      start += duration;
    }
  }
  return segments;
}

/** 选出录像时间段内的切片。开头只取按下录制之后才开始的切片，不把之前说的话录进去；结尾按时长截断 */
export function selectSegments(segments: Segment[], from: number, to: number): { files: string[]; ms: number } {
  const chosen = segments.filter((s) => s.start >= from && s.start < to);
  const total = chosen.reduce((sum, s) => sum + s.end - s.start, 0);
  const overhang = Math.max(0, (chosen.at(-1)?.end ?? 0) - to);
  return { files: chosen.map((s) => s.file), ms: Math.round(total - overhang) };
}

const GB = 1024 ** 3;
const DISK = { start: 20 * GB, stop: 5 * GB };
/** 没有录像需要时，直播切片只留最近这么久 */
const LIVE_KEEP = 120_000;
/** 房间空了之后等多久才停止录播；服务重启、集体掉线时能接着录 */
const EMPTY_GRACE = 90_000;
const MAX_FAILURES = 3;

interface Live { process: LiveProcess; key: string; run: string; ready: boolean }
interface Work { chain: Promise<void>; queued: boolean; live?: Live; emptySince?: number; failures: number; retryAt: number; prunedAt: number; last: string }

export interface ProgramOptions {
  db: Db;
  media: Media;
  encoder: Encoder;
  dataDir: string;
  retentionDays: number;
  /** 录播状态变了 */
  changed: (meetingId: string) => void;
  /** 告诉主持人出了什么问题 */
  notice: (meetingId: string, text: string) => void;
  onError: (error: unknown) => void;
  freeBytes?: () => Promise<number>;
}

/**
 * 录制和直播。每场会议最多一路画面合成，持续写 2 秒一段的切片：直播拿去转码，录像结束后由切片拼成 MP4。
 * 想要的状态在库里，reconcile 反复把实际状态往上面靠，所以进程重启或合成中断后都能接着来。
 */
export class Program {
  readonly #o: ProgramOptions;
  readonly #work = new Map<string, Work>();
  #timers: NodeJS.Timeout[] = [];

  constructor(options: ProgramOptions) { this.#o = options; }

  get #programDir() { return path.join(this.#o.dataDir, 'program'); }
  get #liveDir() { return path.join(this.#o.dataDir, 'live'); }
  recordingFile(id: string) { return path.join(this.#o.dataDir, 'recordings', `${id}.mp4`); }

  async start(): Promise<void> {
    // 上次留下的直播输出已经没有进程在写
    await rm(this.#liveDir, { recursive: true, force: true });
    await Promise.all([this.#programDir, this.#liveDir, path.join(this.#o.dataDir, 'recordings')].map((dir) => mkdir(dir, { recursive: true })));
    this.#timers = [
      setInterval(() => this.tick(), 2000),
      setInterval(() => void this.expire().catch(this.#o.onError), 3600_000),
    ];
    this.tick();
    void this.expire().catch(this.#o.onError);
  }

  close(): void {
    for (const timer of this.#timers) clearInterval(timer);
    for (const work of this.#work.values()) work.live?.process.stop();
  }

  /** 所有还有事要做的会议 */
  tick(): void {
    const rows = this.#o.db.prepare(`
      SELECT id AS id FROM meetings WHERE live_on = 1
      UNION SELECT meeting_id FROM recordings WHERE status IN ('recording', 'processing') AND meeting_id IS NOT NULL
      UNION SELECT meeting_id FROM runs`).all() as { id: string }[];
    for (const { id } of rows) this.poke(id);
  }

  poke(meetingId: string): void {
    const work = this.#get(meetingId);
    if (work.queued) return;
    work.queued = true;
    work.chain = work.chain.then(async () => {
      work.queued = false;
      await this.#reconcile(meetingId, work);
    }).catch(this.#o.onError);
  }

  /** 等当前排队的工作做完（测试用） */
  async settled(meetingId: string): Promise<void> { await this.#get(meetingId).chain; }

  // —— 主持人的操作 ——

  async startRecording(meeting: MeetingRow): Promise<void> {
    if (this.#activeRecording(meeting.id)) return;
    if ((await this.#free()) < DISK.start) throw new HttpError(507, 'disk-full', '服务器磁盘空间不足，不能录制。请先删除一些旧录像');
    // 等待期间可能已被另一位主持人启动
    if (this.#activeRecording(meeting.id)) return;
    this.#o.db.prepare(`INSERT INTO recordings (id, meeting_id, host_user_id, title, status, started_at) VALUES (?, ?, ?, ?, 'recording', ?)`)
      .run(newId(), meeting.id, meeting.host_user_id, meeting.title, Date.now());
    this.#resume(meeting.id);
  }

  stopRecording(meetingId: string): void {
    this.#o.db.prepare(`UPDATE recordings SET status = 'processing', stopped_at = ? WHERE meeting_id = ? AND status = 'recording'`).run(Date.now(), meetingId);
    this.poke(meetingId);
  }

  setLive(meetingId: string, on: boolean): void {
    this.#o.db.prepare('UPDATE meetings SET live_on = ? WHERE id = ?').run(on ? 1 : 0, meetingId);
    if (on) this.#resume(meetingId);
    else this.poke(meetingId);
  }

  status(meetingId: string): { recording: ProgramStatus; live: ProgramStatus; liveId: string | null } {
    const run = this.#activeRun(meetingId);
    const live = this.#work.get(meetingId)?.live;
    return {
      recording: !this.#activeRecording(meetingId) ? 'off' : run ? 'on' : 'starting',
      live: !meetingById(this.#o.db, meetingId)?.live_on ? 'off' : live?.ready ? 'on' : 'starting',
      liveId: live?.ready ? live.key.slice(0, 8) : null,
    };
  }

  /** 合成页的钥匙属于哪场会议；合成结束后作废 */
  recorderMeeting(key: string): string | undefined {
    return (this.#o.db.prepare('SELECT meeting_id FROM runs WHERE key = ? AND ended_at IS NULL').get(key) as { meeting_id: string } | undefined)?.meeting_id;
  }

  /** 观众播放列表所在目录和地址里的钥匙 */
  liveOutput(meetingId: string): { dir: string; key: string } | null {
    const live = this.#work.get(meetingId)?.live;
    return live?.ready ? { dir: path.join(this.#liveDir, live.key), key: live.key } : null;
  }

  async deleteRecording(row: RecordingRow): Promise<void> {
    if (row.status === 'recording' || row.status === 'processing') throw new HttpError(409, 'busy', '录像还没处理完');
    this.#o.db.prepare('DELETE FROM recordings WHERE id = ?').run(row.id);
    await rm(this.recordingFile(row.id), { force: true });
  }

  expiresAt(row: RecordingRow): number { return row.started_at + this.#o.retentionDays * 24 * 3600_000; }

  async expire(): Promise<void> {
    const before = Date.now() - this.#o.retentionDays * 24 * 3600_000;
    const rows = this.#o.db.prepare(`SELECT * FROM recordings WHERE keep = 0 AND status IN ('ready', 'failed') AND started_at < ?`).all(before);
    for (const row of rows as unknown as RecordingRow[]) await this.deleteRecording(row);
  }

  // —— 内部 ——

  #get(meetingId: string): Work {
    let work = this.#work.get(meetingId);
    if (!work) this.#work.set(meetingId, (work = { chain: Promise.resolve(), queued: false, failures: 0, retryAt: 0, prunedAt: 0, last: '' }));
    return work;
  }

  #resume(meetingId: string): void {
    const work = this.#get(meetingId);
    work.failures = 0;
    work.retryAt = 0;
    this.poke(meetingId);
  }

  async #free(): Promise<number> {
    if (this.#o.freeBytes) return this.#o.freeBytes();
    const { bavail, bsize } = await statfs(this.#o.dataDir);
    return bavail * bsize;
  }

  #activeRecording = (meetingId: string) =>
    this.#o.db.prepare(`SELECT * FROM recordings WHERE meeting_id = ? AND status = 'recording'`).get(meetingId) as unknown as RecordingRow | undefined;

  #activeRun = (meetingId: string) =>
    this.#o.db.prepare('SELECT * FROM runs WHERE meeting_id = ? AND ended_at IS NULL').get(meetingId) as unknown as RunRow | undefined;

  async #reconcile(meetingId: string, work: Work): Promise<void> {
    const { db, media } = this.#o;
    const meeting = meetingById(db, meetingId);
    if (meeting?.status === 'live') work.emptySince = undefined;
    else {
      work.emptySince ??= Date.now();
      if (!meeting || meeting.status === 'ended' || Date.now() - work.emptySince > EMPTY_GRACE) this.#stopAll(meetingId);
    }
    let run = this.#activeRun(meetingId);

    if (run) {
      const { running, error } = await media.egressState(run.egress_id);
      if (!running) {
        db.prepare('UPDATE runs SET ended_at = ? WHERE id = ?').run(Date.now(), run.id);
        const lasted = Date.now() - run.started_at;
        // 稳定运行过一阵的，之前的失败不再计入；刚启动就退出的也算失败，避免反复空转
        if (lasted > 300_000) work.failures = 0;
        if (error) this.#o.onError(new Error(`画面合成中断：${error}`));
        if (error || lasted < 20_000) this.#failed(work);
        run = undefined;
      }
    }

    // 上面等待期间开关可能变了，重新读
    const wantLive = () => !!meetingById(db, meetingId)?.live_on;
    const want = () => meetingById(db, meetingId)?.status === 'live' && (wantLive() || !!this.#activeRecording(meetingId));
    if (want() && !run) {
      if (work.failures >= MAX_FAILURES) {
        this.#stopAll(meetingId);
        await media.stopRoomEgress(meetingId);
        this.#o.notice(meetingId, '录制和直播启动失败，已停止。可能是同时进行的场次太多，请稍后再试');
      } else if (Date.now() >= work.retryAt) {
        run = await this.#startRun(meetingId, work);
      }
    } else if (!want() && run) {
      await media.stopEgress(run.egress_id);
    }

    await this.#reconcileLive(work, wantLive() ? run : undefined);
    if (this.#activeRecording(meetingId) && (await this.#free()) < DISK.stop) {
      this.stopRecording(meetingId);
      this.#o.notice(meetingId, '服务器磁盘快满了，录制已自动停止');
    }
    await this.#finalize(meetingId);
    if (Date.now() - work.prunedAt > 30_000) {
      work.prunedAt = Date.now();
      await this.#prune(meetingId);
    }

    const now = JSON.stringify(this.status(meetingId));
    if (now !== work.last) {
      work.last = now;
      this.#o.changed(meetingId);
    }
  }

  #stopAll(meetingId: string): void {
    this.#o.db.prepare('UPDATE meetings SET live_on = 0 WHERE id = ?').run(meetingId);
    this.#o.db.prepare(`UPDATE recordings SET status = 'processing', stopped_at = ? WHERE meeting_id = ? AND status = 'recording'`).run(Date.now(), meetingId);
  }

  #failed(work: Work): void {
    work.failures++;
    work.retryAt = Date.now() + 3000 * work.failures;
  }

  async #startRun(meetingId: string, work: Work): Promise<RunRow | undefined> {
    const id = newId();
    const key = newSecret();
    const dir = path.join(this.#programDir, id);
    // 大家都在分组里时主会场是空的，没有可合成的画面；等人回来再开始，不算失败
    if (!(await this.#o.media.isActive(meetingId))) return undefined;
    // 上次启动请求超时，其实可能已经启动了；没人管的合成会占着名额，先清掉
    if (work.failures > 0) await this.#o.media.stopRoomEgress(meetingId);
    await mkdir(dir, { recursive: true });
    // 录制容器以另一个用户身份写入；上层 data/ 目录只有本用户能进
    await chmod(dir, 0o777);
    try {
      const egressId = await this.#o.media.startEgress(meetingId, id, key);
      this.#o.db.prepare('INSERT INTO runs (id, meeting_id, egress_id, started_at, key) VALUES (?, ?, ?, ?, ?)').run(id, meetingId, egressId, Date.now(), key);
      return this.#activeRun(meetingId);
    } catch (error) {
      this.#o.onError(error);
      this.#failed(work);
      await rm(dir, { recursive: true, force: true });
      return undefined;
    }
  }

  async #reconcileLive(work: Work, run: RunRow | undefined): Promise<void> {
    const old = work.live;
    if (old && (old.run !== run?.id || old.process.exited)) {
      old.process.stop();
      work.live = undefined;
      await rm(path.join(this.#liveDir, old.key), { recursive: true, force: true });
    }
    if (run && !work.live) {
      const playlist = path.join(this.#programDir, run.id, 'live.m3u8');
      if (!(await exists(playlist))) return;
      // 每次重启转码都换新目录：切片编号会从头开始，沿用旧地址会让播放器错乱
      const key = newSecret();
      work.live = { key, run: run.id, ready: false, process: await this.#o.encoder.startLive(playlist, path.join(this.#liveDir, key)) };
    }
    if (work.live && !work.live.ready) {
      const dir = path.join(this.#liveDir, work.live.key);
      work.live.ready = (await exists(path.join(dir, '540p.m3u8'))) && (await exists(path.join(dir, '360p.m3u8')));
    }
  }

  #runs = (meetingId: string) => this.#o.db.prepare('SELECT * FROM runs WHERE meeting_id = ? ORDER BY started_at').all(meetingId) as unknown as RunRow[];

  async #segments(run: RunRow): Promise<Segment[]> {
    const dir = path.join(this.#programDir, run.id);
    const text = await readFile(path.join(dir, 'index.m3u8'), 'utf8').catch(() => '');
    return parseSegments(text).map((s) => ({ ...s, file: path.join(dir, path.basename(s.file)) }));
  }

  async #finalize(meetingId: string): Promise<void> {
    const rows = this.#o.db.prepare(`SELECT * FROM recordings WHERE meeting_id = ? AND status = 'processing'`).all(meetingId);
    for (const recording of rows as unknown as RecordingRow[]) {
      const stoppedAt = recording.stopped_at!;
      const runs = this.#runs(meetingId).filter((r) => r.started_at < stoppedAt && (r.ended_at ?? Infinity) > recording.started_at);
      const segments = (await Promise.all(runs.map((r) => this.#segments(r)))).flat();
      // 最后一段可能还在写；等它落盘，最多等一分钟
      const flushed = runs.every((r) => r.ended_at !== null) || (segments.at(-1)?.end ?? 0) >= stoppedAt;
      if (!flushed && Date.now() - stoppedAt < 60_000) continue;

      const { files, ms } = selectSegments(segments, recording.started_at, stoppedAt);
      const output = this.recordingFile(recording.id);
      try {
        if (files.length === 0) throw new Error('没有录到内容');
        await this.#o.encoder.concat(files, ms / 1000, output);
        const { size } = await stat(output);
        this.#o.db.prepare(`UPDATE recordings SET status = 'ready', duration_ms = ?, size = ? WHERE id = ?`).run(ms, size, recording.id);
      } catch (error) {
        this.#o.onError(error);
        this.#o.db.prepare(`UPDATE recordings SET status = 'failed' WHERE id = ?`).run(recording.id);
        this.#o.notice(meetingId, '录像没有生成成功');
      }
    }
  }

  /** 删掉不再需要的切片。生成失败的录像保留切片，以便人工抢救 */
  async #prune(meetingId: string): Promise<void> {
    const needed = this.#o.db.prepare(`SELECT * FROM recordings WHERE meeting_id = ? AND status != 'ready'`).all(meetingId) as unknown as RecordingRow[];
    const overlaps = (start: number, end: number) => needed.some((r) => start < (r.stopped_at ?? Infinity) && end > r.started_at);
    for (const run of this.#runs(meetingId)) {
      const dir = path.join(this.#programDir, run.id);
      if (run.ended_at !== null) {
        if (overlaps(run.started_at, run.ended_at)) continue;
        await rm(dir, { recursive: true, force: true });
        this.#o.db.prepare('DELETE FROM runs WHERE id = ?').run(run.id);
        continue;
      }
      const present = new Set(await readdir(dir).catch(() => []));
      for (const s of await this.#segments(run)) {
        if (present.has(path.basename(s.file)) && s.end < Date.now() - LIVE_KEEP && !overlaps(s.start, s.end)) await unlink(s.file).catch(() => {});
      }
    }
  }
}

const exists = (file: string) => stat(file).then(() => true, () => false);
