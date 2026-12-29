import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TokenVerifier, TrackSource } from 'livekit-server-sdk';
import { CLOSE, type BoardElement, type JoinResponse, type Meeting, type RoomToken, type ServerMessage, type Stroke } from '@izoom/shared';
import { Client, guest, joinAs, settle, start, until } from './client.ts';
import { app, db, KEY, media, post, program, SECRET, webhook } from './helpers.ts';

const element = (id: string, version = 1, extra: object = {}): BoardElement => ({ id, type: 'rectangle', version, versionNonce: 5, isDeleted: false, x: version, ...extra });
const boardOf = (client: Client) => {
  const elements = new Map<string, BoardElement>();
  for (const m of client.messages) {
    if (m.type !== 'board') continue;
    if (m.full) elements.clear();
    for (const e of m.elements) elements.set(e.id, e);
  }
  return elements;
};
const inkOf = (client: Client) => {
  let strokes = new Map<string, Stroke>();
  for (const m of client.messages) {
    if (m.type === 'ink') {
      if (m.full) strokes = new Map();
      for (const s of m.strokes) strokes.set(s.id, { ...s, points: [...(strokes.get(s.id)?.points ?? []), ...s.points] });
    } else if (m.type === 'ink-remove') for (const id of m.ids) strokes.delete(id);
  }
  return strokes;
};
const roomToken = (meeting: Meeting, ticket: string) => post(`/api/join/${meeting.number}/room`, { ticket });
const share = (meeting: Meeting, identity: string, sid: string, event = 'track_published', room = '') =>
  webhook({ event, room: { name: meeting.id + room }, participant: { identity }, track: { sid, source: TrackSource[TrackSource.SCREEN_SHARE] } });

test('白板：改动同步给其他人，旧版本不覆盖新版本，重连补全', async () => {
  const { meeting, host } = await start();
  const [a, b] = [await guest(meeting, '甲'), await guest(meeting, '乙')];
  await a.client.denied({ type: 'board', elements: [element('x')] });
  await a.client.denied({ type: 'board-open', open: true });
  await host.ok({ type: 'board-open', open: true });
  assert.equal(b.client.state.boardOpen, true);
  await a.client.ok({ type: 'board', elements: [element('x', 3), element('y')] });
  await b.client.ok({ type: 'board', elements: [element('x', 2), element('y', 2, { isDeleted: true })] });
  assert.deepEqual([boardOf(host).get('x')?.version, boardOf(host).get('y')?.isDeleted], [3, true]);
  assert.equal(boardOf(b.client).get('x')?.version, 3, '发送者也能收到别人的新版本');
  // 同版本取随机数小的，两边结果一致
  await b.client.ok({ type: 'board', elements: [element('x', 3, { versionNonce: 9 })] });
  assert.equal(boardOf(host).get('x')?.versionNonce, 5);
  await b.client.ok({ type: 'board', elements: [element('x', 3, { versionNonce: 1 })] });
  assert.equal(boardOf(host).get('x')?.versionNonce, 1);
  const back = boardOf(await Client.open(a.info.ticket));
  assert.deepEqual([back.size, back.get('y')?.isDeleted], [2, true], '重连要知道哪些被删了');
});

test('白板：拒绝危险或畸形内容，关闭书写后参会者不能改', async () => {
  const { meeting, host } = await start();
  const a = await guest(meeting, '甲');
  await host.ok({ type: 'board-open', open: true });
  for (const bad of [null, 'x', [null], [{}], [element('a', 1, { type: 'iframe' })], [element('a', 1, { type: 'image' })], [element('a', 1e12)], [element('a', 1.5)]]) {
    await a.client.denied({ type: 'board', elements: bad });
  }
  await a.client.ok({ type: 'board', elements: [element('l', 1, { link: 'javascript:alert(1)' }), element('m', 1, { link: 'https://a.cn' })] });
  assert.deepEqual([boardOf(host).get('l')?.link, boardOf(host).get('m')?.link], [null, 'https://a.cn']);
  await a.client.denied({ type: 'board', elements: [element('big', 1, { text: 'x'.repeat(200_000) })] });
  await host.ok({ type: 'settings', change: { allowDraw: false } });
  assert.equal(a.client.state.self.draw, false);
  await a.client.denied({ type: 'board', elements: [element('z')] });
  await a.client.denied({ type: 'cursor', x: 1, y: 1 });
  await host.ok({ type: 'board', elements: [element('z')] });
  await host.ok({ type: 'cursor', x: 1, y: 2 });
  assert.ok(a.client.messages.some((m) => m.type === 'cursor' && m.name === '王老师'));
});

