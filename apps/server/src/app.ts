import cookie from '@fastify/cookie';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  parseMeetingNumber, type JoinRequest, type JoinResponse, type MeetingInput, type User, type WatchResponse,
} from '@izoom/shared';
import { createSession, deleteSession, SESSION_MS, newSecret, sessionUser, setPassword, sha256, verifyLogin } from './auth.ts';
import type { Db } from './db.ts';
import type { Encoder } from './encoder.ts';
import { HttpError } from './errors.ts';
import { Hub } from './hub.ts';
import type { Media } from './livekit.ts';
import {
  createMeeting, listMeetings, meetingByNumber, ownMeeting, participantById, participantByTicket, passcodeMatches,
  registerParticipant, registerViewer, rightsOf, setStatus,
} from './meetings.ts';
import { Program } from './program.ts';
import { recordingRoutes } from './recordings.ts';
import { FailureLimiter } from './rate-limit.ts';

const COOKIE = 'izoom_session';
/** 浏览器标识，用来拦住被移出后换身份重进的人 */
const CLIENT_COOKIE = 'izoom_client';
const WATCH_COOKIE = 'izoom_watch';
const MINUTE = 60_000;

const meetingBody = {
  type: 'object',
  required: ['title'],
  additionalProperties: false,
  properties: {
    title: { type: 'string', maxLength: 200 },
    scheduledAt: { type: ['integer', 'null'], minimum: 0, maximum: 8.64e15 },
    durationMin: { type: 'integer', minimum: 5, maximum: 1440 },
    joinBeforeHost: { type: 'boolean' },
    waitingRoom: { type: 'boolean' },
  },
} as const;

const joinBody = {
  type: 'object',
  required: ['name'],
  additionalProperties: false,
  properties: {
    name: { type: 'string', maxLength: 200 },
    passcode: { type: 'string', maxLength: 32 },
    ticket: { type: 'string', maxLength: 128 },
  },
} as const;

export interface AppOptions {
  db: Db;
  media: Media;
  encoder: Encoder;
  dataDir: string;
  uplinkMbps: number;
  recordingDays: number;
  /** 测试用：替换磁盘剩余空间的查询 */
  freeBytes?: () => Promise<number>;
  logger?: boolean;
}

export interface App { app: FastifyInstance; program: Program }

