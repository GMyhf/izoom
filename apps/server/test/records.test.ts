import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { TokenVerifier } from 'livekit-server-sdk';
import type { MeetingRecord, RecordInfo } from '@izoom/shared';
import { createOllama } from '../src/llm.ts';
import { chunks, draftMinutes, similar, toMarkdown, type LineRow } from '../src/minutes.ts';
import { Client, guest, settle, start } from './client.ts';
import { app, db, INTERNAL_KEY, KEY, llm, login, media, minutes, post, SECRET, sweep } from './helpers.ts';

const internal = (path: string, payload: object, key = INTERNAL_KEY) =>
  app.inject({ method: 'POST', url: `/api/internal/captions/${path}`, payload, headers: { authorization: `Bearer ${key}` } });
const poll = async (active: string[] = []) => (await internal('poll', { active })).json().meetings as { meetingId: string; token?: string; lang: string; glossary: string }[];
let counter = 0;
const say = (meetingId: string, identity: string, text: string, extra: object = {}) => internal('segment', {
  meetingId, segment: { id: `u${++counter}`, identity, text, final: true, startedAt: 1_800_000_000_000 + counter * 1000, endedAt: 1_800_000_001_000 + counter * 1000, ...extra },
});
const captionsOn = { type: 'captions', on: true, lang: 'zh', glossary: ' 二叉搜索树、 OpenJudge ' } as const;
const captions = (client: Client) => client.messages.flatMap((m) => (m.type === 'caption' ? [m] : []));
const get = async (url: string, cookie: string) => app.inject({ url, headers: { cookie } });
const line = (name: string, text: string): LineRow => ({ id: 1, identity: name, name, text, started_at: 0 });

/** 纪要的三类提问各给一份回答 */
const answer = (over: { topics?: object[]; decisions?: string[]; todos?: object[] } = {}) => (system: string) => {
  if (system.includes('讨论要点')) return { topics: over.topics ?? [{ title: '考试', points: ['一月八号考试。'] }] };
  if (system.includes('校对')) return { todos: over.todos ?? [] };
  if (system.includes('决议和待办')) return { decisions: over.decisions ?? ['一月八号考试'], todos: over.todos ?? [] };
  return { summary: '定了考试时间。' };
};

test('字幕：字幕进程没运行时不能开启；开启后令牌只能听且隐身', async () => {
  const { meeting, host } = await start();
  const a = await guest(meeting, '甲');
  assert.equal(host.state.captions.available, true);
  await host.denied(captionsOn);
  assert.deepEqual(await poll(), []);
  await a.client.denied(captionsOn);
  await host.denied({ ...captionsOn, lang: 'xx' });
  await host.denied({ ...captionsOn, glossary: '词'.repeat(201) });
  await host.ok(captionsOn);
  assert.equal(a.client.state.captions.status, 'starting');
  const [info] = await poll();
  assert.deepEqual([info.lang, info.glossary], ['zh', '二叉搜索树、 OpenJudge']);
  const { video } = await new TokenVerifier(KEY, SECRET).verify(info.token!);
  assert.deepEqual([video?.room, video?.hidden, video?.agent, video?.canPublish, video?.roomAdmin], [meeting.id, true, true, false, undefined]);
  assert.equal((await poll([meeting.id]))[0].token, undefined);
  await settle();
  assert.equal(a.client.state.captions.status, 'on');
  assert.deepEqual([host.state.captions.glossary, a.client.state.captions.glossary], ['二叉搜索树、 OpenJudge', '']);
});

test('内部接口要密钥', async () => {
  for (const key of ['', 'wrong']) {
    assert.equal((await internal('poll', { active: [] }, key)).statusCode, 403);
    assert.equal((await internal('segment', {}, key)).statusCode, 403);
  }
});

test('字幕：只发给主会场的参会者，定稿存一次，中间结果不存', async () => {
  const { meeting, host } = await start();
  const [a, b] = [await guest(meeting, '甲'), await guest(meeting, '乙')];
  await poll();
  await host.ok(captionsOn);
  await host.ok({ type: 'breakout-open', names: ['一'], assign: { [b.id]: 1 }, minutes: null });
  await say(meeting.id, a.id, '大家', { id: 'x', final: false });
  await say(meeting.id, a.id, '大家好。', { id: 'x' });
  await say(meeting.id, a.id, '大家好。', { id: 'x' });
  await say(meeting.id, a.id, '', { id: 'y' });
  assert.equal((await say(meeting.id, 'p_nobody', '混入')).json().ok, false);
  await settle();
  assert.deepEqual(captions(host).map((c) => [c.name, c.text, c.final]), [['甲', '大家', false], ['甲', '大家好。', true], ['甲', '大家好。', true], ['甲', '', true]]);
  assert.equal(captions(b.client).length, 0);
  assert.deepEqual(db.prepare('SELECT text FROM transcript').all().map((r) => ({ ...r })), [{ text: '大家好。' }]);
});

