import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CLOSE, type Command, type JoinResponse } from '@izoom/shared';
import { Client, guest, joinAs, settle, start, until } from './client.ts';
import { db, joinOk, login, media, newMeeting, post, sweep, webhook } from './helpers.ts';

test('连接：凭据无效会被断开，第二个连接顶掉第一个', async () => {
  assert.equal((await Client.open('forged')).closed, CLOSE.badTicket);
  const { meeting } = await start();
  const a = await guest(meeting, '甲');
  const again = await Client.open(a.info.ticket);
  await until(() => a.client.closed !== undefined);
  assert.equal(a.client.closed, CLOSE.replaced);
  await settle();
  assert.equal(again.state.people.length, 2);
});

test('等候室：未放行前拿不到令牌和任何会议内容，放行后可入会', async () => {
  const { meeting, host } = await start({ waitingRoom: true });
  const res = (await joinAs(meeting, '小红')).json() as Extract<JoinResponse, { status: 'waiting-room' }>;
  assert.deepEqual(Object.keys(res).sort(), ['status', 'ticket', 'title']);
  const waiting = await Client.open(res.ticket);
  await settle();
  await host.ok({ type: 'chat', text: '内部消息' });
  await host.ok({ type: 'react', emoji: '👍' });
  assert.deepEqual([...new Set(waiting.messages.map((m) => m.type))], ['waiting']);
  await waiting.denied({ type: 'chat', text: '放我进去' });
  await waiting.denied({ type: 'admit-all' });
  assert.equal((await joinAs(meeting, '小红', res.ticket)).json().status, 'waiting-room');

  assert.deepEqual(host.state.waiting.map((w) => w.name), ['小红']);
  await host.ok({ type: 'admit', identity: host.state.waiting[0].identity });
  assert.equal(waiting.state.self.role, 'participant');
  assert.deepEqual(waiting.state.waiting, []);
  assert.ok(!waiting.texts.includes('内部消息'));
  assert.equal((await joinAs(meeting, '小红', res.ticket)).json().status, 'ok');
});

test('等候室：离开的人从名单消失，关掉等候室时一并放行', async () => {
  const { meeting, host } = await start({ waitingRoom: true });
  const [a, b] = [(await joinAs(meeting, '甲')).json(), (await joinAs(meeting, '乙')).json()];
  const [ca, cb] = [await Client.open(a.ticket), await Client.open(b.ticket)];
  await settle();
  assert.equal(host.state.waiting.length, 2);
  ca.close();
  await until(() => host.state.waiting.length === 1);
  await host.ok({ type: 'settings', change: { waitingRoom: false } });
  assert.equal(cb.state.self.role, 'participant');
});

test('锁定：新人进不来，已在会中的人断线能回来，主持人不受影响', async () => {
  const { meeting, host, cookie, info } = await start();
  const a = await guest(meeting, '甲');
  await host.ok({ type: 'settings', change: { locked: true } });
  assert.equal((await joinAs(meeting, '乙')).json().code, 'meeting-locked');
  assert.equal((await joinAs(meeting, '甲', a.info.ticket)).json().status, 'ok');
  await joinOk(meeting, { name: '王老师', ticket: info.ticket }, cookie);
});

test('移出：断开连接，旧凭据、新凭据和旧令牌都进不来，允许后可以回来', async () => {
  const { meeting, host } = await start();
  const a = await guest(meeting, '甲');
  await host.ok({ type: 'remove', identity: a.id });
  await until(() => a.client.closed !== undefined);
  assert.equal(a.client.closed, CLOSE.removed);
  assert.deepEqual(media.calls, [['remove', a.id]]);
  assert.equal((await joinAs(meeting, '甲', a.info.ticket)).json().code, 'removed');
  assert.equal((await joinAs(meeting, '甲')).json().code, 'removed');
  assert.equal((await Client.open(a.info.ticket)).closed, CLOSE.removed);
  // 拿着没过期的 LiveKit 令牌直接连上来，会被再次踢出
  media.calls.length = 0;
  await webhook({ event: 'participant_joined', room: { name: meeting.id }, participant: { identity: a.id } });
  assert.deepEqual(media.calls, [['remove', a.id]]);

  await host.ok({ type: 'unban', identity: a.id });
  assert.equal((await joinAs(meeting, '甲')).json().status, 'ok');
});

