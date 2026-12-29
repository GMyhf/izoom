import { expect, type Browser, type Page } from '@playwright/test';
import { newPage } from './helpers.ts';

export const menu = async (host: Page, action: string) => {
  await host.locator('.controls').getByRole('button', { name: '录制与直播' }).click();
  await host.locator('.menu').getByRole('button', { name: action }).click();
};
/** 开播并返回观看链接 */
export async function goLive(host: Page): Promise<string> {
  await menu(host, '开始直播');
  const link = /https:\/\/\S+\/w\/\S+/.exec(await host.locator('.menu pre').innerText())![0];
  await host.locator('.menu-backdrop').click();
  await expect(host.getByText(/直播中，\d+ 人观看/)).toBeVisible({ timeout: 45_000 });
  return link;
}
export async function watch(browser: Browser, link: string, name: string, options = {}): Promise<Page> {
  const page = await newPage(browser, options);
  await page.goto(link);
  await page.getByLabel('你的名字').fill(name);
  await page.getByRole('button', { name: '开始观看' }).click();
  await expect(page.getByTestId('watch')).toBeVisible();
  return page;
}
