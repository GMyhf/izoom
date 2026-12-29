import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { TokenVerifier } from 'livekit-server-sdk';
import { emptyState, writeState } from '../src/guard.ts';
import { app, dataDir, db, joinOk, KEY, login, media, newMeeting, PASSWORD, post, SECRET, webhook } from './helpers.ts';

test('登录：密码错误被拒，正确后能识别身份，退出后失效', async () => {
  assert.equal((await post('/api/auth/login', { username: 'teacher', password: 'wrong' })).statusCode, 401);
  assert.equal((await post('/api/auth/login', { username: 'nobody', password: 'wrong' })).statusCode, 401);
  const cookie = await login();
  const me = await app.inject({ url: '/api/auth/me', headers: { cookie } });
  assert.equal(me.json().user.displayName, '王老师');
  assert.ok(!me.body.includes('hash'));
  await post('/api/auth/logout', {}, cookie);
  assert.equal((await app.inject({ url: '/api/auth/me', headers: { cookie } })).json().user, null);
});

test('登录：同一来源失败过多后被限制，并发猜测也算数，其他来源不受影响', async () => {
  const codes = await Promise.all(Array.from({ length: 25 }, () =>
    post('/api/auth/login', { username: 'teacher', password: 'wrong' }).then((r) => r.statusCode)));
  assert.equal(codes.filter((c) => c === 429).length, 5);
  assert.equal((await post('/api/auth/login', { username: 'teacher', password: PASSWORD })).statusCode, 429);
  assert.equal((await post('/api/auth/login', { username: 'teacher', password: PASSWORD }, '', '10.0.0.2')).statusCode, 200);
});

test('修改密码后旧登录全部失效', async () => {
  const [a, b] = [await login(), await login()];
  assert.equal((await post('/api/auth/password', { current: 'bad', next: 'brand new pass' }, a)).statusCode, 403);
  assert.equal((await post('/api/auth/password', { current: PASSWORD, next: 'short' }, a)).statusCode, 400);
  assert.equal((await post('/api/auth/password', { current: PASSWORD, next: 'brand new pass' }, a)).statusCode, 200);
  for (const cookie of [a, b]) {
    assert.equal((await app.inject({ url: '/api/auth/me', headers: { cookie } })).json().user, null);
  }
});

test('会议：只有登录用户能创建，只能管理自己的会议', async () => {
  assert.equal((await post('/api/meetings', { title: 'x' })).statusCode, 401);
  const cookie = await login();
  const meeting = await newMeeting(cookie, { title: '  组会  ', scheduledAt: Date.now() + 3600_000, durationMin: 90 });
  assert.match(meeting.number, /^[1-9]\d{8}$/);
  assert.match(meeting.passcode, /^\d{6}$/);
  assert.equal(meeting.title, '组会');
  const other = await login('other');
  assert.equal((await post(`/api/meetings/${meeting.id}/end`, {}, other)).statusCode, 404);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/meetings/${meeting.id}`, headers: { cookie: other } })).statusCode, 404);
  assert.deepEqual((await app.inject({ url: '/api/meetings', headers: { cookie: other } })).json(), []);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/meetings/${meeting.id}`, headers: { cookie } })).statusCode, 200);
});

test('入会：会议号不存在与密码错误的响应完全一样', async () => {
  const meeting = await newMeeting(await login());
  const wrong = await post(`/api/join/${meeting.number}`, { name: '甲', passcode: 'nope' });
  const missing = await post('/api/join/000000000', { name: '甲', passcode: 'nope' });
  const malformed = await post('/api/join/abc', { name: '甲' });
  assert.deepEqual([wrong.statusCode, wrong.body], [403, missing.body]);
  assert.deepEqual([missing.statusCode, malformed.statusCode, malformed.body], [403, 403, missing.body]);
});

test('入会：主持人未到时访客等待且拿不到令牌，主持人到场后可进', async () => {
  const cookie = await login();
  const meeting = await newMeeting(cookie);
  const guest = { name: '小明', passcode: meeting.passcode };
  const waiting = (await post(`/api/join/${meeting.number}`, guest)).json();
  assert.deepEqual(waiting, { status: 'waiting-host', title: '周会' });
  assert.equal(media.rooms.size, 0);

  const host = await joinOk(meeting, { name: '王老师' }, cookie);
  assert.equal(host.role, 'host');
  assert.equal(host.passcode, meeting.passcode);

  const joined = await joinOk(meeting, guest);
  assert.equal(joined.role, 'participant');
  assert.equal(joined.passcode, undefined);
  assert.equal(joined.meetingId, undefined);
  assert.deepEqual(joined.rights, { speak: true, share: true });
  const claims = await new TokenVerifier(KEY, SECRET).verify(joined.token);
  assert.equal(claims.sub, joined.identity);
  assert.equal(claims.name, '小明');
  assert.equal(claims.video?.room, meeting.id);
  for (const grant of ['roomAdmin', 'roomCreate', 'roomRecord', 'roomList', 'canUpdateOwnMetadata'] as const) {
    assert.ok(!claims.video?.[grant], `不应授予 ${grant}`);
  }
});