test('权限：参会者不能执行任何管理操作', async () => {
  const { meeting, host, info } = await start({ waitingRoom: false });
  const [a, b] = [await guest(meeting, '甲'), await guest(meeting, '乙')];
  const commands: Command[] = [
    { type: 'admit', identity: b.id }, { type: 'admit-all' }, { type: 'remove', identity: b.id }, { type: 'unban', identity: b.id },
    { type: 'mute', identity: b.id }, { type: 'mute-all' }, { type: 'ask-unmute', identity: b.id }, { type: 'stop-video', identity: b.id },
    { type: 'allow-speak', identity: a.id, allow: true }, { type: 'lower-hand', identity: b.id }, { type: 'set-cohost', identity: a.id, cohost: true },
    { type: 'settings', change: { locked: true } }, { type: 'poll-create', question: '?', options: ['a', 'b'], multiple: false },
    { type: 'poll-close', pollId: 1 },
  ];
  for (const cmd of commands) await a.client.denied(cmd);
  assert.deepEqual(media.calls, []);
  assert.equal(host.state.settings.locked, false);
  assert.equal(host.state.people.find((p) => p.identity === info.identity)?.role, 'host');
  assert.deepEqual([a.client.state.waiting, a.client.state.removed], [[], []]);
});

test('联席主持人：能管参会者，不能管主持人、不能再任命别人；撤职立即生效', async () => {
  const { meeting, host, info } = await start();
  const [a, b] = [await guest(meeting, '甲'), await guest(meeting, '乙')];
  await host.ok({ type: 'set-cohost', identity: a.id, cohost: true });
  assert.equal(a.client.state.self.role, 'cohost');
  await a.client.ok({ type: 'mute', identity: b.id });
  for (const type of ['mute', 'remove', 'stop-video', 'ask-unmute'] as const) await a.client.denied({ type, identity: info.identity });
  await a.client.denied({ type: 'set-cohost', identity: b.id, cohost: true });
  // 重进后仍是联席主持人
  assert.equal(((await joinAs(meeting, '甲', a.info.ticket)).json() as { role: string }).role, 'cohost');
  await host.ok({ type: 'set-cohost', identity: a.id, cohost: false });
  await a.client.denied({ type: 'mute', identity: b.id });
});

test('静音与发言限制：全体静音不影响主持人，关闭自行发言后可单独放行', async () => {
  const { meeting, host, info } = await start();
  const a = await guest(meeting, '甲');
  await host.ok({ type: 'mute-all' });
  assert.deepEqual(media.calls.at(-1), ['mute', 'microphone', [info.identity]]);

  await host.ok({ type: 'settings', change: { allowUnmute: false, allowShare: false } });
  assert.deepEqual(media.calls.at(-1), ['rights', a.id, { speak: false, share: false }]);
  assert.equal(a.client.state.self.speak, false);
  assert.equal(host.state.self.speak, true);
  // 新进来的人，令牌里就没有权限
  const b = await guest(meeting, '乙');
  assert.deepEqual(b.info.rights, { speak: false, share: false });

  await a.client.ok({ type: 'hand', up: true });
  assert.ok(host.state.people.find((p) => p.identity === a.id)?.handAt);
  await host.ok({ type: 'allow-speak', identity: a.id, allow: true });
  assert.deepEqual(media.calls.at(-1), ['rights', a.id, { speak: true, share: false }]);
  assert.equal(host.state.people.find((p) => p.identity === a.id)?.handAt, null);

  // 放开再关闭：之前的单独许可不应残留
  await host.ok({ type: 'settings', change: { allowUnmute: true } });
  await host.ok({ type: 'settings', change: { allowUnmute: false } });
  assert.equal(a.client.state.self.speak, false);
  await host.ok({ type: 'ask-unmute', identity: a.id });
  assert.ok(a.client.messages.some((m) => m.type === 'ask-unmute'));
});

test('聊天：私聊只有双方看到，后来的人看不到之前的消息，重连能补回', async () => {
  const { meeting, host, info } = await start();
  const [a, b] = [await guest(meeting, '甲'), await guest(meeting, '乙')];
  await a.client.ok({ type: 'chat', text: ' 大家好 ' });
  await a.client.ok({ type: 'chat', text: '悄悄话', to: b.id });
  assert.deepEqual([host.texts, a.client.texts, b.client.texts], [['大家好'], ['大家好', '悄悄话'], ['大家好', '悄悄话']]);
  assert.deepEqual((await Client.open(a.info.ticket)).texts, ['大家好', '悄悄话']);
  assert.deepEqual((await guest(meeting, '丙')).client.texts, []);

  await b.client.denied({ type: 'chat', text: '   ' });
  await b.client.denied({ type: 'chat', text: 'x'.repeat(2001) });
  await b.client.denied({ type: 'chat', text: 'x', to: 'p_nobody' });
  await host.ok({ type: 'settings', change: { allowChat: false } });
  await b.client.denied({ type: 'chat', text: '还能说吗' });
  await b.client.denied({ type: 'chat', text: '还能说吗', to: a.id });
  await b.client.ok({ type: 'chat', text: '老师我有问题', to: info.identity });
  await host.ok({ type: 'chat', text: '请说' });
});

