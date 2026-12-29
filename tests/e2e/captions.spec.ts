import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, expect, test, type Browser, type Page } from '@playwright/test';
import { guestJoin, hostMeeting } from './helpers.ts';
import { remote } from './remote.ts';

// 用 macOS 自带的语音合成当麦克风，只能在 Mac 上跑（deploy/scripts/e2e-on-studio.sh）
test.skip(process.platform !== 'darwin', '需要 macOS 的 say 命令');

/** 启动一个麦克风里循环播放这些话的浏览器 */
async function speakingBrowser(voice: string, script: [delay: number, sentence: string][]): Promise<Browser> {
  const folder = mkdtempSync(path.join(tmpdir(), 'izoom-voice-'));
  const inputs = script.flatMap(([, sentence], i) => {
    const file = path.join(folder, `${i}.wav`);
    execFileSync('say', ['-v', voice, '-o', file, '--data-format=LEI16@48000', sentence]);
    return ['-i', file];
  });
  const wav = path.join(folder, 'mic.wav');
  const delays = script.map(([delay], i) => `[${i}]adelay=${delay * 1000}[a${i}]`).join(';');
  // 总长 40 秒，之后循环
  execFileSync('ffmpeg', ['-v', 'error', ...inputs, '-filter_complex',
    `${delays};${script.map((_, i) => `[a${i}]`).join('')}amix=inputs=${script.length}:normalize=0,apad=whole_dur=40[out]`, '-map', '[out]', '-t', '40', '-ac', '1', '-ar', '48000', wav]);
  return chromium.launch({ channel: 'chrome', args: [
    '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', `--use-file-for-fake-audio-capture=${wav}`,
  ] });
}
const contextOptions = { ignoreHTTPSErrors: true, baseURL: process.env.IZOOM_URL, viewport: { width: 1280, height: 720 } };
/** helpers 用 browser.newContext，自己启动的浏览器没有默认选项 */
function withDefaults(browser: Browser): Browser {
  const original = browser.newContext.bind(browser);
  browser.newContext = (options) => original({ ...contextOptions, ...options });
  return browser;
}
async function startCaptions(host: Page, glossary: string) {
  await host.locator('.controls').getByRole('button', { name: '字幕' }).click();
  await host.getByLabel(/专有名词/).fill(glossary);
  await host.getByRole('button', { name: '开始字幕和文字记录' }).click();
}

