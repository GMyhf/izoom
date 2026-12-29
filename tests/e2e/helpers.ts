import { expect, type Browser, type Page } from '@playwright/test';

export async function newPage(browser: Browser, options = {}): Promise<Page> {
  const context = await browser.newContext(options);
  const page = await context.newPage();
  page.on('pageerror', (e) => console.log('页面异常', e.message));
  page.on('console', (m) => { if (/Content Security Policy/.test(m.text())) console.log('CSP', m.text()); });
  return page;
}

export async function login(page: Page) {
  await page.goto('/');
  await page.getByLabel('用户名').fill(process.env.E2E_USER!);
  await page.getByLabel('密码', { exact: true }).fill(process.env.E2E_PASSWORD!);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByRole('heading', { name: '我的会议' })).toBeVisible();
}

export async function enter(page: Page, name: string) {
  await page.getByLabel('你的名字').fill(name);
  await page.getByRole('button', { name: '加入会议' }).click();
}

/** 主持人登录并立即开会，返回邀请链接；需要先对页面做手脚时传入 page */
export async function hostMeeting(browser: Browser, page?: Page): Promise<{ host: Page; link: string }> {
  const host = page ?? await newPage(browser);
  await login(host);
  await host.getByRole('button', { name: '立即开会' }).click();
  await enter(host, '王老师');
  await expect(host.getByTestId('room')).toBeVisible({ timeout: 25_000 });
  await host.getByRole('button', { name: '邀请', exact: true }).click();
  const link = /https:\/\/\S+/.exec(await host.locator('.menu pre').innerText())![0];
  await host.locator('.menu-backdrop').click();
  return { host, link };
}

export async function guestJoin(browser: Browser, link: string, name: string, options = {}): Promise<Page> {
  const page = await newPage(browser, options);
  await page.goto(link);
  await enter(page, name);
  await expect(page.getByTestId('room')).toBeVisible({ timeout: 25_000 });
  return page;
}

/** 画面真的在动：有分辨率且播放时间在前进 */
export async function expectPlaying(page: Page, selector: string) {
  const video = page.locator(`${selector} video`).first();
  await expect(video).toBeVisible({ timeout: 20_000 });
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 20_000 }).toBeGreaterThan(0);
  const before = await video.evaluate((v: HTMLVideoElement) => v.currentTime);
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(before + 0.5);
}

export const tile = (name: string) => `[data-testid=tile][data-name="${name}"]`;