export function buildApp({ db, media, encoder, dataDir, uplinkMbps, recordingDays, freeBytes, logger = false }: AppOptions): App {
  // 只信任本机反向代理带来的客户端地址，防止伪造来源绕过次数限制
  const app = Fastify({ logger, trustProxy: '127.0.0.1', bodyLimit: 64 * 1024, ajv: { customOptions: { coerceTypes: false } } });
  app.register(cookie);
  app.register(websocket, { options: { maxPayload: 16 * 1024 } });
  app.removeContentTypeParser('text/plain');
  const onError = (error: unknown) => app.log.error(error);
  const hub: Hub = new Hub(db, media, () => program, uplinkMbps, onError);
  const program = new Program({
    db, media, encoder, dataDir, retentionDays: recordingDays, onError, freeBytes,
    changed: (id) => hub.changed(id), notice: (id, text) => hub.notice(id, text),
  });
  app.addHook('preClose', async () => {
    hub.close();
    program.close();
  });

  const loginByIp = new FailureLimiter(20, 15 * MINUTE);
  // 按用户名的上限放宽，否则别人故意输错就能把主持人锁在外面；主要靠来源地址限制
  const loginByUser = new FailureLimiter(100, 15 * MINUTE);
  const joinByIp = new FailureLimiter(30, 10 * MINUTE);
  const joinByMeeting = new FailureLimiter(200, 10 * MINUTE);

  app.setErrorHandler((error: Error & { statusCode?: number; validation?: unknown }, request, reply) => {
    if (error instanceof HttpError) {
      return reply.code(error.statusCode).send({ code: error.code, message: error.message });
    }
    if (error.validation || (error.statusCode && error.statusCode < 500)) {
      return reply.code(error.statusCode ?? 400).send({ code: 'bad-request', message: '请求内容有误' });
    }
    request.log.error(error);
    return reply.code(500).send({ code: 'internal', message: '服务器出错，请稍后再试' });
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ code: 'not-found', message: '接口不存在' }));
  app.addHook('onSend', async (_request, reply) => { reply.header('cache-control', 'no-store'); });

  const currentUser = (request: FastifyRequest): User | null => sessionUser(db, request.cookies[COOKIE]);
  const requireUser = (request: FastifyRequest): User => {
    const user = currentUser(request);
    if (!user) throw new HttpError(401, 'unauthorized', '请先登录');
    return user;
  };
  const cookieOptions = { path: '/', httpOnly: true, secure: true, sameSite: 'lax' } as const;
  const setCookie = (reply: FastifyReply, userId: string) =>
    reply.setCookie(COOKIE, createSession(db, userId), { ...cookieOptions, maxAge: SESSION_MS / 1000 });

  app.get('/api/health', async () => ({ ok: true }));

  /** 浏览器标识的摘要；第一次来就发一个 */
  const clientHash = (request: FastifyRequest, reply: FastifyReply): string => {
    let client = request.cookies[CLIENT_COOKIE];
    if (!client) {
      client = newSecret();
      reply.setCookie(CLIENT_COOKIE, client, { ...cookieOptions, maxAge: 365 * 24 * 3600 });
    }
    return sha256(client);
  };

  // —— 登录 ——
  app.post<{ Body: { username: string; password: string } }>('/api/auth/login', {
    schema: { body: {
      type: 'object', required: ['username', 'password'], additionalProperties: false,
      properties: { username: { type: 'string', maxLength: 64 }, password: { type: 'string', maxLength: 256 } },
    } },
  }, async (request, reply) => {
    const username = request.body.username.trim();
    const userKey = username.toLowerCase();
    loginByIp.check(request.ip);
    loginByUser.check(userKey);
    // 先记一次失败再校验，成功后清除：并发猜密码也绕不过次数限制
    loginByIp.fail(request.ip);
    loginByUser.fail(userKey);
    const user = await verifyLogin(db, username, request.body.password);
    if (!user) throw new HttpError(401, 'bad-credentials', '用户名或密码不对');
    loginByIp.clear(request.ip);
    loginByUser.clear(userKey);
    setCookie(reply, user.id);
    return user;
  });

  app.post('/api/auth/logout', async (request, reply) => {
    const token = request.cookies[COOKIE];
    if (token) deleteSession(db, token);
    reply.clearCookie(COOKIE, cookieOptions);
    return { ok: true };
  });

  app.get('/api/auth/me', async (request) => ({ user: currentUser(request) }));

  app.post<{ Body: { current: string; next: string } }>('/api/auth/password', {
    schema: { body: {
      type: 'object', required: ['current', 'next'], additionalProperties: false,
      properties: { current: { type: 'string', maxLength: 256 }, next: { type: 'string', maxLength: 256 } },
    } },
  }, async (request, reply) => {
    const user = requireUser(request);
    const key = user.username.toLowerCase();
    loginByUser.check(key);
    loginByUser.fail(key);
    if (!(await verifyLogin(db, user.username, request.body.current))) {
      throw new HttpError(403, 'bad-credentials', '当前密码不对');
    }
    loginByUser.clear(key);
    await setPassword(db, user.id, request.body.next);
    setCookie(reply, user.id);
    return { ok: true };
  });

  // —— 我的会议 ——
  app.get('/api/meetings', async (request) => listMeetings(db, requireUser(request).id));

  app.post<{ Body: MeetingInput }>('/api/meetings', { schema: { body: meetingBody } }, async (request, reply) => {
    const meeting = createMeeting(db, requireUser(request), request.body);
    return reply.code(201).send(meeting);
  });

  app.delete<{ Params: { id: string } }>('/api/meetings/:id', async (request) => {
    const row = ownMeeting(db, request.params.id, requireUser(request).id);
    if (db.prepare(`SELECT 1 FROM recordings WHERE meeting_id = ? AND status IN ('recording', 'processing')`).get(row.id)) {
      throw new HttpError(409, 'busy', '录像还没处理完，请稍后再删');
    }
    if (row.status === 'live') throw new HttpError(409, 'meeting-live', '会议正在进行，请先结束会议');
    db.prepare('DELETE FROM meetings WHERE id = ?').run(row.id);
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/meetings/:id/end', async (request) => {
    const row = ownMeeting(db, request.params.id, requireUser(request).id);
    // 先落库再关房间：期间的新入会请求会看到“已结束”
    setStatus(db, row.id, 'ended');
    hub.endMeeting(row.id);
    program.poke(row.id);
    await media.closeRoom(row.id);
    return { ok: true };
  });

  recordingRoutes(app, { db, program, requireUser });

  // —— 会议内实时消息 ——
  app.register(async (scope) => {
    scope.get('/api/ws', { websocket: true }, (socket) => hub.accept(socket));
  });

  // —— 入会 ——
  app.post<{ Params: { number: string }; Body: JoinRequest }>('/api/join/:number', {
    schema: { body: joinBody },
  }, async (request, reply): Promise<JoinResponse> => {
    const user = currentUser(request);
    const number = parseMeetingNumber(request.params.number);
    const meeting = number ? meetingByNumber(db, number) : undefined;
    const isHost = !!meeting && user?.id === meeting.host_user_id;

    if (!isHost) {
      joinByIp.check(request.ip);
      if (number) joinByMeeting.check(number);
      // 会议不存在与密码错误返回同样的提示，避免被用来扫描会议号
      // 被请上台的观众没有入会密码，凭主持人的邀请进来
      const ticketHolder = meeting && request.body.ticket ? participantByTicket(db, request.body.ticket, meeting.id) : undefined;
      const invited = ticketHolder?.status === 'admitted' && ticketHolder.promoted === 1;
      if (!meeting || (!invited && !passcodeMatches(meeting.passcode, request.body.passcode ?? ''))) {
        joinByIp.fail(request.ip);
        if (meeting) joinByMeeting.fail(meeting.number);
        throw new HttpError(403, 'bad-meeting', '会议号或密码不对');
      }
    }
    if (meeting.status === 'ended') throw new HttpError(410, 'meeting-ended', '会议已结束');

    if (!isHost && !meeting.join_before_host) {
      // 以 LiveKit 的实际状态为准：webhook 可能丢失，库里的“进行中”会过期
      const live = meeting.status === 'live' && (await media.isActive(meeting.id));
      if (!live) {
        setStatus(db, meeting.id, 'idle');
        return { status: 'waiting-host', title: meeting.title };
      }
    }

    const returning = !!request.body.ticket && participantByTicket(db, request.body.ticket, meeting.id)?.status === 'admitted';
    if (!isHost && !returning && !hub.gate.participantFits()) throw new HttpError(503, 'full', '服务器带宽已满，暂时不能加入，请稍后再试');
    const { person, ticket } = registerParticipant(db, meeting, {
      name: request.body.name, isHost, userId: user?.id ?? null, ticket: request.body.ticket, clientHash: clientHash(request, reply),
    });
    if (person.status === 'waiting') return { status: 'waiting-room', title: meeting.title, ticket };

    await media.ensureRoom(meeting.id);
    // 等待期间会议可能刚被结束，重新确认，避免把已结束的会议又打开
    const latest = meetingByNumber(db, meeting.number);
    if (!latest || latest.status === 'ended') {
      await media.closeRoom(meeting.id);
      throw new HttpError(410, 'meeting-ended', '会议已结束');
    }
    setStatus(db, meeting.id, 'live');
    hub.changed(meeting.id);
    const rights = rightsOf(person, latest);
    return {
      status: 'ok', title: meeting.title, number: meeting.number, role: person.role, rights,
      ...(isHost ? { passcode: meeting.passcode, meetingId: meeting.id } : {}),
      identity: person.identity, ticket,
      token: await media.token(meeting.id, person.identity, person.name, rights),
    };
  });

  // —— 观看直播 ——
  app.post<{ Params: { number: string }; Body: JoinRequest }>('/api/watch/:number', { schema: { body: joinBody } }, async (request, reply): Promise<WatchResponse> => {
    const number = parseMeetingNumber(request.params.number);
    const meeting = number ? meetingByNumber(db, number) : undefined;
    const { name, passcode = '', ticket } = request.body;
    const previous = meeting && ticket ? participantByTicket(db, ticket, meeting.id) : undefined;
    const known = previous?.status === 'admitted' && previous.role === 'viewer';
    joinByIp.check(request.ip);
    if (number) joinByMeeting.check(number);
    if (!meeting || (!known && !passcodeMatches(meeting.watch_passcode, passcode))) {
      joinByIp.fail(request.ip);
      if (meeting) joinByMeeting.fail(meeting.number);
      throw new HttpError(403, 'bad-meeting', '会议号或观看密码不对');
    }
    if (meeting.status === 'ended') throw new HttpError(410, 'meeting-ended', '直播已结束');
    if (!meeting.live_on) return { status: 'offline', title: meeting.title };
    const client = clientHash(request, reply);
    if (!(known && hub.isWatching(meeting.id, previous.identity))) {
      const position = hub.gate.request(client);
      if (position > 0) return { status: 'queue', title: meeting.title, position };
    }
    const viewer = registerViewer(db, meeting, name, client, ticket);
    // 播放列表用 Cookie 验证：苹果设备的原生播放器不能自带请求头
    reply.setCookie(WATCH_COOKIE, viewer.ticket, { ...cookieOptions, path: `/api/live/${meeting.id}` });
    return { status: 'ok', title: meeting.title, meetingId: meeting.id, ticket: viewer.ticket };
  });

  app.get<{ Params: { id: string; file: string } }>('/api/live/:id/:file', async (request, reply) => {
    const { id, file } = request.params;
    const person = request.cookies[WATCH_COOKIE] ? participantByTicket(db, request.cookies[WATCH_COOKIE], id) : undefined;
    // 被移出、离开或会议结束后，几秒内就取不到新画面
    const allowed = person?.status === 'admitted' && (person.role === 'viewer' || person.promoted === 1)
      && (hub.isWatching(id, person.identity) || (!!person.client_hash && hub.gate.isReserved(person.client_hash)));
    if (!allowed) throw new HttpError(403, 'forbidden', '没有观看权限');
    const output = program.liveOutput(id);
    if (!output || !/^(master|540p|360p)\.m3u8$/.test(file)) throw new HttpError(404, 'not-found', '直播还没有开始');
    reply.type('application/vnd.apple.mpegurl');
    if (file === 'master.m3u8') {
      return [
        '#EXTM3U', '#EXT-X-VERSION:6',
        ...(hub.gate.low ? [] : ['#EXT-X-STREAM-INF:BANDWIDTH=600000,AVERAGE-BANDWIDTH=500000,RESOLUTION=960x540,CODECS="avc1.4d401f,mp4a.40.2"', '540p.m3u8']),
        '#EXT-X-STREAM-INF:BANDWIDTH=370000,AVERAGE-BANDWIDTH=310000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2"', '360p.m3u8', '',
      ].join('\n');
    }
    const text = await readFile(path.join(output.dir, file), 'utf8').catch(() => { throw new HttpError(404, 'not-found', '直播还没有开始'); });
    // 切片由 Caddy 直接发送，地址里带着不可猜测的钥匙
    return text.replace(/^(?!#)(.+\.ts)$/gm, `/live/${output.key}/$1`);
  });

  // —— LiveKit 事件（带签名） ——
  app.register(async (scope) => {
    scope.addContentTypeParser('application/webhook+json', { parseAs: 'string' }, (_request, body, done) => done(null, body));
    scope.post<{ Body: string }>('/api/livekit/webhook', async (request) => {
      let event;
      try {
        event = await media.parseWebhook(request.body, request.headers.authorization);
      } catch {
        throw new HttpError(401, 'bad-signature', '签名无效');
      }
      const room = event.room?.name;
      const identity = event.participant?.identity;
      if (event.event === 'participant_joined' && identity) {
        // 移出后旧令牌在过期前仍能连上，这里再拦一次；录制等内部成员不在表里，不受影响
        const person = room ? participantById(db, room, identity) : undefined;
        if (room && person && (person.status !== 'admitted' || person.role === 'viewer')) {
          await media.remove(room, identity);
          return { ok: true };
        }
        db.prepare('UPDATE participants SET joined_at = COALESCE(joined_at, ?), left_at = NULL WHERE identity = ?').run(Date.now(), identity);
      } else if (event.event === 'participant_left' && identity) {
        db.prepare('UPDATE participants SET left_at = ?, hand_at = NULL WHERE identity = ?').run(Date.now(), identity);
        if (room) hub.changed(room);
      } else if (event.event === 'room_finished' && room) {
        // 结束事件可能晚于重新开会到达，确认房间真的没了再改状态
        if (!(await media.isActive(room))) setStatus(db, room, 'idle');
        program.poke(room);
      } else if (event.event.startsWith('egress_') && event.egressInfo?.roomName) {
        program.poke(event.egressInfo.roomName);
      }
      return { ok: true };
    });
  });

  return { app, program };
}

