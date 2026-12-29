import { expect, test, type Page } from '@playwright/test';
import { enter, expectPlaying, hostMeeting, newPage, tile } from './helpers.ts';

/** 入会前准备：记录连接以便读统计，并写入省电设置 */
async function prepare(page: Page, { saver, cores }: { saver?: 'on' | 'off'; cores?: number }) {
  await page.addInitScript(([setting, threads]) => {
    const peers: RTCPeerConnection[] = ((window as any).peers = []);
    const Native = RTCPeerConnection;
    window.RTCPeerConnection = class extends Native { constructor(c?: RTCConfiguration) { super(c); peers.push(this); } } as typeof RTCPeerConnection;
    if (setting && !localStorage['izoom.prefs']) localStorage['izoom.prefs'] = JSON.stringify({ saver: setting });
    Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => threads });
  }, [saver ?? '', cores ?? 8] as const);
}

/** 正在发送的各路画面 */
const sending = (page: Page) => page.evaluate(async () => {
  const out: { screen: boolean; height: number; fps: number }[] = [];
  for (const pc of (window as any).peers as RTCPeerConnection[]) {
    if (pc.connectionState === 'closed') continue;
    for (const s of (await pc.getStats()).values() as Iterable<any>) {
      if (s.type === 'outbound-rtp' && s.kind === 'video' && s.active !== false && s.framesPerSecond > 0) {
        out.push({ screen: s.contentType === 'screenshare', height: s.frameHeight, fps: s.framesPerSecond });
      }
    }
  }
  return out;
});
const camera = async (page: Page) => (await sending(page)).filter((s) => !s.screen);
const openVideoMenu = (page: Page) => page.getByRole('button', { name: '视频设置' }).click();
const closeMenu = (page: Page) => page.locator('.menu-backdrop').click();

test('省电模式：只发一路低清画面，共享时再降一档但文字清晰度不变，关掉后恢复', async ({ browser }) => {
  test.setTimeout(120_000);
  const { host, link } = await hostMeeting(browser);
  const guest = await newPage(browser);
  await prepare(guest, { saver: 'on' });
  await guest.goto(link);
  await enter(guest, '小明');
  await expect(guest.getByTestId('room')).toBeVisible({ timeout: 25_000 });
  await expectPlaying(host, tile('小明'));
  await expect.poll(async () => (await camera(guest)).map((s) => s.height), { timeout: 20_000 }).toEqual([360]);
  expect((await camera(guest))[0].fps).toBeLessThanOrEqual(17);

  await guest.getByRole('button', { name: '共享屏幕' }).click();
  await expectPlaying(host, '[data-testid=screen-tile]');
  await expect.poll(async () => (await camera(guest)).map((s) => s.height), { timeout: 20_000 }).toEqual([180]);
  const [screen] = (await sending(guest)).filter((s) => s.screen);
  expect(screen.height).toBeGreaterThanOrEqual(700);
  expect(screen.fps).toBeLessThanOrEqual(7);
  await guest.locator('.controls').getByRole('button', { name: '停止共享' }).click();
  await expect.poll(async () => (await camera(guest)).map((s) => s.height), { timeout: 20_000 }).toEqual([360]);

  await openVideoMenu(guest);
  await expect(guest.getByLabel(/虚化背景/)).toBeDisabled();
  await guest.getByLabel(/省电模式/).last().selectOption('off');
  await closeMenu(guest);
  // 恢复成多档：至少同时发两路
  await expect.poll(async () => (await camera(guest)).length, { timeout: 25_000 }).toBeGreaterThan(1);
  await expectPlaying(host, tile('小明'));
});

test('省电模式：低配电脑入会就开启；其他电脑持续吃力才开启，并告诉本人', async ({ browser }) => {
  test.setTimeout(120_000);
  const { host, link } = await hostMeeting(browser);
  const [weak, normal] = [await newPage(browser), await newPage(browser)];
  await prepare(weak, { cores: 4 });
  await prepare(normal, { cores: 8 });
  for (const [page, name] of [[weak, '老电脑'], [normal, '新电脑']] as const) {
    await page.goto(link);
    await enter(page, name);
    await expect(page.getByTestId('room')).toBeVisible({ timeout: 25_000 });
  }
  await expect(weak.locator('.toast', { hasText: '配置较低' })).toBeVisible();
  await expect.poll(async () => (await camera(weak)).map((s) => s.height), { timeout: 20_000 }).toEqual([360]);
  const notice = normal.locator('.toast', { hasText: '有些吃力' });
  await normal.waitForTimeout(8000);
  await expect(notice).toHaveCount(0);
  // 让页面主线程一直很忙，但留出喘息，和电脑跑满时一样
  await normal.evaluate(() => { const end = Date.now() + 25_000; const timer = setInterval(() => { const t = performance.now(); while (performance.now() - t < 550); if (Date.now() > end) clearInterval(timer); }, 750); });
  await expect(notice).toBeVisible({ timeout: 40_000 });
  await expect.poll(async () => (await camera(normal)).map((s) => s.height), { timeout: 30_000 }).toEqual([360]);
  await expectPlaying(host, tile('新电脑'));
});
