import { expect, test } from '@playwright/test';
import { login, newPage } from './helpers.ts';

test('首页：正常时显示最近备份，出问题时提醒主持人，没登录的人看不到', async ({ browser }) => {
  const page = await newPage(browser);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '主持人登录' })).toBeVisible();
  await expect(page.getByText('最近备份')).toHaveCount(0);
  await login(page);
  // 测试环境里真实的值守程序做的备份
  await expect(page.getByText(/系统正常，最近备份：\d+月\d+日/)).toBeVisible();

  await page.route('**/api/system', (route) => route.fulfill({ json: { problems: ['录制和直播不可用：Studio 上的 Docker 没有运行'], backupAt: 1 } }));
  await page.reload();
  await expect(page.getByRole('alert')).toContainText('Docker 没有运行');
  await page.screenshot({ path: 'test-results/system.png' });
});