test('白板：散会后保存，只有主持人能查看和删除', async () => {
  const { meeting, host, cookie } = await start();
  await host.ok({ type: 'board-open', open: true });
  await host.ok({ type: 'board', elements: [element('keep'), element('gone', 2, { isDeleted: true })] });
  await post(`/api/meetings/${meeting.id}/end`, {}, cookie);
  const get = (url: string, as = '') => app.inject({ url, headers: { cookie: as } });
  assert.deepEqual((await get('/api/boards', cookie)).json().map((b: { title: string }) => b.title), ['周会']);
  assert.deepEqual((await get(`/api/boards/${meeting.id}`, cookie)).json().elements.map((e: BoardElement) => e.id), ['keep']);
  assert.equal((await get(`/api/boards/${meeting.id}`)).statusCode, 401);
  const other = String((await post('/api/auth/login', { username: 'other', password: 'correct horse' })).headers['set-cookie']).split(';')[0];
  assert.equal((await get(`/api/boards/${meeting.id}`, other)).statusCode, 404);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/boards/${meeting.id}`, headers: { cookie } })).statusCode, 200);
  assert.deepEqual((await get('/api/boards', cookie)).json(), []);
});

test('批注：逐段追加，只能撤销自己的，共享者和主持人可清空，换共享就清掉', async () => {
  const { meeting, host } = await start();
  const [a, b] = [await guest(meeting, '甲'), await guest(meeting, '乙')];
  await share(meeting, a.id, 'TR_1');
  const ink = (id: string, points: number[], s = 'TR_1') => ({ type: 'ink', share: s, id, color: 0, points }) as const;
  await b.client.ok(ink('s1', [0.1, 0.1, 0.2, 0.2]));
  await b.client.ok(ink('s1', [0.3, 0.3]));
  await host.ok(ink('s2', [0.5, 0.5]));
  assert.deepEqual(inkOf(a.client).get('s1')?.points, [0.1, 0.1, 0.2, 0.2, 0.3, 0.3]);
  await a.client.denied(ink('s1', [0.9, 0.9]));
  for (const bad of [ink('s3', []), ink('s3', [1]), ink('s3', [5, 5]), ink('s3', [0, 0], 'TR_old'), { ...ink('s3', [0, 0]), color: 9 }]) await b.client.denied(bad);
  const watcher = await Client.open(a.info.ticket);
  assert.equal(inkOf(watcher).size, 2, '后来的人看到已有批注');
  await b.client.ok({ type: 'ink-undo', share: 'TR_1' });
  assert.deepEqual([...inkOf(watcher).keys()], ['s2']);
  await b.client.denied({ type: 'ink-clear', share: 'TR_1', all: true });

  // 关闭书写后，共享者自己仍可以写
  await host.ok({ type: 'settings', change: { allowDraw: false } });
  await b.client.denied(ink('s4', [0, 0]));
  const sharer = await Client.open(a.info.ticket);
  await sharer.ok(ink('s5', [0, 0]));
  await sharer.ok({ type: 'ink-clear', share: 'TR_1', all: true });
  assert.equal(inkOf(host).size, 0);
  await sharer.ok(ink('s6', [0, 0]));
  await share(meeting, a.id, 'TR_1', 'track_unpublished');
  await share(meeting, b.id, 'TR_2');
  await settle();
  assert.equal(inkOf(host).size, 0);
  await sharer.denied(ink('s7', [0, 0]));
});

test('录制页：凭合成钥匙看到主会场的白板和批注，看不到内部名单；结束后钥匙作废', async () => {
  const { meeting, host } = await start();
  await host.ok({ type: 'board-open', open: true });
  await host.ok({ type: 'board', elements: [element('x')] });
  await host.ok({ type: 'record', on: true });
  program.poke(meeting.id);
  await program.settled(meeting.id);
  const { key } = db.prepare('SELECT key FROM runs').get() as { key: string };
  const page = await Client.recorder(key);
  await until(() => page.messages.some((m) => m.type === 'state'));
  assert.equal(boardOf(page).size, 1);
  assert.deepEqual([page.state.boardOpen, page.state.watchPasscode, page.state.waiting, page.state.audience], [true, null, [], []]);
  await host.ok({ type: 'board', elements: [element('y')] });
  await host.ok({ type: 'react', emoji: '👍' });
  assert.equal(boardOf(page).size, 2);
  assert.ok(page.messages.some((m) => m.type === 'reaction'));
  assert.equal(host.state.people.length, 1, '录制页不算参会者');
  assert.equal((await Client.recorder('forged')).closed, CLOSE.badTicket);
  db.prepare('UPDATE runs SET ended_at = 1').run();
  assert.equal((await Client.recorder(key)).closed, CLOSE.badTicket);
});

test('分组：按安排拿到各组令牌，聊天和表情互不相通，广播全员收到', async () => {
  const { meeting, host } = await start();
  const [a, b, c] = [await guest(meeting, '甲'), await guest(meeting, '乙'), await guest(meeting, '丙')];
  await a.client.denied({ type: 'breakout-open', names: ['一'], assign: {}, minutes: null });
  for (const bad of [{ names: [] }, { names: Array(21).fill('x') }, { assign: { [a.id]: 3 } }, { assign: { [a.id]: -1 } }, { minutes: 0 }]) {
    await host.denied({ type: 'breakout-open', names: ['一', '二'], assign: {}, minutes: null, ...bad });
  }
  await host.ok({ type: 'breakout-open', names: ['一组', '二组'], assign: { [a.id]: 1, [b.id]: 1, [c.id]: 2, p_gone: 2 }, minutes: 10 });
  assert.deepEqual([a.client.state.self.room, c.client.state.self.room, host.state.self.room], [1, 2, 0]);
  assert.deepEqual(a.client.state.breakout?.names, ['一组', '二组']);

  const token = (await roomToken(meeting, a.info.ticket)).json() as RoomToken;
  assert.equal((await new TokenVerifier(KEY, SECRET).verify(token.token)).video?.room, `${meeting.id}:1`);
  assert.ok(media.rooms.has(`${meeting.id}:1`));
  // 刷新页面直接回到所在的组
  assert.equal((await joinAs(meeting, '甲', a.info.ticket)).json<Extract<JoinResponse, { status: 'ok' }>>().room, 1);

  await a.client.ok({ type: 'chat', text: '一组内部' });
  await a.client.ok({ type: 'react', emoji: '👍' });
  await host.ok({ type: 'chat', text: '主会场' });
  assert.deepEqual([b.client.texts, c.client.texts, host.texts], [['一组内部'], [], ['主会场']]);
  assert.deepEqual([b, c].map((p) => p.client.messages.some((m) => m.type === 'reaction')), [true, false]);
  assert.deepEqual((await Client.open(c.info.ticket)).texts, ['主会场'], '补发的历史不含别组的消息');
  await host.ok({ type: 'breakout-broadcast', text: '还有两分钟' });
  const c2 = await Client.open(c.info.ticket);
  await settle();
  await host.ok({ type: 'breakout-broadcast', text: '准备回来' });
  assert.ok(c2.messages.some((m) => m.type === 'notice' && m.text === '王老师：准备回来'));
  assert.ok(b.client.messages.some((m) => m.type === 'notice' && m.text.includes('还有两分钟')));
});

test('分组：组内不受主会场发言限制，主持人能管到各组的人', async () => {
  const { meeting, host } = await start();
  const a = await guest(meeting, '甲');
  await host.ok({ type: 'settings', change: { allowUnmute: false, allowShare: false } });
  assert.deepEqual((await roomToken(meeting, a.info.ticket)).json().rights, { speak: false, share: false });
  await host.ok({ type: 'breakout-open', names: ['一'], assign: { [a.id]: 1 }, minutes: null });
  assert.deepEqual((await roomToken(meeting, a.info.ticket)).json().rights, { speak: true, share: true });
  const rooms: string[] = [];
  media.remove = async (room) => { rooms.push(room); };
  await host.ok({ type: 'remove', identity: a.id });
  assert.deepEqual(rooms, [`${meeting.id}:1`]);
  assert.equal((await roomToken(meeting, a.info.ticket)).statusCode, 403);
});

test('分组：主持人可巡视和调人，参会者只能自己回主会场', async () => {
  const { meeting, host } = await start();
  const a = await guest(meeting, '甲');
  const me = host.state.self.identity;
  await host.denied({ type: 'breakout-move', identity: me, room: 1 });
  await host.ok({ type: 'breakout-open', names: ['一', '二'], assign: { [a.id]: 1 }, minutes: null });
  await host.ok({ type: 'breakout-move', identity: me, room: 2 });
  assert.equal(host.state.self.room, 2);
  await a.client.denied({ type: 'breakout-move', identity: a.id, room: 2 });
  await a.client.denied({ type: 'breakout-move', identity: me, room: 0 });
  await a.client.ok({ type: 'breakout-move', identity: a.id, room: 0 });
  assert.equal(a.client.state.self.room, 0);
  await host.denied({ type: 'breakout-move', identity: a.id, room: 3 });
  await host.ok({ type: 'breakout-move', identity: a.id, room: 2 });
  // 拿旧房间的令牌连上来会被断开
  media.calls.length = 0;
  await webhook({ event: 'participant_joined', room: { name: `${meeting.id}:1` }, participant: { identity: a.id } });
  assert.deepEqual(media.calls, [['remove', a.id]]);
  await webhook({ event: 'participant_joined', room: { name: `${meeting.id}:2` }, participant: { identity: a.id } });
  assert.equal(media.calls.length, 1);
});

test('分组：主会场空了会议仍在进行；倒计时到点全员收回；都走了才算散会', async () => {
  const { meeting, host } = await start();
  const a = await guest(meeting, '甲');
  await host.ok({ type: 'breakout-open', names: ['一'], assign: { [a.id]: 1, [host.state.self.identity]: 1 }, minutes: null });
  await roomToken(meeting, a.info.ticket);
  const status = () => (db.prepare('SELECT status FROM meetings').get() as { status: string }).status;
  media.rooms.delete(meeting.id);
  await webhook({ event: 'room_finished', room: { name: meeting.id } });
  assert.equal(status(), 'live');
  assert.equal((await joinAs(meeting, '迟到的')).json().status, 'ok');

  await host.ok({ type: 'breakout-close', seconds: 1 });
  assert.ok(a.client.state.breakout?.endsAt);
  await until(() => a.client.state.breakout === null);
  assert.equal(a.client.state.self.room, 0);
  media.rooms.clear();
  await webhook({ event: 'room_finished', room: { name: `${meeting.id}:1` } });
  assert.equal(status(), 'idle');
});

test('分组时录制：主会场没人时暂停而不是报错，有人后继续', async () => {
  const { meeting, host } = await start();
  await host.ok({ type: 'record', on: true });
  program.poke(meeting.id);
  await program.settled(meeting.id);
  await host.ok({ type: 'breakout-open', names: ['一'], assign: { [host.state.self.identity]: 1 }, minutes: null });
  media.rooms.delete(meeting.id);
  media.egress.clear();
  db.prepare('UPDATE runs SET started_at = 0').run();
  const notices = () => host.messages.filter((m: ServerMessage) => m.type === 'notice').length;
  for (let i = 0; i < 5; i++) {
    program.poke(meeting.id);
    await program.settled(meeting.id);
  }
  assert.deepEqual([media.egress.size, program.status(meeting.id).recording, notices()], [0, 'starting', 0]);
  media.rooms.add(meeting.id);
  program.poke(meeting.id);
  await program.settled(meeting.id);
  assert.equal(program.status(meeting.id).recording, 'on');
});