test('入会：房间已消失但事件丢失时，访客仍需等待', async () => {
  const cookie = await login();
  const meeting = await newMeeting(cookie);
  await joinOk(meeting, { name: '王老师' }, cookie);
  media.rooms.clear();
  const res = await post(`/api/join/${meeting.number}`, { name: '小明', passcode: meeting.passcode });
  assert.equal(res.json().status, 'waiting-host');
});

test('入会：允许提前入会时不必等主持人', async () => {
  const meeting = await newMeeting(await login(), { title: '自习', joinBeforeHost: true });
  await joinOk(meeting, { name: '小明', passcode: meeting.passcode });
});

test('入会：带凭据回来沿用原身份，伪造或跨会议的凭据无效', async () => {
  const cookie = await login();
  const [a, b] = [await newMeeting(cookie, { title: 'A', joinBeforeHost: true }), await newMeeting(cookie, { title: 'B', joinBeforeHost: true })];
  const first = await joinOk(a, { name: '小明', passcode: a.passcode });
  const again = await joinOk(a, { name: '小明2', passcode: a.passcode, ticket: first.ticket });
  assert.equal(again.identity, first.identity);
  assert.notEqual((await joinOk(a, { name: '小明', passcode: a.passcode, ticket: 'forged' })).identity, first.identity);
  assert.notEqual((await joinOk(b, { name: '小明', passcode: b.passcode, ticket: first.ticket })).identity, first.identity);
  // 有凭据也不能绕过会议密码
  assert.equal((await post(`/api/join/${a.number}`, { name: '小明', ticket: first.ticket })).statusCode, 403);
});

test('入会：昵称去掉控制字符，空昵称被拒', async () => {
  const meeting = await newMeeting(await login(), { title: 'A', joinBeforeHost: true });
  const res = await joinOk(meeting, { name: ' 小\u202E明\u0000 ', passcode: meeting.passcode });
  assert.equal((await new TokenVerifier(KEY, SECRET).verify(res.token)).name, '小明');
  assert.equal((await post(`/api/join/${meeting.number}`, { name: '\u200B ', passcode: meeting.passcode })).statusCode, 400);
});

test('猜会议密码的次数受限，主持人不受影响', async () => {
  const cookie = await login();
  const meeting = await newMeeting(cookie);
  for (let i = 0; i < 30; i++) await post(`/api/join/${meeting.number}`, { name: '甲', passcode: 'x' });
  assert.equal((await post(`/api/join/${meeting.number}`, { name: '甲', passcode: meeting.passcode })).statusCode, 429);
  await joinOk(meeting, { name: '王老师' }, cookie);
});

test('结束会议：房间关闭，之后包括主持人都不能再进', async () => {
  const cookie = await login();
  const meeting = await newMeeting(cookie);
  await joinOk(meeting, { name: '王老师' }, cookie);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/meetings/${meeting.id}`, headers: { cookie } })).statusCode, 409);
  assert.equal((await post(`/api/meetings/${meeting.id}/end`, {}, cookie)).statusCode, 200);
  assert.equal(media.rooms.size, 0);
  assert.equal((await post(`/api/join/${meeting.number}`, { name: '王老师' }, cookie)).statusCode, 410);
  assert.equal((await post(`/api/join/${meeting.number}`, { name: '甲', passcode: meeting.passcode })).statusCode, 410);
});

test('webhook：验签，记录出入时间，房间结束后回到未开始', async () => {
  const unsigned = await app.inject({ method: 'POST', url: '/api/livekit/webhook', payload: '{}', headers: { 'content-type': 'application/webhook+json' } });
  assert.equal(unsigned.statusCode, 401);
  const cookie = await login();
  const meeting = await newMeeting(cookie);
  const host = await joinOk(meeting, { name: '王老师' }, cookie);
  const room = { name: meeting.id };
  const status = () => (db.prepare('SELECT status FROM meetings WHERE id = ?').get(meeting.id) as { status: string }).status;
  assert.equal((await webhook({ event: 'participant_joined', room, participant: { identity: host.identity } })).statusCode, 200);
  assert.ok((db.prepare('SELECT joined_at FROM participants WHERE identity = ?').get(host.identity) as { joined_at: number }).joined_at);
  // 迟到的结束事件不影响已重新打开的房间
  await webhook({ event: 'room_finished', room });
  assert.equal(status(), 'live');
  media.rooms.clear();
  await webhook({ event: 'room_finished', room });
  assert.equal(status(), 'idle');
});

test('系统状态：只有主持人能看，问题来自值守程序留下的结果', async () => {
  const system = (cookie = '') => app.inject({ method: 'GET', url: '/api/system', headers: { cookie } });
  assert.equal((await system()).statusCode, 401);
  const cookie = await login();
  assert.deepEqual((await system(cookie)).json(), { problems: [], backupAt: null });
  const problems = [{ key: 'docker', text: '录制不可用', seen: 1, since: 1 }, { key: 'site', text: '只见过一次', seen: 1, since: null }];
  await writeState(path.join(dataDir, 'status.json'), { ...emptyState(), checkedAt: Date.now(), backupAt: 5, problems });
  assert.deepEqual((await system(cookie)).json(), { problems: ['录制不可用'], backupAt: 5 });
});