test('字幕：分清是谁说的，专有名词认得准，延迟在 3 秒内；散会后生成纪要', async () => {
  test.setTimeout(480_000);
  const [teacher, student] = (await Promise.all([
    speakingBrowser('Tingting', [[2, '期末考试定在一月八号下午两点。'], [14, '小明负责打印试卷，下周三之前完成。']]),
    speakingBrowser('Meijia', [[8, '好的，我来打印。二叉搜索树的中序遍历考不考？'], [24, '第九次作业推迟到下周四。']]),
  ])).map(withDefaults);
  try {
    const { host, link } = await hostMeeting(teacher);
    const arrived = new Map<string, number>();
    host.on('websocket', (socket) => socket.on('framereceived', ({ payload }) => {
      const message = String(payload).startsWith('{"type":"caption"') ? JSON.parse(String(payload)) : null;
      if (message?.final && message.text) arrived.set(message.id, Date.now());
    }));
    // 上面只监听得到之后建立的连接，刷新一次让它重连
    await host.reload();
    await host.getByRole('button', { name: '加入会议' }).click();
    await expect(host.getByTestId('room')).toBeVisible({ timeout: 25_000 });
    const guest = await guestJoin(student, link, '小明');
    await startCaptions(host, '二叉搜索树、中序遍历');
    await expect(guest.getByText('本次会议正在生成字幕和文字记录')).toBeVisible();
    await expect(guest.getByText('● 文字记录中')).toBeVisible({ timeout: 20_000 });

    const transcript = async () => host.evaluate(async () => {
      const [info] = await (await fetch('/api/records')).json();
      return info ? ((await (await fetch(`/api/records/${info.meetingId}`)).json()).lines as { name: string; text: string }[]) : [];
    });
    const said = async (name: string, word: string) => (await transcript()).some((l) => l.name === name && l.text.includes(word));
    await expect.poll(() => guest.getByTestId('captions').innerText().catch(() => ''), { timeout: 60_000 }).toContain('王老师');
    await guest.screenshot({ path: 'test-results/captions.png' });
    await expect.poll(async () => (await said('小明', '二叉搜索树')) && (await said('小明', '中序遍历')) && (await said('王老师', '期末考试')) && (await said('王老师', '打印试卷')) && (await said('小明', '作业')), { timeout: 90_000 }).toBe(true);
    const lines = await transcript();
    console.log(lines.map((l) => `${l.name}：${l.text}`).join('\n'));
    expect(lines.some((l) => l.name === '小明' && l.text.includes('期末考试'))).toBe(false);

    // 从说完（含判断停顿的 0.6 秒）到字幕送达
    const rows = remote(`sqlite3 -readonly data/izoom.db "SELECT utterance || ' ' || ended_at FROM transcript"`).trim().split('\n').map((r) => r.split(' '));
    const delays = rows.flatMap(([id, ended]) => (arrived.has(id) ? [arrived.get(id)! - Number(ended)] : [])).sort((a, b) => a - b);
    console.log(`定稿延迟（毫秒，说完停顿判定之后）：${delays.join(' ')}`);
    expect(delays.length).toBeGreaterThan(2);
    // 显卡被别的任务占满时会超时；记为失败，但继续检查后面的纪要
    expect.soft(delays.at(-1)).toBeLessThan(2400);

    // 参会者可以自己隐藏
    await guest.getByRole('button', { name: '隐藏字幕' }).click();
    await expect(guest.getByTestId('captions')).toHaveCount(0);

    await host.getByRole('button', { name: '结束', exact: true }).click();
    await host.getByRole('button', { name: '结束全部会议' }).click();
    await host.getByRole('button', { name: '回到首页' }).click();
    await host.locator('section', { hasText: '会议记录' }).getByRole('button', { name: '查看' }).first().click();
    await host.getByRole('button', { name: '现在就生成' }).click();
    const minutes = host.getByRole('region', { name: '纪要' });
    // 平时约一分钟；显卡被别的任务占着时会慢几倍
    await expect(minutes.getByRole('heading', { name: '待办' })).toBeVisible({ timeout: 300_000 });
    const text = await minutes.innerText();
    console.log(text);
    expect(text).toMatch(/考试/);
    expect(text).toMatch(/打印/);
    await host.screenshot({ path: 'test-results/record.png', fullPage: true });

    await minutes.getByRole('button', { name: '编辑' }).click();
    await minutes.getByLabel('编辑纪要').fill('# 改过的标题\n\n## 决议\n\n- <img src=x onerror=alert(1)>');
    await minutes.getByRole('button', { name: '保存' }).click();
    await expect(minutes.getByRole('heading', { name: '改过的标题' })).toBeVisible();
    await expect(minutes.locator('img')).toHaveCount(0);
    const download = host.waitForEvent('download');
    await host.getByRole('button', { name: '导出 Markdown' }).click();
    expect((await download).suggestedFilename()).toMatch(/\.md$/);
  } finally {
    await Promise.all([teacher.close(), student.close()]);
  }
});

test('开着字幕，人都走了之后会议照常散场，字幕进程也退出', async ({ browser }) => {
  test.setTimeout(150_000);
  const { host } = await hostMeeting(browser);
  await startCaptions(host, '');
  await expect(host.getByText('● 文字记录中')).toBeVisible({ timeout: 20_000 });
  // 并行的测试共用一个账号，要按会议号找自己的这场
  const id = await host.evaluate(async () => (await (await fetch('/api/meetings')).json()).find((m: { number: string }) => location.pathname.endsWith(m.number)).id as string);
  await host.getByRole('button', { name: '结束', exact: true }).click();
  await host.getByRole('button', { name: '只有我离开' }).click();
  const status = () => host.evaluate(async (m) => (await (await fetch('/api/meetings')).json()).find((x: { id: string }) => x.id === m)?.status, id);
  await expect.poll(status, { timeout: 110_000, intervals: [3000] }).toBe('idle');
  await expect.poll(() => remote('tail -20 data/log/captions.log')).toContain(`停止字幕 ${id}`);
});
