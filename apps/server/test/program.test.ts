import assert from 'node:assert/strict';
import { readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import type { Recording, WatchResponse } from '@izoom/shared';
import { COST, Gate, meetingCost } from '../src/bandwidth.ts';
import { parseSegments, selectSegments } from '../src/program.ts';
import { Client, guest, joinAs, settle, start, until } from './client.ts';
import { app, dataDir, db, disk, encoder, joinOk, media, newMeeting, login, post, program, webhook } from './helpers.ts';

const playlist = (start: number, count: number, seconds = 2) => ['#EXTM3U', '#EXT-X-VERSION:4',
  ...Array.from({ length: count }, (_, i) => [
    `#EXT-X-PROGRAM-DATE-TIME:${new Date(start + i * seconds * 1000).toISOString()}`, `#EXTINF:${seconds}.000,`, `seg_${String(i).padStart(5, '0')}.ts`]).flat()].join('\n');

/** 模拟录制组件写出切片 */
async function writeSegments(startAt: number, count: number) {
  const runId = [...media.egress.values()].at(-1)!;
  const dir = path.join(dataDir, 'program', runId);
  await writeFile(path.join(dir, 'index.m3u8'), playlist(startAt, count));
  await writeFile(path.join(dir, 'live.m3u8'), playlist(startAt, count));
  for (let i = 0; i < count; i++) await writeFile(path.join(dir, `seg_${String(i).padStart(5, '0')}.ts`), 'ts');
  return dir;
}
const sync = async (id: string) => { program.poke(id); await program.settled(id); await settle(); };
const recordings = async (cookie: string) => (await app.inject({ url: '/api/recordings', headers: { cookie } })).json() as Recording[];
const watch = async (number: string, passcode: string, client: string, ticket?: string) =>
  post(`/api/watch/${number}`, { name: client, passcode, ...(ticket ? { ticket } : {}) }, `izoom_client=${encodeURIComponent(client)}`);

/** 把正在进行的录制倒填成 ms 毫秒前开始 */
function backdate(ms: number) {
  db.prepare('UPDATE recordings SET started_at = ?').run(Date.now() - ms);
  db.prepare('UPDATE runs SET started_at = ? WHERE ended_at IS NULL').run(Date.now() - ms - 1000);
}

/** 开播并让两档画面就绪 */
async function live() {
  const s = await start();
  await s.host.ok({ type: 'live', on: true });
  await sync(s.meeting.id);
  await writeSegments(Date.now(), 3);
  await sync(s.meeting.id);
  const code = s.host.state.watchPasscode!;
  const viewer = async (name: string) => {
    const res = await watch(s.meeting.number, code, name);
    const info = res.json() as Extract<WatchResponse, { status: 'ok' }>;
    assert.equal(info.status, 'ok', res.body);
    const cookie = String([res.headers['set-cookie']].flat().find((c) => c?.startsWith('izoom_watch='))).split(';')[0];
    const client = await Client.open(info.ticket);
    return { info, cookie, client, id: client.state.self.identity };
  };
  return { ...s, code, viewer };
}
const fetchLive = (id: string, file: string, cookie = '') => app.inject({ url: `/api/live/${id}/${file}`, headers: { cookie } });

test('切片选择：不含按下录制之前的内容，结尾按时长截断', () => {
  const segments = parseSegments(playlist(100_000, 5));
  assert.deepEqual(segments[1], { file: 'seg_00001.ts', start: 102_000, end: 104_000 });
  assert.deepEqual(selectSegments(segments, 101_000, 105_500), { files: ['seg_00001.ts', 'seg_00002.ts'], ms: 3500 });
  assert.deepEqual(selectSegments(segments, 0, 999_999).ms, 10_000);
  assert.deepEqual(selectSegments([], 0, 1), { files: [], ms: 0 });
});

test('带宽闸门：先降清晰度，再排队，按先来后到放行，走掉的人不占位', () => {
  let now = 0;
  const load = { meetings: new Map([['a', 2]]), viewers: 0 };
  // 除去 2 位参会者，剩 5 Mbps 给观众：540p 最多 10 人
  const quality = new Gate(2 * COST.participant + 5, () => load);
  const low = (viewers: number) => { load.viewers = viewers; return quality.low; };
  assert.deepEqual([low(10), low(11), low(9), low(8)], [false, true, true, false], '刚低于门槛不立即恢复');

  // 预算刚好容纳 2 位参会者加 6 路 360p
  const gate = new Gate(2 * COST.participant + 6 * COST.low + 0.01, () => load, () => now);
  load.viewers = 5;
  assert.equal(gate.request('a'), 0);
  assert.equal(gate.request('a'), 0, '重复请求不多占名额');
  assert.deepEqual([gate.request('b'), gate.request('c'), gate.request('b')], [1, 2, 1]);
  gate.connected('a');
  load.viewers = 6;
  assert.equal(gate.request('b'), 1);
  load.viewers = 5;
  assert.equal(gate.request('c'), 2, '排在后面的不能插队');
  assert.equal(gate.request('b'), 0);
  // b 拿到名额却没连上，过期后让给 c
  now = 14_000;
  assert.equal(gate.request('c'), 1);
  now = 28_000;
  assert.equal(gate.request('c'), 0);
  assert.equal(gate.participantFits('a'), false);
});

test('带宽估算：人越多每人收的越多，满一页后不再增加；默认上行装得下一场 30 人的会', () => {
  assert.deepEqual([1, 2, 9].map((n) => meetingCost(n) / n), [1.5, 1.5, 1.5]);
  const each = [12, 16, 30].map((n) => +(meetingCost(n) / n).toFixed(2));
  assert.deepEqual(each, [1.87, 2.55, 2.55]);
  const fits = (sizes: number[], viewers = 0) => new Gate(80, () => ({ meetings: new Map(sizes.map((n, i) => [String(i), n])), viewers })).participantFits('0');
  assert.deepEqual([fits([29]), fits([31])], [true, false]);
  assert.deepEqual([fits([15, 15]), fits([16, 15])], [true, true], '分成几场时各算各的');
  assert.deepEqual([fits([29], 10), fits([29], 11)], [true, false], '观众也占同一条上行');
});

test('录制：启动画面合成，停止后生成录像，全员能看到录制状态', async () => {
  const { cookie, meeting, host } = await start();
  const a = await guest(meeting, '甲');
  await a.client.denied({ type: 'record', on: true });
  await a.client.denied({ type: 'live', on: true });
  await host.ok({ type: 'record', on: true });
  await sync(meeting.id);
  assert.equal(a.client.state.program.recording, 'on');
  assert.equal((await recordings(cookie))[0].status, 'recording');
  // 录了 7 秒；第一个切片在按下录制之前就开始了，最后一个切片超出停止时间约半秒
  backdate(7000);
  await writeSegments(Date.now() - 7500, 4);
  await host.ok({ type: 'record', on: false });
  await sync(meeting.id);
  assert.equal(media.egress.size, 0, '不再需要时停止合成');
  await sync(meeting.id);
  const [{ segments, seconds }] = encoder.concats;
  assert.deepEqual(segments, ['seg_00001.ts', 'seg_00002.ts', 'seg_00003.ts']);
  assert.ok(seconds >= 5.5 && seconds < 5.8, `时长 ${seconds}`);
  const [recording] = await recordings(cookie);
  assert.deepEqual([recording.status, recording.durationMs, recording.size], ['ready', Math.round(seconds * 1000), 4]);
  assert.equal(a.client.state.program.recording, 'off');
});

test('录制：合成中途断掉会自动重启，录像把两段接起来', async () => {
  const { meeting, host } = await start();
  await host.ok({ type: 'record', on: true });
  await sync(meeting.id);
  backdate(20_000);
  await writeSegments(Date.now() - 19_500, 2);
  media.egress.clear();
  db.prepare('UPDATE runs SET started_at = started_at - 60000').run();
  await sync(meeting.id);
  assert.equal(media.egress.size, 1, '应自动重启');
  await writeSegments(Date.now() - 4500, 2);
  await host.ok({ type: 'record', on: false });
  await sync(meeting.id);
  await sync(meeting.id);
  assert.deepEqual(encoder.concats.at(-1), { segments: ['seg_00000.ts', 'seg_00001.ts', 'seg_00000.ts', 'seg_00001.ts'], seconds: 8 });
});

test('录制：连续启动失败会停下并告诉主持人；结束会议自动停止', async () => {
  const { meeting, host, cookie } = await start();
  media.egressError = new Error('no capacity');
  await host.ok({ type: 'live', on: true });
  for (let i = 0; i < 4; i++) {
    // 跳过重试间隔
    program.poke(meeting.id);
    await program.settled(meeting.id);
    await new Promise((r) => setTimeout(r, [3100, 6100, 0, 0][i]));
  }
  await sync(meeting.id);
  assert.ok(host.messages.some((m) => m.type === 'notice' && m.text.includes('启动失败')));
  assert.equal(host.state.program.live, 'off');

  media.egressError = undefined;
  await host.ok({ type: 'record', on: true });
  await sync(meeting.id);
  assert.equal(media.egress.size, 1);
  await post(`/api/meetings/${meeting.id}/end`, {}, cookie);
  await sync(meeting.id);
  assert.equal(media.egress.size, 0);
  assert.notEqual((await recordings(cookie))[0].status, 'recording');
});

test('磁盘不足：不能开始录制，录制中快满时自动停止并提醒', async () => {
  const { meeting, host } = await start();
  disk.free = 10 * 1024 ** 3;
  await host.denied({ type: 'record', on: true });
  disk.free = 50 * 1024 ** 3;
  await host.ok({ type: 'record', on: true });
  disk.free = 1024 ** 3;
  await sync(meeting.id);
  assert.equal(host.state.program.recording, 'off');
  assert.ok(host.messages.some((m) => m.type === 'notice' && m.text.includes('磁盘')));
});

test('录像：只有本人能看，分享后凭链接能看，取消后作废', async () => {
  const { meeting, host, cookie } = await start();
  await host.ok({ type: 'record', on: true });
  await sync(meeting.id);
  backdate(5000);
  await writeSegments(Date.now() - 4500, 2);
  await host.ok({ type: 'record', on: false });
  await sync(meeting.id);
  await sync(meeting.id);
  const [{ id, expiresAt }] = await recordings(cookie);
  assert.ok(expiresAt);
  const other = await login('other');
  const get = (url: string, as = '') => app.inject({ url, headers: { cookie: as } });
  assert.deepEqual(await recordings(other), []);
  assert.deepEqual([(await get(`/api/recordings/${id}/file`)).statusCode, (await get(`/api/recordings/${id}/file`, other)).statusCode], [401, 404]);
  const file = await get(`/api/recordings/${id}/file?download=1`, cookie);
  assert.equal(file.headers['x-accel-redirect'], `/${id}.mp4`);
  assert.match(String(file.headers['content-disposition']), /^attachment/);

  const patch = async (payload: object, as = cookie) => app.inject({ method: 'PATCH', url: `/api/recordings/${id}`, payload, headers: { cookie: as } });
  assert.equal((await patch({ shared: true }, other)).statusCode, 404);
  const { shareKey } = (await patch({ shared: true, keep: true })).json() as Recording;
  assert.equal((await get(`/api/shared/${shareKey}/file`)).headers['x-accel-redirect'], `/${id}.mp4`);
  assert.deepEqual(Object.keys((await get(`/api/shared/${shareKey}`)).json()), ['title', 'startedAt', 'durationMs']);
  await patch({ shared: false });
  assert.equal((await get(`/api/shared/${shareKey}`)).statusCode, 404);

  // 永久保留的不会过期，取消后到期删除
  db.prepare('UPDATE recordings SET started_at = 1').run();
  await program.expire();
  assert.equal((await recordings(cookie)).length, 1);
  await patch({ keep: false });
  await program.expire();
  assert.deepEqual([(await recordings(cookie)).length, (await readdir(path.join(dataDir, 'recordings'))).length], [0, 0]);
});

test('观看：观看密码与入会密码互不通用，未开播时等待', async () => {
  const { meeting, host } = await start();
  const code = host.state.watchPasscode!;
  assert.notEqual(code, meeting.passcode);
  assert.equal((await watch(meeting.number, meeting.passcode, '甲')).statusCode, 403);
  assert.deepEqual((await watch(meeting.number, code, '甲')).json(), { status: 'offline', title: '周会' });
  assert.equal((await post(`/api/join/${meeting.number}`, { name: '甲', passcode: code })).statusCode, 403);
  const a = await guest(meeting, '参会者');
  assert.equal(a.client.state.watchPasscode, null);
});

test('观看：凭 Cookie 取播放列表，切片地址带钥匙；移出后立即取不到', async () => {
  const { meeting, host, viewer } = await live();
  const v = await viewer('观众甲');
  assert.match((await fetchLive(meeting.id, 'master.m3u8', v.cookie)).body, /540p\.m3u8[\s\S]*360p\.m3u8/);
  assert.match((await fetchLive(meeting.id, '540p.m3u8', v.cookie)).body, /^\/live\/[\w-]{43}\/540p_00000\.ts$/m);
  assert.equal((await fetchLive(meeting.id, 'master.m3u8')).statusCode, 403);
  for (const file of ['..%2f..%2fizoom.db', '540p_00000.ts', 'x.m3u8']) assert.equal((await fetchLive(meeting.id, file, v.cookie)).statusCode, 404);
  assert.equal(host.state.program.viewers, 1);
  await host.ok({ type: 'remove', identity: v.id });
  assert.equal((await fetchLive(meeting.id, 'master.m3u8', v.cookie)).statusCode, 403);
  assert.equal((await watch(meeting.number, host.state.watchPasscode!, '观众甲')).json().code, 'removed');
});

test('观众：看不到会议内部信息，也做不了参会者的事', async () => {
  const { meeting, host, viewer } = await live();
  const a = await guest(meeting, '甲');
  await host.ok({ type: 'poll-create', question: '内部投票', options: ['a', 'b'], multiple: false });
  const v = await viewer('观众');
  assert.deepEqual([v.client.state.people.map((p) => p.name), v.client.state.polls, v.client.state.audience, v.client.state.watchPasscode], [['观众'], [], [], null]);
  await a.client.ok({ type: 'chat', text: '只给参会者' });
  await a.client.ok({ type: 'chat', text: '给所有人', audience: true });
  await v.client.ok({ type: 'chat', text: '观众留言' });
  assert.deepEqual(v.client.texts, ['给所有人', '观众留言']);
  assert.deepEqual(a.client.texts, ['只给参会者', '给所有人', '观众留言']);
  // 重连补发的历史同样过滤
  assert.deepEqual((await Client.open(v.info.ticket)).texts, ['给所有人', '观众留言']);

  const again = await Client.open(v.info.ticket);
  for (const cmd of [
    { type: 'chat', text: 'x', to: a.id }, { type: 'react', emoji: '👍' }, { type: 'poll-vote', pollId: host.state.polls[0].id, choices: [0] },
    { type: 'promote', identity: v.id }, { type: 'demote', identity: a.id }, { type: 'answer', questionId: 1, text: 'x' }, { type: 'live', on: false },
  ]) await again.denied(cmd);
  await a.client.denied({ type: 'chat', text: 'x', to: v.id });
  await host.denied({ type: 'set-cohost', identity: v.id, cohost: true });
  await host.ok({ type: 'settings', change: { allowAudienceChat: false } });
  await again.denied({ type: 'chat', text: 'x' });
});

test('提问：观众只看到自己的和已回答的', async () => {
  const { host, viewer } = await live();
  const [a, b] = [await viewer('甲'), await viewer('乙')];
  await a.client.ok({ type: 'ask', text: '什么时候考试？' });
  assert.equal(b.client.state.questions.length, 0);
  assert.equal(a.client.state.questions[0].answer, null);
  await host.ok({ type: 'answer', questionId: host.state.questions[0].id, text: '下周三' });
  assert.equal(b.client.state.questions[0].answer, '下周三');
});

test('上台：没有入会密码也能凭邀请进会，回观众席后令牌失效且不算被移出', async () => {
  const { meeting, host, viewer } = await live();
  const v = await viewer('观众');
  const join = () => post(`/api/join/${meeting.number}`, { name: '观众', ticket: v.info.ticket }, `izoom_client=${encodeURIComponent('观众')}`);
  assert.equal((await join()).statusCode, 403);
  await v.client.ok({ type: 'hand', up: true });
  assert.ok(host.state.audience[0].handAt);
  // 锁定和等候室不影响主持人请上来的人
  await host.ok({ type: 'settings', change: { locked: true, waitingRoom: true } });
  await host.ok({ type: 'promote', identity: v.id });
  assert.equal(v.client.state.self.role, 'participant');
  assert.equal((await fetchLive(meeting.id, '360p.m3u8', v.cookie)).statusCode, 200, '还没上台时继续能看');
  const joined = (await join()).json();
  assert.deepEqual([joined.status, joined.role, joined.identity], ['ok', 'participant', v.id]);

  await host.ok({ type: 'demote', identity: v.id });
  assert.equal(v.client.state.self.role, 'viewer');
  assert.equal(v.client.closed, undefined);
  assert.deepEqual(media.calls.at(-1), ['remove', v.id]);
  assert.equal((await join()).statusCode, 403);
  media.calls.length = 0;
  await webhook({ event: 'participant_joined', room: { name: meeting.id }, participant: { identity: v.id } });
  assert.deepEqual(media.calls, [['remove', v.id]]);
  await host.denied({ type: 'demote', identity: host.state.self.identity });
});

test('停播后观众留在页面，重新开播换新编号；转码退出会自动重启', async () => {
  const { meeting, host, viewer } = await live();
  const v = await viewer('观众');
  const first = v.client.state.program.liveId;
  assert.ok(first);
  encoder.live[0].exited = true;
  await sync(meeting.id);
  assert.equal(encoder.live.length, 2);
  await until(() => v.client.state.program.liveId !== first);
  await host.ok({ type: 'live', on: false });
  await sync(meeting.id);
  assert.deepEqual([v.client.state.program.live, v.client.closed], ['off', undefined]);
  assert.equal((await fetchLive(meeting.id, 'master.m3u8', v.cookie)).statusCode, 404);
  assert.equal((await readdir(path.join(dataDir, 'live'))).length, 0);
});

test('参会者超出带宽预算时不能再进，已在会中的人和主持人不受影响', async () => {
  const cookie = await login();
  const meeting = await newMeeting(cookie, { title: 'A' });
  const host = await joinOk(meeting, { name: '王老师' }, cookie);
  await Client.open(host.ticket);
  const a = await guest(meeting, '甲');
  // 另一场坐满 30 人，约占 76.5 Mbps；这一场只剩两个人的余量
  const other = await login('other');
  const big = await newMeeting(other, { title: 'B' });
  await Client.open((await joinOk(big, { name: '其他人' }, other)).ticket);
  await Promise.all(Array.from({ length: 29 }, (_, i) => guest(big, `p${i}`)));
  const refused = await joinAs(meeting, '乙');
  assert.deepEqual([refused.statusCode, refused.json().message], [503, '服务器带宽已满，暂时不能加入，请稍后再试']);
  assert.equal((await post(`/api/join/${meeting.number}`, { name: '甲', passcode: meeting.passcode, ticket: a.info.ticket }, 'izoom_client=x')).statusCode, 200);
  await joinOk(meeting, { name: '王老师' }, cookie);
});
