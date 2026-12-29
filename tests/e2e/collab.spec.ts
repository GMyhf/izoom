import { execFileSync } from 'node:child_process';
import { expect, test, type Page } from '@playwright/test';
import { expectPlaying, guestJoin, hostMeeting, tile } from './helpers.ts';
import { goLive, menu, watch } from './program-helpers.ts';

const collab = async (host: Page, action: string) => {
  await host.locator('.controls').getByRole('button', { name: '协作' }).click();
  await host.locator('.menu').getByRole('button', { name: action }).click();
};
/** 白板上未删除的元素，按类型计数 */
const drawn = (page: Page) => page.evaluate(() => {
  if (!document.querySelector('.excalidraw')) return [];
  const key = Object.keys(document.querySelector('.excalidraw')!).find((k) => k.startsWith('__reactFiber'))!;
  let fiber = (document.querySelector('.excalidraw') as unknown as Record<string, any>)[key];
  while (fiber && !fiber.stateNode?.scene) fiber = fiber.return;
  return (fiber.stateNode.scene.getNonDeletedElements() as { type: string }[]).map((e) => e.type).sort();
});
async function draw(page: Page, tool: string, from: [number, number], to: [number, number]) {
  const canvas = page.locator('.excalidraw canvas.interactive');
  const box = (await canvas.boundingBox())!;
  await page.getByTestId(`toolbar-${tool}`).locator('..').click();
  await page.mouse.move(box.x + box.width * from[0], box.y + box.height * from[1]);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * to[0], box.y + box.height * to[1], { steps: 8 });
  await page.mouse.up();
}
/** 批注层上有颜色的像素数，以及它们的中心（占画面的比例） */
const inkStats = (page: Page) => page.locator('[data-testid=screen-tile] canvas.ink').first().evaluate((canvas: HTMLCanvasElement) => {
  const video = canvas.parentElement!.querySelector('video')!;
  const { width, height } = canvas;
  if (!width || !height) return { count: 0, x: 0, y: 0 };
  const data = canvas.getContext('2d')!.getImageData(0, 0, width, height).data;
  const ratio = video.videoWidth / video.videoHeight;
  const w = Math.min(width, height * ratio);
  const h = w / ratio;
  let [count, x, y] = [0, 0, 0];
  for (let i = 3; i < data.length; i += 4) if (data[i] > 100) { count++; x += ((i - 3) / 4) % width; y += Math.floor((i - 3) / 4 / width); }
  return { count, x: count && (x / count - (width - w) / 2) / w, y: count && (y / count - (height - h) / 2) / h };
});

test('白板：双方画的能互相看到，关闭书写后只能看，散会后可查看', async ({ browser }) => {
  test.setTimeout(120_000);
  const { host, link } = await hostMeeting(browser);
  const guest = await guestJoin(browser, link, '小明');
  const external: string[] = [];
  guest.on('request', (r) => { if (/^https?:/.test(r.url()) && !r.url().startsWith(new URL(guest.url()).origin)) external.push(r.url()); });
  await collab(host, '打开白板');
  for (const page of [host, guest]) await expect(page.locator('.excalidraw canvas.interactive')).toBeVisible({ timeout: 30_000 });
  await draw(host, 'rectangle', [0.3, 0.3], [0.5, 0.5]);
  await expect.poll(() => drawn(guest)).toEqual(['rectangle']);
  await draw(guest, 'freedraw', [0.55, 0.4], [0.7, 0.6]);
  await expect.poll(() => drawn(host)).toEqual(['freedraw', 'rectangle']);
  // 中文文字用自己站点上的字体
  await guest.getByTestId('toolbar-text').locator('..').click();
  const box = (await guest.locator('.excalidraw canvas.interactive').boundingBox())!;
  await guest.mouse.click(box.x + box.width * 0.4, box.y + box.height * 0.7);
  await guest.keyboard.type('课堂笔记');
  await guest.keyboard.press('Escape');
  await expect.poll(() => drawn(host)).toEqual(['freedraw', 'rectangle', 'text']);
  expect(external).toEqual([]);
  await host.screenshot({ path: 'test-results/board.png' });

  // 迟到的人看到完整内容；撤销会同步
  const late = await guestJoin(browser, link, '小红');
  await expect.poll(() => drawn(late), { timeout: 30_000 }).toEqual(['freedraw', 'rectangle', 'text']);
  await guest.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => drawn(host)).toEqual(['freedraw', 'rectangle']);

  await host.locator('.controls').getByRole('button', { name: /^参会者/ }).click();
  await host.getByLabel('允许参会者书写').uncheck();
  await expect(guest.getByTestId('toolbar-rectangle')).toHaveCount(0);

  await host.getByRole('button', { name: '结束', exact: true }).click();
  await host.getByRole('button', { name: '结束全部会议' }).click();
  await host.getByRole('button', { name: '回到首页' }).click();
  await host.locator('section', { hasText: '我的白板' }).getByRole('button', { name: '查看' }).first().click();
  await expect.poll(() => drawn(host), { timeout: 30_000 }).toEqual(['freedraw', 'rectangle']);
});

