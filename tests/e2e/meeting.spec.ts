import { expect, test, type Page } from '@playwright/test';
import { enter, expectPlaying, guestJoin, hostMeeting, login, newPage, tile } from './helpers.ts';

test('双人会议：互相看到画面、听到声音，静音和关摄像头能同步', async ({ browser }) => {
  const { host, link } = await hostMeeting(browser);
  const guest = await guestJoin(browser, link, '小明');
  await Promise.all([expectPlaying(host, tile('小明')), expectPlaying(guest, tile('王老师'))]);
  // 收到的声音不是静音数据
  await expect.poll(() => guest.evaluate(async () => {
    const audio = [...document.querySelectorAll('audio')].find((a) => a.srcObject && !a.muted);
    if (!audio) return 0;
    const context = new AudioContext();
    const analyser = context.createAnalyser();
    context.createMediaStreamSource(audio.srcObject as MediaStream).connect(analyser);
    let peak = 0;
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const samples = new Float32Array(analyser.fftSize);
      analyser.getFloatTimeDomainData(samples);
      peak = Math.max(peak, ...samples);
    }
    await context.close();
    return peak;
  }), { timeout: 20_000 }).toBeGreaterThan(0.01);

  await host.screenshot({ path: 'test-results/gallery.png' });
  await guest.getByRole('button', { name: '静音', exact: true }).click();
  await expect(host.locator(`${tile('小明')} .tile-name svg`)).toBeVisible();
  await guest.getByRole('button', { name: '停止视频' }).click();
  await expect(host.locator(`${tile('小明')} .avatar`)).toBeVisible();
  await guest.getByRole('button', { name: '开启视频' }).click();
  await expectPlaying(host, tile('小明'));
});

test('主持人未到时等待，到场后自动进入；结束会议后全员退出且不能再进', async ({ browser }) => {
  const host = await newPage(browser);
  await login(host);
  await host.getByRole('button', { name: '预约会议' }).click();
  const title = `预约测试${Date.now()}`;
  await host.getByLabel('主题').fill(title);
  await host.getByRole('button', { name: '预约', exact: true }).click();
  const item = host.locator('.meetings li', { hasText: title });
  const text = await item.innerText();
  const [number, passcode] = [/\d{3} \d{3} \d{3}/.exec(text)![0].replaceAll(' ', ''), /密码 (\d{6})/.exec(text)![1]];

  const guest = await newPage(browser);
  await guest.goto(`/j/${number}#pwd=000000x`);
  await enter(guest, '小红');
  await expect(guest.getByRole('alert')).toHaveText('会议号或密码不对');
  await guest.getByLabel('会议密码').fill(passcode);
  await guest.getByRole('button', { name: '加入会议' }).click();
  await expect(guest.getByText('主持人还没到')).toBeVisible();

  await item.getByRole('button', { name: '进入' }).click();
  await enter(host, '王老师');
  await expect(host.getByTestId('room')).toBeVisible({ timeout: 25_000 });
  await expect(guest.getByTestId('room')).toBeVisible({ timeout: 25_000 });
  await host.getByRole('button', { name: '结束', exact: true }).click();
  await host.getByRole('button', { name: '结束全部会议' }).click();
  await expect(guest.getByText('主持人已结束会议')).toBeVisible();
  await expect(host.getByText('主持人已结束会议')).toBeVisible();
  // 同一页面里再点邀请链接，应回到入会页
  await guest.goto(`/j/${number}#pwd=${passcode}`);
  await enter(guest, '小红');
  await expect(guest.getByRole('heading', { name: '会议已结束' })).toBeVisible();
});

