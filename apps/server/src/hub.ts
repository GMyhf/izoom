import type { WebSocket } from 'ws';
import {
  BREAKOUT_MAX, canAssignRole, canChat, canDraw, canManage, CHAT_MAX, CLOSE, GLOSSARY_MAX, isManager, POLL_MAX, QUESTION_MAX, REACTIONS,
  type ChatMessage, type ClientMessage, type Command, type MeetingState, type Person, type Poll, type Question, type ServerMessage,
} from '@izoom/shared';
import { Gate, type Load } from './bandwidth.ts';
import { Boards } from './board.ts';
import type { Captions } from './captions.ts';
import type { Db } from './db.ts';
import { HttpError } from './errors.ts';
import { Ink } from './ink.ts';
import type { Media } from './livekit.ts';
import {
  breakoutOf, meetingById, participantById, participantByTicket, rightsOf, roomName, settingsOf, updateSettings,
  type MeetingRow, type ParticipantRow,
} from './meetings.ts';
import type { Program } from './program.ts';

interface Bucket { tokens: number; at: number }
interface Conn {
  socket: WebSocket; meetingId: string; identity: string; alive: boolean;
  /** 以下三项是库里状态的缓存，用于高频消息；身份变化时更新 */
  viewer: boolean; admitted: boolean; room: number;
  commands: Bucket; realtime: Bucket;
}

const HELLO_TIMEOUT = 10_000;
const PING_INTERVAL = 25_000;
/** 每条连接的频率上限：可突发 burst 条，之后每秒 rate 条。书写类消息频繁，单独计算 */
const COMMANDS = { burst: 20, rate: 4 };
const REALTIME = { burst: 60, rate: 30 };
const REALTIME_TYPES = new Set(['board', 'cursor', 'ink']);
/** 换组后仍留在旧房间的人，过这么久由服务器断开 */
const EVICT_DELAY = 10_000;

function take(bucket: Bucket, { burst, rate }: { burst: number; rate: number }): boolean {
  const now = Date.now();
  bucket.tokens = Math.min(burst, bucket.tokens + ((now - bucket.at) / 1000) * rate);
  bucket.at = now;
  if (bucket.tokens < 1) return false;
  bucket.tokens--;
  return true;
}
const isRoom = (value: unknown, max: number): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= max;
/** 观众短暂断线时，播放列表继续可用这么久 */
const VIEWER_GRACE = 30_000;
/** 拿到入会令牌、还没连上的人，座位保留这么久 */
const SEAT_TTL = 20_000;

const deny = (message = '没有权限'): never => { throw new HttpError(403, 'forbidden', message); };
const str = (value: unknown): string => (typeof value === 'string' ? value : deny('请求内容有误'));

/** 会议内的实时消息：谁在线、门禁、角色、举手、聊天、投票。数据都在库里，这里只保存连接。 */
export class Hub {
  readonly #db: Db;
  readonly #media: Media;
  readonly #onError: (error: unknown) => void;
  readonly #rooms = new Map<string, Map<string, Conn>>();
  readonly #dirty = new Set<string>();
  readonly #pinger: NodeJS.Timeout;
  readonly #program: () => Program;
  readonly #end: (meeting: MeetingRow) => Promise<void>;
  readonly #captions: Captions;
  readonly #lastSeen = new Map<string, number>();
  /** 录制页的连接，不算参会者 */
  readonly #recorders = new Map<string, Set<WebSocket>>();
  readonly #breakoutTimer: NodeJS.Timeout;
  readonly #maxParticipants: number;
  /** 正在进来的人：身份 → 拿到令牌的时间 */
  readonly #entering = new Map<string, number>();
  readonly boards: Boards;
  readonly ink = new Ink();
  /** 整台服务器共用一条上行，所以闸门也是全局的 */
  readonly gate: Gate;

