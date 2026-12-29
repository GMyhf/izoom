import { expect, test, type Page } from '@playwright/test';
import { goLive } from './program-helpers.ts';
import { expectPlaying, hostMeeting, newPage } from './helpers.ts';
import { remote, remoteAsync } from './remote.ts';

// 占用较多资源，两项都要显式开启，单独运行：
// IZOOM_LOAD=250 npm run e2e -- load      直播观众
// IZOOM_PEOPLE=29 npm run e2e -- load     互动参会者（不含主持人）
const { IZOOM_LOAD, IZOOM_PEOPLE } = process.env;

const SERVICES: [string, RegExp][] = [
  ['音视频', /livekit-server/], ['后端', /src\/main\.ts/], ['网站', /caddy run/], ['直播转码', /-var_stream_map/],
];
type Usage = Map<string, { seconds: number; mb: number }>;
/** 测试环境各服务累计用掉的 CPU 秒数和当前内存 */
async function usage(): Promise<Usage> {
  const lines = (await remoteAsync('ps -Ao time=,rss=,command= | grep "/izoom-test/" | grep -v grep')).split('\n');
  return new Map(SERVICES.flatMap(([name, pattern]) => {
    const [time, rss] = lines.find((line) => pattern.test(line))?.trim().split(/\s+/) ?? [];
    return time ? [[name, { seconds: time.split(':').reduce((sum, part) => sum * 60 + Number(part), 0), mb: Math.round(Number(rss) / 1024) }]] : [];
  }));
}
/** 两次之间平均用了几个核 */
const cores = (before: Usage, after: Usage, ms: number) =>
  Object.fromEntries([...after].map(([name, now]) => [name, `${((now.seconds - (before.get(name)?.seconds ?? 0)) / (ms / 1000)).toFixed(2)} 核 ${now.mb} MB`]));

test('大量观众：都能稳定拉到切片，超出带宽的在排队', async ({ browser }) => {
  test.skip(!IZOOM_LOAD, '需要显式开启');
  test.setTimeout(150_000);
  const { host } = await hostMeeting(browser);
  const link = await goLive(host);
  const load = remoteAsync(`node --no-warnings tests/load/viewers.mjs '${link}' ${IZOOM_LOAD} 50`);
  // 等人都进来再开始计量
  await host.waitForTimeout(18_000);
  const [before, began] = [await usage(), Date.now()];
  await host.waitForTimeout(20_000);
  const used = cores(before, await usage(), Date.now() - began);
  const egress = remote(`if [ "$(uname)" = Darwin ]; then DOCKER_HOST=unix://$HOME/.docker/run/docker.sock docker stats --no-stream --format '{{.CPUPerc}} {{.MemUsage}}' izoom-test-egress-1; else podman stats --no-stream --format '{{.CPUPerc}} {{.MemUsage}}' izoom-test-egress; fi`).trim();
  const result = JSON.parse(await load);
  console.log(JSON.stringify({ 观众: Number(IZOOM_LOAD), ...result, 占用: used, 画面合成: egress }));
  expect(result.errors).toEqual({});
  expect(result.stalled).toBe(0);
  expect(result.connected).toBe(result.entered);
});

/** 主持人这个真实的浏览器收到了多少 */
const received = (page: Page) => page.evaluate(async () => {
  let bytes = 0;
  const streams: Record<string, { frames: number; bytes: number; height: number }> = {};
  for (const peer of (window as unknown as { peers: RTCPeerConnection[] }).peers) {
    if (peer.connectionState !== 'connected') continue;
    (await peer.getStats()).forEach((s) => {
      if (s.type !== 'inbound-rtp') return;
      bytes += s.bytesReceived;
      if (s.kind === 'video') streams[s.trackIdentifier] = { frames: s.framesDecoded ?? 0, bytes: s.bytesReceived, height: s.frameHeight ?? 0 };
    });
  }
  return { bytes, streams };
});

test('多人互动：满员时画面流畅，聊天及时', async ({ browser }) => {
  test.skip(!IZOOM_PEOPLE, '需要显式开启');
  test.setTimeout(150_000);
  const page = await newPage(browser);
  await page.addInitScript(() => {
    const peers: RTCPeerConnection[] = [];
    Object.assign(window, { peers });
    const Native = RTCPeerConnection;
    window.RTCPeerConnection = class extends Native {
      constructor(config?: RTCConfiguration) { super(config); peers.push(this); }
    };
  });
  const { host, link } = await hostMeeting(browser, page);
  const load = remoteAsync(`workers/captions/.venv/bin/python tests/load/participants.py '${link}' ${IZOOM_PEOPLE} 30 2>data/log/load-people.log`);
  const total = Number(IZOOM_PEOPLE) + 1;
  await expect(host.getByRole('button', { name: `参会者 ${total}` })).toBeVisible({ timeout: 40_000 });
  // 和模拟参会者一样，等入会高峰过去再计量
  await host.waitForTimeout(18_000);
  const [before, first, began] = [await usage(), await received(host), Date.now()];
  await host.waitForTimeout(20_000);
  const [after, last, ms] = [await usage(), await received(host), Date.now() - began];
  await expectPlaying(host, '[data-testid=tile][data-name="压测0"]');
  await host.screenshot({ path: 'test-results/load-people.png' });
  const result = JSON.parse(await load);
  // 不在当前页的画面还挂着，但不应再有数据
  const live = Object.entries(last.streams).filter(([id, s]) => s.bytes > (first.streams[id]?.bytes ?? 0));
  const fps = live.map(([id, s]) => (s.frames - (first.streams[id]?.frames ?? 0)) / (ms / 1000)).sort((a, b) => a - b);
  console.log(JSON.stringify({
    总人数: total, ...result, 占用: cores(before, after, ms),
    主持人浏览器: { 下行Mbps: +((last.bytes - first.bytes) * 8 / 1e3 / ms).toFixed(2), 画面路数: fps.length, 最低帧率: +fps[0]!.toFixed(1), 中位帧率: +fps[Math.floor(fps.length / 2)]!.toFixed(1) },
  }));
  expect(fps.length, '只收当前这一页的画面').toBe(Math.min(15, total - 1));
  expect(result.errors).toEqual({});
  expect(result.joined).toBe(Number(IZOOM_PEOPLE));
  expect(result.sentFpsMin, '压测端自己没发够，换空闲的时候再测').toBeGreaterThan(14);
  expect(result.missingStreams).toBe(0);
  expect(result.slowStreams).toBe(0);
  expect(result.chatP95Ms).toBeLessThan(500);
});