test('关掉字幕后：不再广播，刚说完的话仍收下，过后的不收', async () => {
  const { meeting, host } = await start();
  const me = host.state.self.identity;
  await poll();
  await host.ok(captionsOn);
  await host.ok({ ...captionsOn, on: false });
  assert.equal((await say(meeting.id, me, '最后一句')).json().ok, true);
  await settle();
  assert.equal(captions(host).length, 0);
  const now = Date.now;
  Date.now = () => now() + 60_000;
  try {
    assert.equal((await say(meeting.id, me, '私下聊的')).json().ok, false);
  } finally { Date.now = now; }
  assert.equal(minutes.lines(meeting.id).length, 1);
});

test('纪要：散会后自动生成；别的会议在用字幕时先等着，手动要求的不等', async () => {
  const { meeting, host, cookie } = await start();
  const other = await start();
  const me = host.state.self.identity;
  await poll();
  await host.ok(captionsOn);
  await other.host.ok(captionsOn);
  await say(meeting.id, me, '期末考试定在一月八号。');
  llm.answers = answer();
  await post(`/api/meetings/${meeting.id}/end`, {}, cookie);
  const status = async () => ((await get(`/api/records/${meeting.id}`, cookie)).json() as MeetingRecord).minutes.status;
  assert.equal(await status(), 'queued');
  await minutes.tick();
  assert.equal(await status(), 'queued', '先等最后几句送到');
  await minutes.tick(Date.now() + 60_000);
  assert.equal(await status(), 'queued', '另一场会议还在用字幕');
  await other.host.ok({ ...captionsOn, on: false });
  await minutes.tick(Date.now() + 60_000);
  assert.equal(await status(), 'ready');
  const record = (await get(`/api/records/${meeting.id}`, cookie)).json() as MeetingRecord;
  assert.match(record.minutes.markdown, /# 周会[\s\S]*## 摘要\n\n定了考试时间。[\s\S]*- 一月八号考试/);
  assert.match(llm.asked[0].user, /专有名词：二叉搜索树/);

  await other.host.ok(captionsOn);
  assert.equal((await post(`/api/records/${meeting.id}/minutes`, {}, cookie)).statusCode, 200);
  for (let i = 0; i < 50 && (await status()) !== 'ready'; i++) await settle();
  assert.equal(await status(), 'ready');
});

test('纪要：改过的不被自动覆盖；出错会说明原因并可重试', async () => {
  const { meeting, host, cookie } = await start();
  const me = host.state.self.identity;
  await poll();
  await host.ok(captionsOn);
  await say(meeting.id, me, '你好。');
  await host.ok({ ...captionsOn, on: false });
  const record = async () => ((await get(`/api/records/${meeting.id}`, cookie)).json() as MeetingRecord).minutes;
  llm.answers = () => { throw new Error('连不上本机的 Ollama'); };
  minutes.meetingOver(meeting.id);
  await minutes.tick(Date.now() + 60_000);
  assert.deepEqual([(await record()).status, (await record()).error], ['failed', '连不上本机的 Ollama']);
  const put = (markdown: string) => app.inject({ method: 'PUT', url: `/api/records/${meeting.id}/minutes`, payload: { markdown }, headers: { cookie } });
  assert.equal((await put('# 我改的')).statusCode, 200);
  minutes.meetingOver(meeting.id);
  assert.deepEqual([(await record()).status, (await record()).markdown, (await record()).edited], ['ready', '# 我改的', true]);
});

test('人都走了也会生成纪要；散会后才到的唯一一句也算', async () => {
  const { meeting, host } = await start();
  const me = host.state.self.identity;
  await poll();
  await host.ok(captionsOn);
  media.rooms.clear();
  await sweep(0);
  await sweep(200_000);
  assert.equal(minutes.get(meeting.id), undefined);
  await say(meeting.id, me, '再见。');
  assert.equal(minutes.get(meeting.id)?.status, 'queued');
});

test('会议记录：只有主持人能看能改', async () => {
  const { meeting, host, cookie } = await start();
  await poll();
  await host.ok(captionsOn);
  await say(meeting.id, host.state.self.identity, '第一句');
  await say(meeting.id, host.state.self.identity, '第二句');
  const other = await login('other');
  assert.equal((await get('/api/records', '')).statusCode, 401);
  assert.deepEqual((await get('/api/records', other)).json(), []);
  assert.equal((await get(`/api/records/${meeting.id}`, other)).statusCode, 404);
  const [info] = (await get('/api/records', cookie)).json() as RecordInfo[];
  assert.deepEqual([info.lines, info.minutes, info.title], [2, 'none', '周会']);
  const { lines } = (await get(`/api/records/${meeting.id}`, cookie)).json() as MeetingRecord;
  const change = (method: 'PATCH' | 'DELETE', id: number, as: string, payload?: object) =>
    app.inject({ method, url: `/api/records/${meeting.id}/lines/${id}`, headers: { cookie: as }, ...(payload ? { payload } : {}) });
  assert.equal((await change('PATCH', lines[0].id, other, { text: 'x' })).statusCode, 404);
  assert.equal((await change('PATCH', lines[0].id, cookie, { text: ' ' })).statusCode, 400);
  assert.equal((await change('PATCH', lines[0].id, cookie, { text: '改好了' })).statusCode, 200);
  assert.equal((await change('DELETE', lines[1].id, cookie)).statusCode, 200);
  assert.deepEqual(minutes.lines(meeting.id).map((l) => l.text), ['改好了']);
  const remove = () => app.inject({ method: 'DELETE', url: `/api/records/${meeting.id}`, headers: { cookie } });
  assert.equal((await remove()).statusCode, 409);
  await host.ok({ ...captionsOn, on: false });
  assert.equal((await remove()).statusCode, 200);
  assert.deepEqual((await get('/api/records', cookie)).json(), []);
});

test('纪要内容：长文字稿分段处理并去重，编造的负责人和期限会去掉', async () => {
  const lines = Array.from({ length: 40 }, (_, i) => line(i % 2 ? '小明' : '王老师', `第${i}句null，${'内容'.repeat(100)}这周五交。`));
  assert.ok(chunks(lines).length >= 2);
  assert.ok(chunks(lines).every((c) => c.length < 6000));
  assert.equal(chunks([line('甲', '一。'), line('甲', '二。'), line('乙', '三。')])[0], '甲：一。二。\n乙：三。\n');
  assert.deepEqual([similar('发送监考名单', '发送监考名单。'), similar('约文印室', '改完作业')], [true, false]);

  llm.answers = answer({
    topics: [{ title: '1. 考试安排', points: ['一月八号考试。'] }],
    decisions: ['一月八号考试'],
    todos: [{ task: '交作业', owner: '小明', due: '这周五' }, { task: '订会议室', owner: '张三', due: '明年' }, { task: '发通知', owner: 'null', due: 'null' }],
  });
  const draft = await draftMinutes(llm, lines, { title: '周会', glossary: '' });
  assert.deepEqual(draft.topics, [{ title: '考试安排', points: ['一月八号考试。'] }]);
  assert.equal(draft.decisions.length, 1);
  assert.deepEqual(draft.todos, [{ task: '交作业', owner: '小明', due: '这周五' }, { task: '订会议室', owner: null, due: null }, { task: '发通知', owner: null, due: null }]);
  const markdown = toMarkdown(draft, { title: '周会\n# 注入', startedAt: 0, speakers: ['王老师', '小明'] });
  assert.match(markdown, /^# 周会 # 注入\n/);
  assert.match(markdown, /- \[ \] 交作业（负责人：小明，期限：这周五）\n- \[ \] 订会议室\n/);
});

test('Ollama 接口：拼接流式回答；停不下来时换参数重问；没有模型时明确说明', async () => {
  type Reply = { status: number; lines: object[] };
  const good: Reply = { status: 200, lines: [{ message: { content: '{"a":' } }, { message: { content: '"中文"}' } }, { done: true, done_reason: 'stop' }] };
  const endless: Reply = { status: 200, lines: [{ message: { content: '{"a":' } }, { done: true, done_reason: 'length' }] };
  let replies: Reply[] = [];
  const asked: { num_predict: number; temperature: number }[] = [];
  const server = createServer(async (request, response) => {
    let sent = '';
    for await (const chunk of request) sent += chunk;
    asked.push(JSON.parse(sent).options);
    const reply = replies.shift()!;
    response.writeHead(reply.status);
    // 故意从一行中间断开，检验拼接
    const body = reply.lines.map((l) => `${JSON.stringify(l)}\n`).join('');
    response.write(body.slice(0, 25));
    setTimeout(() => response.end(body.slice(25)), 20);
  }).listen(0);
  const model = createOllama(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'm');
  replies = [good];
  assert.deepEqual(await model.ask('', '', {}), { a: '中文' });
  replies = [endless, endless, good];
  assert.deepEqual(await model.ask('', '', {}), { a: '中文' });
  const [, first, second, third] = asked;
  assert.ok(first.num_predict > 0 && first.temperature < second.temperature && second.temperature < third.temperature);
  // 一直这样就放弃，不会无限重问
  replies = [endless, endless, endless];
  await assert.rejects(model.ask('', '', {}), /不完整/);
  assert.equal(asked.length, 7);
  replies = [{ status: 404, lines: [] }];
  await assert.rejects(model.ask('', '', {}), /没有模型 m/);
  server.close();
  await assert.rejects(createOllama('http://127.0.0.1:1', 'm').ask('', '', {}), /连不上/);
});