test('屏幕批注：位置在不同大小的窗口里对得上，共享者能看到，可清除', async ({ browser }) => {
  test.setTimeout(120_000);
  const { host, link } = await hostMeeting(browser);
  const [a, b] = await Promise.all([guestJoin(browser, link, '小明'), guestJoin(browser, link, '小红', { viewport: { width: 900, height: 900 } })]);
  await host.getByRole('button', { name: '共享屏幕' }).click();
  await expectPlaying(a, '[data-testid=screen-tile]');
  await expectPlaying(b, '[data-testid=screen-tile]');
  await a.getByRole('button', { name: '批注', exact: true }).click();
  const video = a.locator('[data-testid=screen-tile] video').first();
  const box = (await video.boundingBox())!;
  const at = (x: number, y: number): [number, number] => [box.x + box.width * x, box.y + box.height * y];
  await a.mouse.move(...at(0.2, 0.3));
  await a.mouse.down();
  await a.mouse.move(...at(0.4, 0.3), { steps: 10 });
  await a.mouse.up();
  const mine = await inkStats(a);
  expect(mine.count).toBeGreaterThan(50);
  await expect.poll(async () => (await inkStats(b)).count).toBeGreaterThan(30);
  await expect.poll(async () => Math.abs((await inkStats(b)).x - mine.x)).toBeLessThan(0.01);
  expect(Math.abs((await inkStats(b)).y - mine.y)).toBeLessThan(0.01);
  await a.screenshot({ path: 'test-results/ink.png' });

  await host.getByRole('button', { name: '查看画面和批注' }).click();
  await expect.poll(async () => (await inkStats(host)).count, { timeout: 20_000 }).toBeGreaterThan(30);
  await host.getByRole('button', { name: '批注', exact: true }).click();
  await host.getByRole('button', { name: '全部清除' }).click();
  for (const page of [a, b, host]) await expect.poll(async () => (await inkStats(page)).count).toBe(0);
});

test('分组讨论：各组只见到自己人，广播、巡视、倒计时收回', async ({ browser }) => {
  test.setTimeout(150_000);
  const { host, link } = await hostMeeting(browser);
  const [a, b, c] = await Promise.all(['小明', '小红', '小刚'].map((name) => guestJoin(browser, link, name)));
  await expect(host.getByTestId('tile')).toHaveCount(4);
  await collab(host, '分组讨论');
  await host.getByLabel('小明的分组').selectOption('1');
  await host.getByLabel('小红的分组').selectOption('1');
  await host.getByLabel('小刚的分组').selectOption('2');
  await host.getByRole('button', { name: '开始分组' }).click();
  await expectPlaying(a, tile('小红'));
  await expectPlaying(b, tile('小明'));
  await expect(a.getByTestId('tile')).toHaveCount(2);
  await expect(c.getByTestId('tile')).toHaveCount(1);
  await expect(c.getByText('第 2 组')).toBeVisible();
  await expect(host.getByTestId('tile')).toHaveCount(1);

  await a.locator('.controls').getByRole('button', { name: /^聊天/ }).click();
  await a.getByLabel('消息', { exact: true }).fill('只在组内');
  await a.getByLabel('消息', { exact: true }).press('Enter');
  await expect(b.getByLabel('1 条未读')).toBeVisible();
  await expect(c.locator('.count')).toHaveCount(0);
  await host.getByLabel('广播').fill('还有一分钟');
  await host.getByRole('button', { name: '广播', exact: true }).click();
  for (const page of [a, b, c]) await expect(page.getByText('王老师：还有一分钟')).toBeVisible();

  await host.getByRole('region', { name: '第 2 组' }).getByRole('button', { name: '进入' }).click();
  await expectPlaying(c, tile('王老师'));
  await expectPlaying(host, tile('小刚'));
  await host.screenshot({ path: 'test-results/breakout.png' });
  // 组内刷新页面，回到原来的组
  await a.reload();
  await a.getByRole('button', { name: '加入会议' }).click();
  await expectPlaying(a, tile('小红'));

  await collab(host, '分组讨论');
  await host.getByRole('button', { name: '30 秒后收回' }).click();
  await expect(a.getByText(/剩余 0:\d\d/)).toBeVisible();
  for (const page of [host, a, b, c]) await expect(page.getByTestId('tile')).toHaveCount(4, { timeout: 60_000 });
  await expectPlaying(a, tile('小刚'));
});