test('网页请求卡住时也能结束会议；两条路都不通时明确提示，可以再点', async ({ browser }) => {
  // 模拟开了很久的页面：新请求发出去一直没有回应
  const stuck = async (page: Page) => {
    let calls = 0;
    await page.route('**/api/meetings/*/end', () => { calls++; });
    return () => calls;
  };
  const end = async (page: Page) => {
    await page.getByRole('button', { name: '结束', exact: true }).click();
    await page.getByRole('button', { name: '结束全部会议' }).click();
  };
  const first = async () => {
    const { host, link } = await hostMeeting(browser);
    const guest = await guestJoin(browser, link, '小明');
    const calls = await stuck(host);
    await end(host);
    await Promise.all([host, guest].map((page) => expect(page.getByText('主持人已结束会议')).toBeVisible({ timeout: 5000 })));
    expect(calls()).toBe(0);
  };
  const second = async () => {
    const host = await newPage(browser);
    // 会议连接也卡住：指令发出后没有回执
    let block = true;
    await host.routeWebSocket('**/api/ws', (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((data) => { if (!(block && String(data).includes('"type":"end"'))) server.send(data); });
    });
    await hostMeeting(browser, host);
    await stuck(host);
    await end(host);
    await expect(host.getByRole('button', { name: '正在结束…' })).toBeDisabled();
    await expect(host.getByText('没能结束会议，请再点一次')).toBeVisible({ timeout: 20_000 });
    block = false;
    await host.getByRole('button', { name: '结束全部会议' }).click();
    await expect(host.getByText('主持人已结束会议')).toBeVisible();
  };
  await Promise.all([first(), second()]);
});

test('屏幕共享：对方自动切到共享画面，停止后恢复', async ({ browser }) => {
  const { host, link } = await hostMeeting(browser);
  const guest = await guestJoin(browser, link, '小明');
  await host.getByRole('button', { name: '共享屏幕' }).click();
  await expect(host.getByText('你正在共享屏幕')).toBeVisible();
  await expect(guest.getByTestId('focus-layout')).toBeVisible();
  await expectPlaying(guest, '[data-testid=screen-tile]');
  await expect(guest.getByRole('button', { name: '共享屏幕' })).toBeDisabled();
  await guest.screenshot({ path: 'test-results/share.png' });
  await host.locator('.banner').getByRole('button', { name: '停止共享' }).click();
  await expect(guest.getByTestId('gallery-layout')).toBeVisible();
});

test('刷新后沿用原身份；断网后自动恢复；离开后可重新加入', async ({ browser }) => {
  const { host, link } = await hostMeeting(browser);
  const guest = await guestJoin(browser, link, '小明');
  await expect(host.getByTestId('tile')).toHaveCount(2);
  await guest.reload();
  await guest.getByRole('button', { name: '加入会议' }).click();
  await expect(guest.getByTestId('room')).toBeVisible({ timeout: 25_000 });
  await expect(host.getByTestId('tile')).toHaveCount(2);

  await guest.context().setOffline(true);
  await guest.waitForTimeout(6000);
  await guest.context().setOffline(false);
  await expect(guest.getByText('正在重')).toHaveCount(0, { timeout: 25_000 });
  await expectPlaying(guest, tile('王老师'));
  await expectPlaying(host, tile('小明'));

  await guest.getByRole('button', { name: '离开', exact: true }).click();
  await expect(guest.getByText('你已离开会议')).toBeVisible();
  await expect(host.getByTestId('tile')).toHaveCount(1);
  await guest.getByRole('button', { name: '重新加入' }).click();
  await guest.getByRole('button', { name: '加入会议' }).click();
  await expect(host.getByTestId('tile')).toHaveCount(2);
});