test('投票：进行中只有主持人看到票数，可改票，结束后公开且不能再投', async () => {
  const { meeting, host } = await start();
  const [a, b] = [await guest(meeting, '甲'), await guest(meeting, '乙')];
  await host.denied({ type: 'poll-create', question: '选哪个', options: ['只有一个', ' '], multiple: false });
  await host.ok({ type: 'poll-create', question: '选哪个', options: ['A', 'B'], multiple: false });
  const pollId = host.state.polls[0].id;
  for (const choices of [[], [0, 1], [2], [-1], [0.5], ['0']]) await a.client.denied({ type: 'poll-vote', pollId, choices });
  await a.client.ok({ type: 'poll-vote', pollId, choices: [0] });
  await a.client.ok({ type: 'poll-vote', pollId, choices: [1] });
  await b.client.ok({ type: 'poll-vote', pollId, choices: [1] });
  assert.deepEqual([host.state.polls[0].counts, host.state.polls[0].voters], [[0, 2], 2]);
  assert.deepEqual([a.client.state.polls[0].counts, a.client.state.polls[0].mine], [null, [1]]);
  await host.ok({ type: 'poll-close', pollId });
  assert.deepEqual(a.client.state.polls[0].counts, [0, 2]);
  await a.client.denied({ type: 'poll-vote', pollId, choices: [0] });
  // 别的会议的投票碰不到
  const other = await start();
  await other.host.denied({ type: 'poll-close', pollId });
});

test('异常消息不影响服务，刷屏会被限速', async () => {
  const { meeting, host } = await start();
  const a = await guest(meeting, '甲');
  for (const cmd of [null, 1, {}, { type: 'nope' }, { type: 'chat' }, { type: 'mute', identity: {} }, { type: 'settings' }]) await a.client.denied(cmd as object);
  const results = await Promise.all(Array.from({ length: 30 }, () => a.client.send({ type: 'react', emoji: '👍' })));
  assert.ok(results.some((e) => e?.includes('太快')));
  await host.ok({ type: 'react', emoji: '👍' });
});

test('结束会议：包括等候室里的人都会收到通知并断开', async () => {
  const { meeting, cookie, host } = await start({ waitingRoom: true });
  const waiting = await Client.open((await joinAs(meeting, '小红')).json().ticket);
  await post(`/api/meetings/${meeting.id}/end`, {}, cookie);
  await until(() => waiting.closed !== undefined && host.closed !== undefined);
  assert.deepEqual([waiting.closed, host.closed], [CLOSE.ended, CLOSE.ended]);
});

test('在会议连接里结束会议：只有主持人可以，联席主持人不行', async () => {
  const { meeting, cookie, host } = await start();
  const a = await guest(meeting, '甲');
  await host.ok({ type: 'set-cohost', identity: a.id, cohost: true });
  await a.client.denied({ type: 'end' });
  assert.equal(host.closed, undefined);
  // 回执就是连接以“会议已结束”断开
  void host.send({ type: 'end' }).catch(() => {});
  await until(() => a.client.closed !== undefined && host.closed !== undefined);
  assert.deepEqual([a.client.closed, host.closed], [CLOSE.ended, CLOSE.ended]);
  assert.equal(media.rooms.size, 0);
  assert.equal((await post(`/api/join/${meeting.number}`, { name: '王老师' }, cookie)).statusCode, 410);
});

test('人都走后再开会：重新过门禁，限制和任命清零，等候的人仍在', async () => {
  const { meeting, cookie, host } = await start();
  const a = await guest(meeting, '甲');
  await host.ok({ type: 'set-cohost', identity: a.id, cohost: true });
  await host.ok({ type: 'settings', change: { waitingRoom: true, allowUnmute: false } });
  const waiting = await Client.open((await joinAs(meeting, '小红')).json().ticket);
  for (const c of [host, a.client]) c.close();
  media.rooms.clear();
  await webhook({ event: 'room_finished', room: { name: meeting.id } });

  const back = await Client.open((await joinOk(meeting, { name: '王老师' }, cookie)).ticket);
  await settle();
  assert.deepEqual(back.state.settings, { waitingRoom: true, locked: false, allowShare: true, allowUnmute: true, allowChat: true, allowAudienceChat: true, allowDraw: true });
  assert.deepEqual(back.state.waiting.map((w) => w.name), ['小红']);
  assert.equal(waiting.closed, undefined);
  assert.equal((await joinAs(meeting, '甲', a.info.ticket)).json().status, 'waiting-room');
});