test('录制和直播画面里有白板；主会场空了录制暂停，回来后接着录', async ({ browser }) => {
  test.setTimeout(240_000);
  const { host, link } = await hostMeeting(browser);
  const guest = await guestJoin(browser, link, '小明');
  const watchLink = await goLive(host);
  await menu(host, '开始录制');
  await collab(host, '打开白板');
  await expect(host.locator('.excalidraw canvas.interactive')).toBeVisible({ timeout: 30_000 });
  await draw(host, 'ellipse', [0.3, 0.3], [0.6, 0.6]);
  await host.waitForTimeout(6000);
  const viewer = await watch(browser, watchLink, '观众');
  await expectPlaying(viewer, '.live-player');
  // 白板区域里既要有大片白底，也要有椭圆的黑色线条
  await expect.poll(() => viewer.locator('.live-player video').evaluate((v: HTMLVideoElement) => {
    const canvas = Object.assign(document.createElement('canvas'), { width: v.videoWidth, height: v.videoHeight });
    const context = canvas.getContext('2d')!;
    context.drawImage(v, 0, 0);
    const [w, h] = [Math.round(v.videoWidth * 0.7), Math.round(v.videoHeight * 0.8)];
    const { data } = context.getImageData(Math.round(v.videoWidth * 0.05), Math.round(v.videoHeight * 0.1), w, h);
    let [white, dark] = [0, 0];
    for (let i = 0; i < data.length; i += 4) {
      if (Math.min(data[i], data[i + 1], data[i + 2]) > 220) white++;
      else if (Math.max(data[i], data[i + 1], data[i + 2]) < 110) dark++;
    }
    return white > w * h * 0.8 && dark > 200;
  }), { timeout: 40_000 }).toBe(true);
  await viewer.screenshot({ path: 'test-results/live-board.png' });

  // 所有人都进小组，超过主会场的保留时间
  await collab(host, '分组讨论');
  await host.getByLabel('小明的分组').selectOption('1');
  await host.getByRole('button', { name: '开始分组' }).click();
  await host.getByRole('region', { name: '第 1 组' }).getByRole('button', { name: '进入' }).click();
  await expectPlaying(guest, tile('王老师'));
  await expect(host.getByText('录制等待主会场有人')).toBeVisible({ timeout: 100_000 });
  await collab(host, '分组讨论');
  await host.getByRole('button', { name: '立即收回' }).click();
  await expect(host.getByText('● 录制中')).toBeVisible({ timeout: 60_000 });
  await host.waitForTimeout(8000);
  await menu(host, '停止录制');
  const latest = () => host.evaluate(async () => (await (await fetch('/api/recordings')).json())[0]);
  await expect.poll(async () => (await latest()).status, { timeout: 60_000 }).toBe('ready');
  const id = (await latest()).id as string;
  const base = new URL(host.url()).origin;
  const cookies = (await host.context().cookies()).map((c) => `${c.name}=${c.value}`).join('; ');
  execFileSync('curl', ['-sk', '-H', `cookie: ${cookies}`, '-o', 'test-results/board.mp4', `${base}/api/recordings/${id}/file`]);
  const duration = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', 'test-results/board.mp4'], { encoding: 'utf8' }));
  expect(duration).toBeGreaterThan(15);
});
