import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { AccessToken } from 'livekit-server-sdk';
import type { JoinResponse, Meeting } from '@izoom/shared';
import { buildApp, type App } from '../src/app.ts';
import { createUser } from '../src/auth.ts';
import { openDb, type Db } from '../src/db.ts';
import type { Encoder } from '../src/encoder.ts';
import { createMedia, type Media } from '../src/livekit.ts';
import type { Llm } from '../src/llm.ts';
import type { Minutes } from '../src/minutes.ts';
import type { Program } from '../src/program.ts';

export const KEY = 'testkey';
export const SECRET = 'test-secret-test-secret-test-secret';
export const PASSWORD = 'correct horse';

/** 令牌和签名用真实实现，只把对 LiveKit 的网络调用换成内存里的房间表 */
class FakeMedia implements Media {
  rooms = new Set<string>();
  #real = createMedia({ livekitUrl: 'http://127.0.0.1:1', livekitKey: KEY, livekitSecret: SECRET, maxParticipants: 30 } as never);
  ensureRoom = async (room: string) => { this.rooms.add(room); };
  closeRoom = async (room: string) => { this.rooms.delete(room); };
  isActive = async (room: string) => this.rooms.has(room);
  calls: unknown[][] = [];
  listenerToken: Media['listenerToken'] = (room) => this.#real.listenerToken(room);
  setRights: Media['setRights'] = async (_room, identity, rights) => { this.calls.push(['rights', identity, rights]); };
  mute: Media['mute'] = async (_room, source, target) => { this.calls.push(['mute', source, 'identity' in target ? target.identity : [...target.except]]); };
  remove: Media['remove'] = async (_room, identity) => { this.calls.push(['remove', identity]); };
  token: Media['token'] = (...args) => this.#real.token(...args);
  /** 正在运行的画面合成：编号 → 切片目录名；启动失败用 egressError 模拟 */
  egress = new Map<string, string>();
  egressError: Error | undefined;
  startEgress: Media['startEgress'] = async (_room, runId) => {
    if (this.egressError) throw this.egressError;
    const id = `EG_${runId}`;
    this.egress.set(id, runId);
    return id;
  };
  egressState: Media['egressState'] = async (id) => ({ running: this.egress.has(id) });
  stopEgress: Media['stopEgress'] = async (id) => { this.egress.delete(id); };
  stopRoomEgress: Media['stopRoomEgress'] = async () => { this.egress.clear(); };
  parseWebhook: Media['parseWebhook'] = (...args) => this.#real.parseWebhook(...args);
}

/** 转码换成写几个占位文件，拼接换成把输入记下来 */
class FakeEncoder implements Encoder {
  live: { dir: string; exited: boolean }[] = [];
  concats: { segments: string[]; seconds: number }[] = [];
  startLive: Encoder['startLive'] = async (_playlist, dir) => {
    const process = { dir, exited: false, stop() { this.exited = true; } };
    this.live.push(process);
    await mkdir(dir, { recursive: true });
    for (const name of ['540p', '360p']) await writeFile(path.join(dir, `${name}.m3u8`), `#EXTM3U\n#EXTINF:2.0,\n${name}_00000.ts\n`);
    return process;
  };
  concat: Encoder['concat'] = async (segments, seconds, output) => {
    this.concats.push({ segments: segments.map((s) => path.basename(s)), seconds });
    await writeFile(output, 'mp4!');
  };
}

/** 按问题类型返回预设内容，并记下收到的提问 */
class FakeLlm implements Llm {
  asked: { system: string; user: string }[] = [];
  answers: ((system: string, user: string) => unknown) = () => ({});
  ask: Llm['ask'] = async (system, user) => {
    this.asked.push({ system, user });
    return this.answers(system, user) as never;
  };
}
export const INTERNAL_KEY = 'internal-key';
export let llm: FakeLlm;
export let minutes: Minutes;
export const disk = { free: Infinity };
export let program: Program;
export let sweep: App['sweep'];
export let encoder: FakeEncoder;
export let dataDir: string;
export let db: Db;
export let media: FakeMedia;
export let app: FastifyInstance;

beforeEach(async () => {
  db = openDb(':memory:');
  media = new FakeMedia();
  disk.free = Infinity;
  encoder = new FakeEncoder();
  dataDir = await mkdtemp(path.join(tmpdir(), 'izoom-test-'));
  for (const dir of ['program', 'live', 'recordings']) await mkdir(path.join(dataDir, dir));
  llm = new FakeLlm();
  ({ app, program, minutes, sweep } = buildApp({ db, media, encoder, dataDir, uplinkMbps: 80, maxParticipants: 30, recordingDays: 30, llm, internalKey: INTERNAL_KEY, freeBytes: async () => disk.free }));
  // WebSocket 测试走真实端口
  await app.listen({ host: '127.0.0.1', port: 0 });
  await createUser(db, 'teacher', '王老师', PASSWORD);
  await createUser(db, 'other', '其他人', PASSWORD);
});

export const post = (url: string, payload: unknown = {}, cookie = '', ip = '10.0.0.1') =>
  app.inject({ method: 'POST', url, payload: payload as object, headers: { cookie }, remoteAddress: ip });

export async function login(username = 'teacher'): Promise<string> {
  const res = await post('/api/auth/login', { username, password: PASSWORD });
  assert.equal(res.statusCode, 200);
  const header = String(res.headers['set-cookie']);
  assert.match(header, /HttpOnly/);
  assert.match(header, /Secure/);
  assert.match(header, /SameSite=Lax/);
  return header.split(';')[0];
}

export async function newMeeting(cookie: string, input: object = { title: '周会' }): Promise<Meeting> {
  const res = await post('/api/meetings', input, cookie);
  assert.equal(res.statusCode, 201);
  return res.json();
}

export async function joinOk(meeting: Meeting, body: object, cookie = '') {
  const res = await post(`/api/join/${meeting.number}`, body, cookie);
  assert.equal(res.statusCode, 200, res.body);
  const json = res.json() as JoinResponse;
  assert.equal(json.status, 'ok');
  return json as Extract<JoinResponse, { status: 'ok' }>;
}

export async function webhook(event: object) {
  const body = JSON.stringify(event);
  const token = new AccessToken(KEY, SECRET);
  token.sha256 = createHash('sha256').update(body).digest('base64');
  return app.inject({
    method: 'POST', url: '/api/livekit/webhook', payload: body,
    headers: { 'content-type': 'application/webhook+json', authorization: await token.toJwt() },
  });
}

afterEach(async () => {
  await app.close();
  await rm(dataDir, { recursive: true, force: true });
});