test('服务重启后访客先回来：会议设置和任命不丢；一直没人才算散会', async () => {
  const { meeting, cookie, host } = await start();
  const a = await guest(meeting, '甲');
  await host.ok({ type: 'set-cohost', identity: a.id, cohost: true });
  await host.ok({ type: 'settings', change: { allowShare: false } });
  media.rooms.clear();
  assert.equal((await joinAs(meeting, '甲', a.info.ticket)).json().status, 'waiting-host');
  await sweep(0);
  await sweep(60_000);
  await joinOk(meeting, { name: '王老师' }, cookie);
  const back = (await joinAs(meeting, '甲', a.info.ticket)).json();
  assert.deepEqual([back.status, back.role], ['ok', 'cohost']);
  await settle();
  assert.equal(host.state.settings.allowShare, false);

  const status = () => (db.prepare('SELECT status FROM meetings').get() as { status: string }).status;
  await sweep(300_000);
  media.rooms.clear();
  await sweep(400_000);
  await sweep(500_000);
  assert.equal(status(), 'live');
  await sweep(520_000);
  assert.equal(status(), 'idle');
});

/** 主持人和 count 位参会者都在会里 */
async function crowd(count: number, input: object = {}) {
  const started = await start(input);
  const people = await Promise.all(Array.from({ length: count }, (_, i) => guest(started.meeting, `p${i}`)));
  return { ...started, people };
}
const FULL = '会议已满（最多 30 人），请等有人离开后再试';

test('人数上限：第 31 人被拒绝并说明原因，会里的人能重连，有人离开就能进', async () => {
  const { cookie, meeting, info, people } = await crowd(29);
  const refused = await joinAs(meeting, '迟到');
  assert.deepEqual([refused.statusCode, refused.json().code, refused.json().message], [503, 'full', FULL]);
  assert.equal((await joinAs(meeting, 'p0', people[0]!.info.ticket)).statusCode, 200, '断线重连不受影响');
  await joinOk(meeting, { name: '王老师', ticket: info.ticket }, cookie);
  people[1]!.client.close();
  await settle();
  assert.equal((await joinAs(meeting, '迟到')).statusCode, 200);
  // 刚拿到令牌、还没连上的人已经占了座位
  assert.equal((await joinAs(meeting, '更迟')).statusCode, 503);
  assert.equal((await joinAs(meeting, 'p1', people[1]!.info.ticket)).statusCode, 503, '离开后座位给了别人');
});

test('人数上限：主持人没到时给主持人留一个位子', async () => {
  const cookie = await login();
  const meeting = await newMeeting(cookie, { title: '周会', joinBeforeHost: true });
  await Promise.all(Array.from({ length: 29 }, (_, i) => guest(meeting, `p${i}`)));
  assert.equal((await joinAs(meeting, '迟到')).statusCode, 503);
  await Client.open((await joinOk(meeting, { name: '王老师' }, cookie)).ticket);
  assert.equal((await joinAs(meeting, '迟到')).statusCode, 503);
});

test('人数上限：满员时仍可在等候室等，放行时坐满为止并告诉主持人', async () => {
  const { meeting, host, people } = await crowd(28);
  await host.ok({ type: 'settings', change: { waitingRoom: true } });
  const waiting: Client[] = [];
  for (const name of ['甲', '乙']) waiting.push(await Client.open((await joinAs(meeting, name)).json().ticket));
  await settle();
  assert.match((await host.send({ type: 'admit-all' }))!, /会议已满（最多 30 人），其余的人还在等候室/);
  assert.equal(waiting[0]!.state.self.role, 'participant');
  assert.deepEqual(host.state.waiting.map((w) => w.name), ['乙']);
  const rest = { type: 'admit', identity: host.state.waiting[0]!.identity } as const;
  assert.match((await host.send(rest))!, /有人离开后才能准许/);
  people[0]!.client.close();
  await settle();
  await host.ok(rest);
  assert.equal(waiting[1]!.state.self.role, 'participant');
});
