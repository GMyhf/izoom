import { expect, test, type Page } from '@playwright/test';
import { expectPlaying, guestJoin, hostMeeting, tile } from './helpers.ts';
import { menu } from './program-helpers.ts';
import { remote } from './remote.ts';

// 会中断所有会议，单独运行：IZOOM_RESTART=1 npm run e2e -- restart
test.skip(!process.env.IZOOM_RESTART, '需要显式开启');

test('开会途中重启全部服务，双方自动回到会议', async ({ browser }) => {
  test.setTimeout(200_000);
  const { host, link } = await hostMeeting(browser);
  const guest = await guestJoin(browser, link, '小明');
  await expectPlaying(host, tile('小明'));
  const send = async (page: Page, text: string) => {
    await page.getByLabel('消息', { exact: true }).fill(text);
    await page.getByLabel('消息', { exact: true }).press('Enter');
  };
  await host.locator('.controls').getByRole('button', { name: /^参会者/ }).click();
  await host.getByLabel('允许参会者共享屏幕').uncheck();
  await expect(guest.getByRole('button', { name: '共享屏幕' })).toBeDisabled();
  for (const page of [host, guest]) await page.locator('.controls').getByRole('button', { name: /^聊天/ }).click();
  await send(host, '重启前');
  await expect(guest.getByText('重启前')).toBeVisible();
  // 录制中途重启：恢复后接着录，两段拼成一个录像
  await menu(host, '开始录制');
  await expect(host.getByText('● 录制中')).toBeVisible({ timeout: 30_000 });
  await host.waitForTimeout(8000);
  remote('deploy/scripts/services.sh restart');
  for (const page of [host, guest]) await expect(page.getByTestId('room')).toBeVisible({ timeout: 60_000 });
  await expect(host.getByText('正在重')).toHaveCount(0, { timeout: 60_000 });
  await expect(guest.getByText('正在重')).toHaveCount(0, { timeout: 60_000 });
  await expect(host.getByTestId('tile')).toHaveCount(2, { timeout: 30_000 });
  await Promise.all([expectPlaying(host, tile('小明')), expectPlaying(guest, tile('王老师'))]);
  // 聊天能继续，旧消息和会议设置都还在
  for (const page of [host, guest]) {
    const input = page.getByRole('complementary', { name: '聊天' });
    if (!(await input.isVisible())) await page.locator('.controls').getByRole('button', { name: /^聊天/ }).click();
  }
  await send(guest, '重启后');
  await expect(host.getByText('重启后')).toBeVisible();
  await expect(host.getByText('重启前')).toBeVisible();
  await expect(guest.getByRole('button', { name: '共享屏幕' })).toBeDisabled();
  await expect(host.getByText('● 录制中')).toBeVisible({ timeout: 40_000 });
  await host.waitForTimeout(10_000);
  await menu(host, '停止录制');
  const latest = () => host.evaluate(async () => (await (await fetch('/api/recordings')).json())[0]);
  await expect.poll(async () => (await latest()).status, { timeout: 40_000 }).toBe('ready');
  expect((await latest()).durationMs).toBeGreaterThan(12_000);
});