test('点共享时信令卡住、整个重连：摄像头第一次打不开也会自动恢复，一直打不开会提示', async ({ browser }) => {
  test.setTimeout(160_000);
  const { host, link } = await hostMeeting(browser);
  const guest = await newPage(browser);
  // 让摄像头按需失败，模拟重连时设备还没释放
  await guest.addInitScript(() => {
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      const w = window as unknown as { failCamera?: number };
      if (constraints?.video && (w.failCamera ?? 0) > 0) {
        w.failCamera!--;
        throw new DOMException('Could not start video source', 'NotReadableError');
      }
      return original(constraints);
    };
  });
  // 接管信令连接，可以让它“卡住”：连着但收发不到东西，和弱网时一样
  let stuck = false;
  await guest.routeWebSocket(/\/rtc/, (socket) => {
    stuck = false;
    const server = socket.connectToServer();
    let mine = false;
    socket.onMessage((m) => { mine ||= stuck; if (!mine) server.send(m); });
    server.onMessage((m) => { mine ||= stuck; if (!mine) socket.send(m); });
  });
  await guest.goto(link);
  await enter(guest, '小明');
  await expect(guest.getByTestId('room')).toBeVisible({ timeout: 25_000 });
  await expectPlaying(host, tile('小明'));

  const share = guest.locator('.controls').getByRole('button', { name: '共享屏幕' });
  // 点共享的同时信令卡住：协商超时后客户端会放弃续连，整个重来
  const cut = async (failures: number) => {
    await guest.evaluate((n) => { (window as unknown as { failCamera: number }).failCamera = n; }, failures);
    stuck = true;
    await share.click();
    await expect.poll(() => guest.evaluate(() => (window as unknown as { failCamera: number }).failCamera), { timeout: 45_000 }).toBeLessThan(failures);
  };
  await cut(1);
  await expect(guest.locator('.controls').getByRole('button', { name: '停止视频' })).toBeVisible({ timeout: 20_000 });
  await expectPlaying(host, tile('小明'));
  await expect(guest.locator('.toast', { hasText: '没有恢复' })).toHaveCount(0);

  // 重连后共享通常也会恢复，先停掉再来一次
  const stop = guest.locator('.controls').getByRole('button', { name: '停止共享' });
  await expect(share.or(stop)).toBeEnabled({ timeout: 30_000 });
  if (await stop.isVisible()) await stop.click();
  await expect(share).toBeEnabled();
  await cut(99);
  await expect(guest.locator('.toast', { hasText: '摄像头没有恢复' })).toBeVisible({ timeout: 30_000 });
  await expect(guest.locator('.controls').getByRole('button', { name: '开启视频' })).toBeVisible();
  await guest.evaluate(() => { (window as unknown as { failCamera: number }).failCamera = 0; });
  await guest.locator('.controls').getByRole('button', { name: '开启视频' }).click();
  await expectPlaying(host, tile('小明'));
});

test('手机屏幕、演讲者视图和背景虚化', async ({ browser }) => {
  const { host, link } = await hostMeeting(browser);
  const guest = await guestJoin(browser, link, '小明', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await expectPlaying(guest, tile('王老师'));
  expect(await guest.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await guest.screenshot({ path: 'test-results/mobile.png' });

  await host.getByRole('button', { name: '演讲者视图' }).click();
  await expectPlaying(host, `.focus ${tile('小明')}`);
  await host.screenshot({ path: 'test-results/speaker.png' });

  const requests: string[] = [];
  host.on('request', (r) => requests.push(r.url()));
  await host.getByRole('button', { name: '视频设置' }).click();
  await host.getByLabel('虚化背景').check();
  await expect.poll(() => requests.some((u) => u.endsWith('.tflite')), { timeout: 30_000 }).toBe(true);
  await host.waitForTimeout(6000);
  // 有显卡加速的机器上应当一直开着；没有的会自动关掉并说明
  const slow = await host.locator('.toast', { hasText: '带不动背景虚化' }).count();
  if (process.platform === 'darwin') expect(slow).toBe(0);
  if (!slow) await expect(host.getByLabel('虚化背景')).toBeChecked();
  expect(requests.filter((u) => /^https?:/.test(u) && !u.startsWith(new URL(host.url()).origin))).toEqual([]);
  await expectPlaying(guest, tile('王老师'));
});
