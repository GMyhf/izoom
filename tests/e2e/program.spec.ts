import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { expectPlaying, guestJoin, hostMeeting, newPage, tile } from './helpers.ts';
import { goLive, menu, watch } from './program-helpers.ts';

const probe = (file: string) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,width,height,duration', '-of', 'json', file], { encoding: 'utf8' }))
  .streams as { codec_type: string; codec_name: string; width?: number; height?: number; duration: string }[];

test('录制：全员可见提示，结束后能播放、拖动、下载、分享和删除', async ({ browser }) => {
  test.setTimeout(150_000);
  const { host, link } = await hostMeeting(browser);
  const guest = await guestJoin(browser, link, '小明');
  await expectPlaying(host, tile('小明'));
  await menu(host, '开始录制');
  await expect(guest.getByText('本次会议正在录制')).toBeVisible();
  await expect(guest.getByText('● 录制中')).toBeVisible({ timeout: 30_000 });
  const began = Date.now();
  await host.waitForTimeout(18_000);
  await menu(host, '停止录制');
  const seconds = (Date.now() - began) / 1000;
  await expect(guest.getByText('● 录制中')).toHaveCount(0);

  await host.getByRole('button', { name: '结束', exact: true }).click();
  await host.getByRole('button', { name: '结束全部会议' }).click();
  await host.getByRole('button', { name: '回到首页' }).click();
  const item = host.locator('section', { hasText: '我的录像' }).locator('li').first();
  await expect(item.getByRole('button', { name: '播放' })).toBeVisible({ timeout: 45_000 });
  const download = host.waitForEvent('download');
  await item.getByRole('link', { name: '下载' }).click();
  const file = await (await download).path();
  expect((await download).suggestedFilename()).toMatch(/的会议 .*\.mp4$/);
  const streams = probe(file);
  expect(streams.map((s) => s.codec_name).sort()).toEqual(['aac', 'h264']);
  expect(streams.find((s) => s.codec_type === 'video')).toMatchObject({ width: 1280, height: 720 });
  for (const s of streams) expect(Math.abs(Number(s.duration) - seconds), `${s.codec_type} 时长 ${s.duration}，实际录了 ${seconds}`).toBeLessThan(8);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', '8', '-i', file, '-frames:v', '1', 'test-results/recording.png']);
  // 画面不是黑屏，声音不是静音
  expect(statSync('test-results/recording.png').size).toBeGreaterThan(8000);
  const volume = execFileSync('bash', ['-c', `ffmpeg -hide_banner -i '${file}' -af volumedetect -vn -f null - 2>&1 | grep max_volume`], { encoding: 'utf8' });
  expect(Number(/max_volume: (-?[\d.]+)/.exec(volume)![1])).toBeGreaterThan(-40);

  await item.getByRole('button', { name: '播放' }).click();
  const video = item.locator('video');
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 20_000 }).toBeGreaterThan(0.5);
  await video.evaluate((v: HTMLVideoElement) => { v.currentTime = v.duration - 3; });
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => !v.seeking && v.readyState >= 2 && v.currentTime > v.duration - 3.1), { timeout: 20_000 }).toBe(true);

  await item.getByRole('button', { name: '分享' }).click();
  await expect(item.getByRole('button', { name: '复制分享链接' })).toBeVisible();
  const shareKey = await host.evaluate(async () => (await (await fetch('/api/recordings')).json())[0].shareKey as string);
  const visitor = await newPage(browser);
  await visitor.goto(`/r/${shareKey}`);
  await expect.poll(() => visitor.locator('video').evaluate((v: HTMLVideoElement) => v.duration), { timeout: 20_000 }).toBeGreaterThan(5);
  await item.getByRole('button', { name: '取消分享' }).click();
  await visitor.reload();
  await expect(visitor.getByText('已取消分享')).toBeVisible();
  host.on('dialog', (d) => d.accept());
  await item.getByRole('button', { name: '删除' }).click();
  await expect(item).toHaveCount(0);
});