  constructor(
    db: Db, media: Media, captions: Captions, program: () => Program, end: (meeting: MeetingRow) => Promise<void>,
    uplinkMbps: number, maxParticipants: number, onError: (error: unknown) => void,
  ) {
    this.#maxParticipants = maxParticipants;
    this.#program = program;
    this.#end = end;
    this.#captions = captions;
    this.gate = new Gate(uplinkMbps, () => this.#load());
    this.#db = db;
    this.boards = new Boards(db);
    this.#media = media;
    this.#onError = onError;
    this.#pinger = setInterval(() => this.#ping(), PING_INTERVAL);
    this.#pinger.unref();
    this.#breakoutTimer = setInterval(() => {
      for (const row of db.prepare('SELECT * FROM meetings WHERE breakout IS NOT NULL').all() as unknown as MeetingRow[]) {
        const { endsAt } = breakoutOf(row)!;
        if (endsAt !== null && endsAt <= Date.now()) this.#finishBreakout(row);
      }
    }, 1000);
    this.#breakoutTimer.unref();
  }

  accept(socket: WebSocket): void {
    let conn: Conn | undefined;
    const timer = setTimeout(() => socket.close(CLOSE.badTicket), HELLO_TIMEOUT);
    socket.on('error', () => socket.terminate());
    socket.on('pong', () => { if (conn) conn.alive = true; });
    socket.on('close', () => {
      clearTimeout(timer);
      if (conn && this.#rooms.get(conn.meetingId)?.get(conn.identity) === conn) {
        this.#drop(conn);
        this.#changed(conn.meetingId);
      }
    });
    socket.on('message', (data) => {
      let message: ClientMessage;
      try {
        message = JSON.parse(String(data));
        if (typeof message !== 'object' || message === null) throw new Error();
      } catch {
        return socket.close(1003);
      }
      if (!conn && message.type === 'recorder') {
        clearTimeout(timer);
        this.#acceptRecorder(socket, message.key);
      } else if (!conn) {
        conn = message.type === 'hello' ? this.#hello(socket, message.ticket) : undefined;
        if (conn) clearTimeout(timer);
        else socket.close(CLOSE.badTicket);
      } else if (message.type === 'cmd') {
        void this.#handle(conn, message.id, message.cmd);
      }
    });
  }

  /** 会议结束：通知所有人（包括等候室里的）并断开 */
  endMeeting(meetingId: string): void {
    for (const conn of this.#conns(meetingId)) conn.socket.close(CLOSE.ended);
    this.#rooms.delete(meetingId);
    this.boards.release(meetingId);
  }

  /** 库里的状态变了，稍后把最新状态发给大家；短时间内多次变化合并成一次 */
  changed(meetingId: string): void {
    this.#changed(meetingId);
  }

  /** 观众是否在线，或刚刚断开还在宽限期内 */
  isWatching(meetingId: string, identity: string): boolean {
    return !!this.#rooms.get(meetingId)?.has(identity) || Date.now() - (this.#lastSeen.get(identity) ?? 0) < VIEWER_GRACE;
  }

  isOnline(meetingId: string, identity: string): boolean { return !!this.#rooms.get(meetingId)?.has(identity); }

  /** 提示主持人和联席主持人 */
  notice(meetingId: string, text: string): void {
    for (const conn of this.#conns(meetingId)) {
      const person = participantById(this.#db, meetingId, conn.identity);
      if (person?.status === 'admitted' && isManager(person.role)) this.#send(conn, { type: 'notice', text });
    }
  }

  /** 还有没有座位。主持人没到时给他留一个；已经在会里的人（self）不重复计算 */
  hasSeat(meetingId: string, self?: string): boolean {
    const now = Date.now();
    for (const [identity, at] of this.#entering) if (now - at > SEAT_TTL) this.#entering.delete(identity);
    const rows = this.#db.prepare(`SELECT identity, role FROM participants WHERE meeting_id = ? AND status = 'admitted' AND role != 'viewer'`)
      .all(meetingId) as unknown as Pick<ParticipantRow, 'identity' | 'role'>[];
    const present = rows.filter(({ identity }) => this.isOnline(meetingId, identity) || this.#entering.has(identity));
    const reserved = present.some(({ role }) => role === 'host') ? 0 : 1;
    return present.filter(({ identity }) => identity !== self).length + reserved < this.#maxParticipants;
  }

  /** 已经发了入会令牌，先占住座位，免得一起点进来的人超出上限 */
  holdSeat(identity: string): void { this.#entering.set(identity, Date.now()); }

  fullText(then: string): string { return `会议已满（最多 ${this.#maxParticipants} 人），${then}`; }

  #load(): Load {
    const meetings = new Map<string, number>();
    let viewers = 0;
    for (const [id, room] of this.#rooms) {
      for (const conn of room.values()) {
        if (conn.viewer) viewers++;
        else if (conn.admitted) meetings.set(id, (meetings.get(id) ?? 0) + 1);
      }
    }
    return { meetings, viewers };
  }

  close(): void {
    clearInterval(this.#pinger);
    clearInterval(this.#breakoutTimer);
    this.boards.close();
    for (const sockets of this.#recorders.values()) for (const socket of sockets) socket.close(1012);
    for (const room of this.#rooms.values()) for (const conn of room.values()) conn.socket.close(1012);
    this.#rooms.clear();
  }

  // —— 连接 ——

  #conns(meetingId: string): Conn[] { return [...(this.#rooms.get(meetingId)?.values() ?? [])]; }

  #drop(conn: Conn): void {
    const room = this.#rooms.get(conn.meetingId);
    room?.delete(conn.identity);
    if (conn.viewer) this.#lastSeen.set(conn.identity, Date.now());
    if (room?.size === 0) this.#rooms.delete(conn.meetingId);
  }

  #hello(socket: WebSocket, ticket: unknown): Conn | undefined {
    const person = typeof ticket === 'string' ? participantByTicket(this.#db, ticket) : undefined;
    if (!person || person.status === 'new') return undefined;
    if (person.status === 'removed') {
      socket.close(CLOSE.removed);
      return undefined;
    }
    if (meetingById(this.#db, person.meeting_id)?.status === 'ended') {
      socket.close(CLOSE.ended);
      return undefined;
    }
    let room = this.#rooms.get(person.meeting_id);
    if (!room) this.#rooms.set(person.meeting_id, (room = new Map()));
    room.get(person.identity)?.socket.close(CLOSE.replaced);
    const conn: Conn = {
      socket, meetingId: person.meeting_id, identity: person.identity, alive: true,
      viewer: person.role === 'viewer', admitted: person.status === 'admitted', room: person.room,
      commands: { tokens: COMMANDS.burst, at: Date.now() }, realtime: { tokens: REALTIME.burst, at: Date.now() },
    };
    room.set(person.identity, conn);
    this.#entering.delete(person.identity);
    if (conn.viewer && person.client_hash) this.gate.connected(person.client_hash);
    if (conn.admitted) {
      this.#send(conn, { type: 'chat-history', messages: this.#history(person) });
      this.#sendCanvas(conn);
    }
    this.#changed(person.meeting_id);
    return conn;
  }

  #acceptRecorder(socket: WebSocket, key: unknown): void {
    const meetingId = typeof key === 'string' ? this.#program().recorderMeeting(key) : undefined;
    if (!meetingId) return socket.close(CLOSE.badTicket);
    let sockets = this.#recorders.get(meetingId);
    if (!sockets) this.#recorders.set(meetingId, (sockets = new Set()));
    sockets.add(socket);
    socket.on('close', () => {
      sockets.delete(socket);
      if (sockets.size === 0 && this.#recorders.get(meetingId) === sockets) this.#recorders.delete(meetingId);
    });
    this.#sendCanvas({ meetingId, viewer: false, room: 0, send: (message) => socket.send(JSON.stringify(message)) });
    this.#changed(meetingId);
  }

  /** 新连上或换了房间的人，补发当前的白板和批注 */
  #sendCanvas(target: Conn | { meetingId: string; viewer: boolean; room: number; send: (message: ServerMessage) => void }): void {
    if (target.viewer) return;
    const send = 'send' in target ? target.send : (message: ServerMessage) => this.#send(target, message);
    if (target.room === 0 && meetingById(this.#db, target.meetingId)?.board_open) {
      send({ type: 'board', full: true, elements: this.boards.all(target.meetingId) });
    }
    const ink = this.ink.current(roomName(target.meetingId, target.room));
    if (ink) send({ type: 'ink', full: true, ...ink });
  }

  /** 发给同一房间里的参会者；主会场的还要发给录制页 */
  #toRoom(meetingId: string, room: number, message: ServerMessage, except?: Conn): void {
    const text = JSON.stringify(message);
    for (const conn of this.#conns(meetingId)) {
      if (conn !== except && conn.admitted && !conn.viewer && conn.room === room && conn.socket.readyState === conn.socket.OPEN) conn.socket.send(text);
    }
    if (room === 0) for (const socket of this.#recorders.get(meetingId) ?? []) if (socket.readyState === socket.OPEN) socket.send(text);
  }

  /** 字幕只给主会场的参会者；录制页和观众不显示 */
  caption(meetingId: string, caption: Omit<Extract<ServerMessage, { type: 'caption' }>, 'type'>): void {
    for (const conn of this.#conns(meetingId)) if (conn.admitted && !conn.viewer && conn.room === 0) this.#send(conn, { type: 'caption', ...caption });
  }

  shareStarted(meetingId: string, room: number, identity: string, share: string): void {
    this.ink.shareStarted(roomName(meetingId, room), identity, share);
    this.#toRoom(meetingId, room, { type: 'ink', full: true, share, strokes: [] });
  }

  #ping(): void {
    for (const [identity, at] of this.#lastSeen) if (Date.now() - at > VIEWER_GRACE) this.#lastSeen.delete(identity);
    for (const room of this.#rooms.values()) {
      for (const conn of room.values()) {
        if (!conn.alive) {
          conn.socket.terminate();
          continue;
        }
        conn.alive = false;
        conn.socket.ping();
      }
    }
  }

  #send(conn: Conn, message: ServerMessage): void {
    if (conn.socket.readyState === conn.socket.OPEN) conn.socket.send(JSON.stringify(message));
  }

  // —— 状态广播 ——

  #changed(meetingId: string): void {
    if (this.#dirty.has(meetingId)) return;
    this.#dirty.add(meetingId);
    // 人多时合并得更久一些，避免每个人的进出都给所有人发一遍
    const delay = (this.#rooms.get(meetingId)?.size ?? 0) > 50 ? 300 : 30;
    setTimeout(() => {
      this.#dirty.delete(meetingId);
      try {
        this.#broadcast(meetingId);
      } catch (error) {
        this.#onError(error);
      }
    }, delay);
  }

  #broadcast(meetingId: string): void {
    const meeting = meetingById(this.#db, meetingId);
    const conns = this.#conns(meetingId);
    if (!meeting) return;
    const rows = new Map((this.#db.prepare('SELECT * FROM participants WHERE meeting_id = ?').all(meetingId) as unknown as ParticipantRow[])
      .map((row) => [row.identity, row]));
    const online = conns.flatMap((conn) => rows.get(conn.identity) ?? []);
    const brief = (row: ParticipantRow) => ({ identity: row.identity, name: row.name });
    for (const conn of conns) {
      const row = rows.get(conn.identity);
      conn.viewer = row?.role === 'viewer';
      conn.admitted = row?.status === 'admitted';
      const room = row?.room ?? 0;
      const moved = conn.room !== room;
      conn.room = room;
      if (moved && conn.admitted) this.#sendCanvas(conn);
    }
    const people = online.filter((p) => p.status === 'admitted' && p.role !== 'viewer').map((p): Person => ({
      ...brief(p), role: p.role, handAt: p.hand_at, speakAllowed: p.speak_allowed === 1, promoted: p.promoted === 1, room: p.room,
    }));
    const audience = online.filter((p) => p.status === 'admitted' && p.role === 'viewer').map((p) => ({ ...brief(p), handAt: p.hand_at }));
    const program = { ...this.#program().status(meetingId), viewers: audience.length, low: this.gate.low };
    const captions = { available: this.#captions.available, status: this.#captions.status(meeting), lang: meeting.caption_lang, glossary: '' };
    const { glossary } = this.#db.prepare('SELECT glossary FROM users WHERE id = ?').get(meeting.host_user_id) as { glossary: string };
    const questions = (this.#db.prepare('SELECT * FROM questions WHERE meeting_id = ? ORDER BY id DESC LIMIT 200').all(meetingId) as unknown as QuestionRow[]).reverse();
    const waiting = online.filter((p) => p.status === 'waiting').map(brief);
    const removed = [...rows.values()].filter((p) => p.status === 'removed').map(brief);
    const polls = this.#db.prepare('SELECT * FROM polls WHERE meeting_id = ? ORDER BY id').all(meetingId) as unknown as PollRow[];
    const votes = this.#db.prepare('SELECT v.* FROM votes v JOIN polls p ON p.id = v.poll_id WHERE p.meeting_id = ?').all(meetingId) as unknown as VoteRow[];
    const settings = settingsOf(meeting);

    for (const conn of conns) {
      const self = rows.get(conn.identity);
      if (self?.status === 'waiting') this.#send(conn, { type: 'waiting' });
      if (self?.status !== 'admitted') continue;
      const manager = isManager(self.role);
      const viewer = self.role === 'viewer';
      const state: MeetingState = {
        now: Date.now(),
        self: { identity: self.identity, role: self.role, ...rightsOf(self, meeting), draw: self.room > 0 || canDraw(self.role, settings), room: self.room },
        boardOpen: !viewer && meeting.board_open === 1, breakout: viewer ? null : breakoutOf(meeting),
        settings, program, captions: manager ? { ...captions, glossary } : captions,
        // 参会名单、投票是会议内部的事，不给观众；观众只需要知道自己是否举着手
        people: viewer ? [{ ...brief(self), role: 'viewer', handAt: self.hand_at, speakAllowed: false, promoted: false, room: 0 }] : people,
        polls: viewer ? [] : polls.map((p) => toPoll(p, votes.filter((v) => v.poll_id === p.id), self.identity, manager)),
        questions: questions.filter((q) => !viewer || q.answer !== null || q.identity === self.identity).map(toQuestion),
        audience: manager ? audience : [],
        watchPasscode: manager ? meeting.watch_passcode : null,
        waiting: manager ? waiting : [],
        removed: manager ? removed : [],
      };
      this.#send(conn, { type: 'state', state });
    }
    const recorders = this.#recorders.get(meetingId);
    if (recorders?.size) {
      const state: MeetingState = {
        now: Date.now(),
        self: { identity: '', role: 'participant', speak: false, share: false, draw: false, room: 0 },
        settings, program, captions, people: people.filter((p) => p.room === 0), boardOpen: meeting.board_open === 1,
        breakout: null, polls: [], questions: [], audience: [], watchPasscode: null, waiting: [], removed: [],
      };
      for (const socket of recorders) if (socket.readyState === socket.OPEN) socket.send(JSON.stringify({ type: 'state', state } satisfies ServerMessage));
    }
  }

  // —— 聊天 ——

  /** 只给进会之后的公开消息，加上与自己有关的私聊 */
  #history(person: ParticipantRow): ChatMessage[] {
    const rows = this.#db.prepare(`
      SELECT * FROM messages WHERE meeting_id = ? AND
        ((to_identity IS NULL AND created_at >= ? AND (audience = 1 OR ? = 0) AND (room = 0 OR (room = ? AND created_at >= ?))) OR from_identity = ? OR to_identity = ?)
      ORDER BY id DESC LIMIT 300`).all(person.meeting_id, person.admitted_at ?? 0, person.role === 'viewer' ? 1 : 0, person.room, person.room_since, person.identity, person.identity) as unknown as MessageRow[];
    return rows.reverse().map(toChat);
  }

  // —— 指令 ——

  async #handle(conn: Conn, id: number, cmd: Command): Promise<void> {
    let error: string | undefined;
    try {
      const ok = REALTIME_TYPES.has(cmd?.type) ? take(conn.realtime, REALTIME) : take(conn.commands, COMMANDS);
      if (!ok) throw new HttpError(429, 'too-fast', '操作太快了，请稍等');
      const meeting = meetingById(this.#db, conn.meetingId);
      const self = participantById(this.#db, conn.meetingId, conn.identity);
      // 每次都以库里的当前身份为准：刚被移出或撤职的人，已打开的连接也不能再操作
      if (!meeting || meeting.status === 'ended' || self?.status !== 'admitted') return deny();
      await this.#run(cmd, conn, meeting, self);
    } catch (e) {
      if (!(e instanceof HttpError)) this.#onError(e);
      error = e instanceof HttpError ? e.message : '服务器出错，请稍后再试';
    } finally {
      if (typeof id === 'number') this.#send(conn, { type: 'ack', id, error });
    }
  }

  async #run(cmd: Command, conn: Conn, meeting: MeetingRow, self: ParticipantRow): Promise<void> {
    const room = meeting.id;
    const db = this.#db;
    const set = (sql: string, identity: string, ...values: (string | number | null)[]) =>
      db.prepare(`UPDATE participants SET ${sql} WHERE meeting_id = ? AND identity = ?`).run(...values, room, identity);
    const requireManager = () => { if (!isManager(self.role)) deny(); };
    const person = (identity: unknown, status: ParticipantRow['status'] = 'admitted'): ParticipantRow => {
      const row = participantById(db, room, str(identity));
      if (row?.status !== status) throw new HttpError(404, 'not-found', '这个人已经不在了');
      return row;
    };
    const manageable = (identity: unknown): ParticipantRow => {
      requireManager();
      const row = person(identity);
      if (!canManage(self.role, row.role)) deny();
      return row;
    };
    const pushRights = (row: ParticipantRow) =>
      this.#media.setRights(roomName(room, row.room), row.identity, rightsOf(participantById(db, room, row.identity)!, meetingById(db, room)!));
    const here = roomName(room, self.room);
    const mayDraw = () => self.room > 0 || canDraw(self.role, settingsOf(meeting));

    switch (cmd?.type) {
      case 'chat': {
        const text = str(cmd.text).trim();
        if (!text || text.length > CHAT_MAX) throw new HttpError(400, 'bad-text', `消息不能为空，也不能超过 ${CHAT_MAX} 字`);
        const to = cmd.to === undefined ? null : person(cmd.to);
        const audience = !to && self.room === 0 && (self.role === 'viewer' || cmd.audience === true);
        if (!canChat(self.role, settingsOf(meeting), to?.role ?? (audience ? 'audience' : 'everyone'))) {
          deny(self.role === 'viewer' ? '主持人已关闭观众聊天' : '主持人已关闭聊天，你只能给主持人发消息');
        }
        const { lastInsertRowid } = db.prepare(
          'INSERT INTO messages (meeting_id, from_identity, from_name, to_identity, to_name, text, created_at, audience, room) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ).run(room, self.identity, self.name, to?.identity ?? null, to?.name ?? null, text, Date.now(), audience ? 1 : 0, self.room);
        const message = toChat(db.prepare('SELECT * FROM messages WHERE id = ?').get(lastInsertRowid) as unknown as MessageRow);
        this.#toAdmitted(room, { type: 'chat', message }, (p) => (to ? p.identity === self.identity || p.identity === to.identity : audience || (p.role !== 'viewer' && p.room === self.room)));
        return;
      }
      case 'end':
        // 这条连接会随会议一起断开，主持人以断开原因作为回执
        if (self.role !== 'host') deny();
        return this.#end(meeting);
      case 'react':
        if (self.role === 'viewer') deny();
        if (!(REACTIONS as readonly string[]).includes(cmd.emoji)) deny('不支持这个表情');
        this.#toRoom(room, self.room, { type: 'reaction', identity: self.identity, emoji: cmd.emoji });
        return;
      case 'hand':
        set('hand_at = ?', self.identity, cmd.up ? (self.hand_at ?? Date.now()) : null);
        break;
      case 'lower-hand':
        set('hand_at = NULL', manageable(cmd.identity).identity);
        break;

      case 'admit':
        requireManager();
        if (!this.hasSeat(room)) throw new HttpError(409, 'full', this.fullText('有人离开后才能准许'));
        this.#admit(person(cmd.identity, 'waiting'));
        break;
      case 'admit-all':
        requireManager();
        for (const c of this.#conns(room)) {
          const row = participantById(db, room, c.identity);
          if (row?.status !== 'waiting') continue;
          if (!this.hasSeat(room)) {
            this.#changed(room);
            throw new HttpError(409, 'full', this.fullText('其余的人还在等候室'));
          }
          this.#admit(row);
        }
        break;
      case 'remove': {
        requireManager();
        const row = participantById(db, room, str(cmd.identity));
        // 等候室里的人用同一个指令拒绝
        const target = row?.status === 'waiting' ? row : manageable(cmd.identity);
        if (target.identity === self.identity) deny('不能移出自己');
        set(`status = 'removed', hand_at = NULL, speak_allowed = 0, promoted = 0, role = 'participant'`, target.identity);
        this.#rooms.get(room)?.get(target.identity)?.socket.close(CLOSE.removed);
        await this.#media.remove(roomName(room, target.room), target.identity);
        break;
      }
      case 'unban':
        requireManager();
        // 同一浏览器可能用几个身份被移出过，一起解除
        db.prepare(`UPDATE participants SET status = 'new' WHERE meeting_id = ? AND status = 'removed' AND (identity = ? OR client_hash = ?)`)
          .run(room, person(cmd.identity, 'removed').identity, person(cmd.identity, 'removed').client_hash);
        break;

      case 'mute':
        await this.#muteOne(room, manageable(cmd.identity), 'microphone');
        break;
      case 'stop-video':
        await this.#muteOne(room, manageable(cmd.identity), 'camera');
        break;
      case 'mute-all': {
        requireManager();
        const managers = db.prepare(`SELECT identity FROM participants WHERE meeting_id = ? AND role IN ('host', 'cohost')`).all(room) as { identity: string }[];
        await this.#media.mute(here, 'microphone', { except: new Set([self.identity, ...managers.map((m) => m.identity)]) });
        break;
      }
      case 'ask-unmute': {
        const target = manageable(cmd.identity);
        const targetConn = this.#rooms.get(room)?.get(target.identity);
        if (targetConn) this.#send(targetConn, { type: 'ask-unmute', from: self.name });
        break;
      }
      case 'allow-speak': {
        const target = manageable(cmd.identity);
        if (target.role === 'viewer') deny();
        set('speak_allowed = ?, hand_at = NULL', target.identity, cmd.allow ? 1 : 0);
        await pushRights(target);
        break;
      }
      case 'set-cohost': {
        const target = person(cmd.identity);
        if (!canAssignRole(self.role, target.role)) deny();
        set('role = ?', target.identity, cmd.cohost ? 'cohost' : 'participant');
        await pushRights(target);
        break;
      }
      case 'settings': {
        requireManager();
        const before = settingsOf(meeting);
        updateSettings(db, room, cmd.change ?? {});
        const after = settingsOf(meetingById(db, room)!);
        // 重新放开发言后，之前逐个给的发言许可就没有意义了
        if (after.allowUnmute && !before.allowUnmute) db.prepare('UPDATE participants SET speak_allowed = 0 WHERE meeting_id = ?').run(room);
        if (after.allowUnmute !== before.allowUnmute || after.allowShare !== before.allowShare) {
          const rows = db.prepare(`SELECT * FROM participants WHERE meeting_id = ? AND status = 'admitted' AND role = 'participant'`).all(room);
          await Promise.all((rows as unknown as ParticipantRow[]).filter((r) => this.#rooms.get(room)?.has(r.identity)).map(pushRights));
        }
        // 关掉等候室时，正在等的人一并放行。坐满时会报错，所以放在最后
        if (before.waitingRoom && !after.waitingRoom) await this.#run({ type: 'admit-all' }, conn, meeting, self);
        break;
      }

      case 'poll-create': {
        requireManager();
        const question = str(cmd.question).trim();
        const options = Array.isArray(cmd.options) ? cmd.options.map((o) => str(o).trim()).filter(Boolean) : [];
        if (!question || question.length > POLL_MAX.question) throw new HttpError(400, 'bad-poll', '请填写投票题目');
        if (options.length < 2 || options.length > POLL_MAX.options || options.some((o) => o.length > POLL_MAX.option)) {
          throw new HttpError(400, 'bad-poll', `需要 2–${POLL_MAX.options} 个选项`);
        }
        db.prepare('INSERT INTO polls (meeting_id, question, options, multiple, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(room, question, JSON.stringify(options), cmd.multiple ? 1 : 0, Date.now());
        break;
      }
      case 'poll-vote': {
        if (self.role === 'viewer') deny();
        const poll = this.#poll(room, cmd.pollId);
        if (!poll.open) throw new HttpError(409, 'poll-closed', '投票已结束');
        const count = (JSON.parse(poll.options) as string[]).length;
        const choices = [...new Set(Array.isArray(cmd.choices) ? cmd.choices : [])];
        if (choices.length === 0 || (!poll.multiple && choices.length > 1) || choices.some((c) => !Number.isInteger(c) || c < 0 || c >= count)) {
          throw new HttpError(400, 'bad-vote', '请选择选项');
        }
        db.exec('BEGIN');
        db.prepare('DELETE FROM votes WHERE poll_id = ? AND identity = ?').run(poll.id, self.identity);
        for (const choice of choices) db.prepare('INSERT INTO votes VALUES (?, ?, ?)').run(poll.id, self.identity, choice);
        db.exec('COMMIT');
        break;
      }
      case 'poll-close':
        requireManager();
        db.prepare('UPDATE polls SET open = 0 WHERE id = ?').run(this.#poll(room, cmd.pollId).id);
        break;

      case 'record':
        requireManager();
        if (cmd.on) await this.#program().startRecording(meeting);
        else this.#program().stopRecording(room);
        break;
      case 'live':
        requireManager();
        this.#program().setLive(room, cmd.on === true);
        break;
      case 'promote': {
        const target = manageable(cmd.identity);
        if (target.role !== 'viewer') deny();
        if (!this.hasSeat(room)) throw new HttpError(409, 'full', this.fullText('有人离开后才能请人上台'));
        if (!this.gate.participantFits(room)) throw new HttpError(503, 'full', '带宽不够，暂时不能再请人上台');
        set(`role = 'participant', promoted = 1, hand_at = NULL`, target.identity);
        break;
      }
      case 'demote': {
        // 观众可以自己回到观众席；请别人回去需要管理权限
        const target = cmd.identity === self.identity ? self : manageable(cmd.identity);
        if (!target.promoted) deny('只能把从观众席上来的人请回去');
        set(`role = 'viewer', promoted = 0, hand_at = NULL, speak_allowed = 0, room = 0`, target.identity);
        // 先告诉对方身份变了，再断开音视频，对方据此回到观看页而不是当成被移出
        this.#broadcast(room);
        await this.#media.remove(roomName(room, target.room), target.identity);
        break;
      }
      case 'ask': {
        const text = str(cmd.text).trim();
        if (!text || text.length > QUESTION_MAX) throw new HttpError(400, 'bad-text', `问题不能为空，也不能超过 ${QUESTION_MAX} 字`);
        db.prepare('INSERT INTO questions (meeting_id, identity, name, text, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(room, self.identity, self.name, text, Date.now());
        break;
      }
      case 'answer': {
        requireManager();
        const text = str(cmd.text).trim();
        if (text.length > CHAT_MAX) throw new HttpError(400, 'bad-text', `回答不能超过 ${CHAT_MAX} 字`);
        const { changes } = db.prepare('UPDATE questions SET answer = ? WHERE id = ? AND meeting_id = ?')
          .run(text, typeof cmd.questionId === 'number' ? cmd.questionId : -1, room);
        if (!changes) throw new HttpError(404, 'not-found', '问题不存在');
        break;
      }

      // —— 白板与批注：直接转发，不走整体状态广播 ——
      case 'board-open':
        requireManager();
        db.prepare('UPDATE meetings SET board_open = ? WHERE id = ?').run(cmd.open === true ? 1 : 0, room);
        if (cmd.open) this.#toRoom(room, 0, { type: 'board', full: true, elements: this.boards.all(room) });
        else this.boards.save(room);
        break;
      case 'board': {
        if (!meeting.board_open || self.room !== 0) deny('白板已关闭');
        if (!mayDraw()) deny('主持人没有开放书写');
        const elements = this.boards.merge(room, cmd.elements);
        if (elements.length) this.#toRoom(room, 0, { type: 'board', elements }, conn);
        return;
      }
      case 'cursor':
        if (!meeting.board_open || self.room !== 0 || !mayDraw() || !Number.isFinite(cmd.x) || !Number.isFinite(cmd.y)) deny();
        this.#toRoom(room, 0, { type: 'cursor', identity: self.identity, name: self.name, x: cmd.x, y: cmd.y }, conn);
        return;
      case 'ink': {
        if (self.role === 'viewer' || !(mayDraw() || this.ink.isSharer(here, self.identity))) deny('主持人没有开放书写');
        const stroke = this.ink.add(here, self.identity, cmd);
        this.#toRoom(room, self.room, { type: 'ink', share: cmd.share, strokes: [stroke] }, conn);
        return;
      }
      case 'ink-undo':
      case 'ink-clear': {
        if (self.role === 'viewer') deny();
        const all = cmd.type === 'ink-clear' && cmd.all === true;
        if (all && !isManager(self.role) && !this.ink.isSharer(here, self.identity)) deny();
        const ids = cmd.type === 'ink-undo' ? this.ink.undo(here, self.identity, cmd.share) : this.ink.clear(here, cmd.share, all ? null : self.identity);
        if (ids.length) this.#toRoom(room, self.room, { type: 'ink-remove', share: cmd.share, ids });
        return;
      }

      // —— 分组讨论 ——
      case 'breakout-open': {
        requireManager();
        if (meeting.breakout) throw new HttpError(409, 'busy', '已经在分组讨论了');
        const names = Array.isArray(cmd.names) ? cmd.names.map((n) => str(n).trim().slice(0, 20)) : [];
        if (names.length < 1 || names.length > BREAKOUT_MAX || names.some((n) => !n)) throw new HttpError(400, 'bad-breakout', `可以分 1–${BREAKOUT_MAX} 组，每组都要有名称`);
        if (cmd.minutes !== null && !(Number.isInteger(cmd.minutes) && cmd.minutes >= 1 && cmd.minutes <= 480)) throw new HttpError(400, 'bad-breakout', '时长应在 1–480 分钟之间');
        const assign = Object.entries(cmd.assign ?? {});
        if (assign.some(([, n]) => !isRoom(n, names.length))) throw new HttpError(400, 'bad-breakout', '分组安排有误');
        const endsAt = cmd.minutes === null ? null : Date.now() + cmd.minutes * 60_000;
        db.prepare('UPDATE meetings SET breakout = ? WHERE id = ?').run(JSON.stringify({ names, endsAt }), room);
        for (const [identity, n] of assign) {
          const row = participantById(db, room, identity);
          // 安排期间离开的人直接跳过
          if (row?.status === 'admitted' && row.role !== 'viewer') this.#move(room, row, n, names.length);
        }
        break;
      }
      case 'breakout-move': {
        const groups = breakoutOf(meeting)?.names.length ?? 0;
        const mine = cmd.identity === self.identity;
        const target = mine ? self : manageable(cmd.identity);
        if (target.role === 'viewer' || !isRoom(cmd.room, groups)) deny('没有这个小组');
        if (mine && !isManager(self.role) && cmd.room !== 0) deny('只有主持人可以换组');
        this.#move(room, target, cmd.room, groups);
        break;
      }
      case 'breakout-close': {
        requireManager();
        const breakout = breakoutOf(meeting);
        if (!breakout) break;
        const seconds = isRoom(cmd.seconds, 300) ? cmd.seconds : 0;
        if (seconds === 0) {
          this.#finishBreakout(meeting);
          break;
        }
        const endsAt = Math.min(breakout.endsAt ?? Infinity, Date.now() + seconds * 1000);
        db.prepare('UPDATE meetings SET breakout = ? WHERE id = ?').run(JSON.stringify({ ...breakout, endsAt }), room);
        break;
      }
      case 'breakout-broadcast': {
        requireManager();
        const text = str(cmd.text).trim();
        if (!text || text.length > QUESTION_MAX) throw new HttpError(400, 'bad-text', `消息不能为空，也不能超过 ${QUESTION_MAX} 字`);
        this.#toAdmitted(room, { type: 'notice', text: `${self.name}：${text}` }, (p) => p.role !== 'viewer' && p.identity !== self.identity);
        return;
      }

      case 'captions': {
        requireManager();
        if (!['zh', 'en', 'auto'].includes(cmd.lang)) deny('不支持这种语言');
        const glossary = str(cmd.glossary).replace(/\s+/g, ' ').trim();
        if (glossary.length > GLOSSARY_MAX) throw new HttpError(400, 'bad-text', `专有名词不能超过 ${GLOSSARY_MAX} 字`);
        if (cmd.on && !meeting.captions_on && !this.#captions.alive) throw new HttpError(503, 'unavailable', '字幕服务没有运行，请检查 Studio 上的字幕进程');
        // 专有名词跟着主持人走，下次开会不用重填
        db.prepare('UPDATE users SET glossary = ? WHERE id = ?').run(glossary, meeting.host_user_id);
        db.prepare('UPDATE meetings SET captions_on = ?, caption_lang = ? WHERE id = ?').run(cmd.on === true ? 1 : 0, cmd.lang, room);
        if (!cmd.on && meeting.captions_on) this.#captions.stopped(room);
        break;
      }
      default:
        deny('不支持的操作');
    }
    this.#changed(room);
  }

  #muteOne(meetingId: string, target: ParticipantRow, source: 'microphone' | 'camera'): Promise<void> {
    return this.#media.mute(roomName(meetingId, target.room), source, { identity: target.identity });
  }

  /** 改变某人所在的房间。客户端看到后自己换过去；没换的过一会儿由服务器从旧房间断开 */
  #move(meetingId: string, row: ParticipantRow, to: number, groups: number): void {
    if (row.room === to) return;
    this.#db.prepare('UPDATE participants SET room = ?, room_since = ?, hand_at = NULL WHERE identity = ?').run(to, Date.now(), row.identity);
    this.#evictLater(meetingId, row.identity, groups);
  }

  #evictLater(meetingId: string, identity: string, groups: number): void {
    setTimeout(() => {
      const current = participantById(this.#db, meetingId, identity)?.room;
      if (current === undefined || meetingById(this.#db, meetingId)?.status !== 'live') return;
      for (let n = 0; n <= groups; n++) {
        if (n !== current) this.#media.remove(roomName(meetingId, n), identity).catch(this.#onError);
      }
    }, EVICT_DELAY).unref();
  }

  /** 所有人回主会场，稍后关闭各组的房间 */
  #finishBreakout(meeting: MeetingRow): void {
    const groups = breakoutOf(meeting)?.names.length ?? 0;
    this.#db.prepare('UPDATE meetings SET breakout = NULL WHERE id = ?').run(meeting.id);
    this.#db.prepare('UPDATE participants SET room = 0, room_since = ?, hand_at = NULL WHERE meeting_id = ? AND room != 0').run(Date.now(), meeting.id);
    this.#changed(meeting.id);
    setTimeout(() => {
      // 期间可能又开了一轮分组，编号会重用
      if (meetingById(this.#db, meeting.id)?.breakout) return;
      for (let n = 1; n <= groups; n++) {
        this.ink.drop(roomName(meeting.id, n));
        this.#media.closeRoom(roomName(meeting.id, n)).catch(this.#onError);
      }
    }, EVICT_DELAY).unref();
  }

  #admit(row: ParticipantRow): void {
    this.#db.prepare(`UPDATE participants SET status = 'admitted', admitted_at = COALESCE(admitted_at, ?) WHERE identity = ?`).run(Date.now(), row.identity);
  }

  #poll(meetingId: string, pollId: unknown): PollRow {
    const row = typeof pollId === 'number' && this.#db.prepare('SELECT * FROM polls WHERE id = ? AND meeting_id = ?').get(pollId, meetingId);
    if (!row) throw new HttpError(404, 'not-found', '投票不存在');
    return row as unknown as PollRow;
  }

  /** 发给已入会且符合条件的人；等候室里的人收不到 */
  #toAdmitted(meetingId: string, message: ServerMessage, include: (person: ParticipantRow) => boolean): void {
    for (const conn of this.#conns(meetingId)) {
      const person = participantById(this.#db, meetingId, conn.identity);
      if (person?.status === 'admitted' && include(person)) this.#send(conn, message);
    }
  }
}

interface MessageRow { id: number; from_identity: string; from_name: string; to_identity: string | null; to_name: string | null; text: string; created_at: number; audience: number }
interface QuestionRow { id: number; identity: string; name: string; text: string; answer: string | null; created_at: number }
interface PollRow { id: number; question: string; options: string; multiple: number; open: number }
interface VoteRow { poll_id: number; identity: string; choice: number }

const toChat = (row: MessageRow): ChatMessage => ({
  id: row.id, text: row.text, at: row.created_at, audience: row.audience === 1,
  from: { identity: row.from_identity, name: row.from_name },
  to: row.to_identity === null ? null : { identity: row.to_identity, name: row.to_name ?? '' },
});

const toQuestion = (row: QuestionRow): Question => ({
  id: row.id, from: { identity: row.identity, name: row.name }, text: row.text, at: row.created_at, answer: row.answer,
});

function toPoll(row: PollRow, votes: VoteRow[], identity: string, manager: boolean): Poll {
  const options = JSON.parse(row.options) as string[];
  return {
    id: row.id, question: row.question, options, multiple: row.multiple === 1, open: row.open === 1,
    voters: new Set(votes.map((v) => v.identity)).size,
    mine: votes.filter((v) => v.identity === identity).map((v) => v.choice),
    counts: manager || !row.open ? options.map((_, i) => votes.filter((v) => v.choice === i).length) : null,
  };
}