test('直播：观众看到画面和声音，聊天、提问、申请发言上台再回观众席', async ({ browser }) => {
  test.setTimeout(170_000);
  const { host } = await hostMeeting(browser);
  const link = await goLive(host);
  const [viewer, phone] = await Promise.all([watch(browser, link, '观众甲'), watch(browser, link, '手机观众', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })]);
  await Promise.all([viewer, phone].map((p) => expectPlaying(p, '.live-player')));
  await expect(host.getByText('直播中，2 人观看')).toBeVisible();
  // 画面有延迟但不至于离谱：播放位置离最新切片不远
  const behind = await viewer.locator('.live-player video').evaluate((v: HTMLVideoElement) => v.seekable.end(0) - v.currentTime);
  expect(behind).toBeLessThan(12);
  expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await Promise.all([viewer.screenshot({ path: 'test-results/watch.png' }), phone.screenshot({ path: 'test-results/watch-mobile.png' })]);

  await viewer.getByLabel('消息', { exact: true }).fill('观众好');
  await viewer.getByLabel('消息', { exact: true }).press('Enter');
  await expect(phone.getByText('观众好')).toBeVisible();
  await viewer.getByRole('tab', { name: '提问' }).click();
  await viewer.getByLabel('问题').fill('作业什么时候交？');
  await viewer.getByRole('button', { name: '提问', exact: true }).click();
  await host.locator('.controls').getByRole('button', { name: /^提问/ }).click();
  await host.getByRole('textbox', { name: '回答' }).fill('周五');
  await host.getByRole('button', { name: '回答', exact: true }).click();
  await phone.getByRole('tab', { name: '提问' }).click();
  await expect(phone.getByText('周五')).toBeVisible();

  await viewer.getByRole('button', { name: '申请发言' }).click();
  await host.locator('.controls').getByRole('button', { name: /^参会者/ }).click();
  await host.locator('.side li', { hasText: '观众甲' }).getByRole('button', { name: '请上台' }).click();
  await viewer.getByRole('button', { name: '去发言' }).click();
  await viewer.getByRole('button', { name: '加入会议' }).click();
  await expect(viewer.getByTestId('room')).toBeVisible({ timeout: 25_000 });
  await expectPlaying(host, tile('观众甲'));
  await host.screenshot({ path: 'test-results/live-host.png' });
  await host.getByRole('button', { name: '管理观众甲' }).click();
  await host.getByRole('button', { name: '请回观众席' }).click();
  await expect(viewer.getByTestId('watch')).toBeVisible({ timeout: 20_000 });
  await expectPlaying(viewer, '.live-player');

  await menu(host, '停止直播');
  await expect(phone.getByText('直播已暂停')).toBeVisible();
  await host.getByRole('button', { name: '结束', exact: true }).click();
  await host.getByRole('button', { name: '结束全部会议' }).click();
  await expect(phone.getByText('直播已结束')).toBeVisible();
});

test('观看链接不能用来进会议；移出后画面停止', async ({ browser }) => {
  test.setTimeout(120_000);
  const { host } = await hostMeeting(browser);
  const link = await goLive(host);
  const viewer = await watch(browser, link, '路人');
  await expectPlaying(viewer, '.live-player');
  const sneaky = await newPage(browser);
  await sneaky.goto(link.replace('/w/', '/j/'));
  await sneaky.getByLabel('你的名字').fill('混入者');
  await sneaky.getByRole('button', { name: '加入会议' }).click();
  await expect(sneaky.getByRole('alert')).toHaveText('会议号或密码不对');
  host.on('dialog', (d) => d.accept());
  await host.locator('.controls').getByRole('button', { name: /^参会者/ }).click();
  await host.locator('.side li', { hasText: '路人' }).getByRole('button', { name: '移出' }).click();
  await expect(viewer.getByText('你已被移出直播')).toBeVisible();
  const id = await host.evaluate(async () => (await (await fetch('/api/meetings')).json()).find((m: { number: string }) => location.pathname.endsWith(m.number)).id as string);
  expect(await viewer.evaluate(async (m) => (await fetch(`/api/live/${m}/master.m3u8`)).status, id)).toBe(403);
});
