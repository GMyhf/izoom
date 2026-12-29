import { expect, test, type Page } from '@playwright/test';
import { enter, expectPlaying, guestJoin, hostMeeting, newPage, tile } from './helpers.ts';

const openPanel = async (page: Page, name: '参会者' | '聊天' | '投票') => {
  const panel = page.getByRole('complementary', { name });
  if (!(await panel.isVisible())) await page.locator('.controls').getByRole('button', { name: new RegExp(`^${name}`) }).click();
  await expect(panel).toBeVisible();
  return panel;
};
const manage = async (host: Page, name: string, action: string) => {
  const panel = await openPanel(host, '参会者');
  await panel.getByRole('button', { name: `管理${name}` }).click();
  await panel.getByRole('button', { name: action, exact: true }).click();
};
const micButton = (page: Page, name: '静音' | '解除静音') => page.locator('.controls').getByRole('button', { name, exact: true });

test('等候室：准许后自动入会，拒绝后不能再进，允许后可以回来', async ({ browser }) => {
  const { host, link } = await hostMeeting(browser);
  const panel = await openPanel(host, '参会者');
  await panel.getByLabel('启用等候室').check();
  const [a, b] = [await newPage(browser), await newPage(browser)];
  for (const [page, name] of [[a, '小红'], [b, '路人']] as const) {
    await page.goto(link);
    await enter(page, name);
    await expect(page.getByText('你在等候室')).toBeVisible();
  }
  await expect(panel.getByText('等候室（2）')).toBeVisible();
  await panel.locator('li', { hasText: '小红' }).getByRole('button', { name: '准许' }).click();
  await panel.locator('li', { hasText: '路人' }).getByRole('button', { name: '拒绝' }).click();
  await expect(a.getByTestId('room')).toBeVisible({ timeout: 25_000 });
  await expectPlaying(host, tile('小红'));
  await expect(b.getByText('主持人没有同意你进入')).toBeVisible();
  // 清掉凭据换名字重来也不行
  await b.evaluate(() => sessionStorage.clear());
  await b.goto(`${link}&again`);
  await enter(b, '换个名字');
  await expect(b.getByText('主持人没有同意你进入')).toBeVisible();
  await panel.getByRole('button', { name: '允许回来' }).click();
  await b.goto(link);
  await enter(b, '路人');
  await expect(b.getByText('你在等候室')).toBeVisible();
});

test('主持人静音、请求发言、停止视频、关闭自行发言后单独放行', async ({ browser }) => {
  const { host, link } = await hostMeeting(browser);
  const guest = await guestJoin(browser, link, '小明');
  await expectPlaying(host, tile('小明'));
  await manage(host, '小明', '静音');
  await expect(guest.getByText('主持人已将你静音')).toBeVisible();
  await expect(micButton(guest, '解除静音')).toBeVisible();
  await manage(host, '小明', '请对方发言');
  await guest.getByRole('alert').getByRole('button', { name: '解除静音' }).click();
  await expect(micButton(guest, '静音')).toBeVisible();
  await manage(host, '小明', '停止视频');
  await expect(host.locator(`${tile('小明')} .avatar`)).toBeVisible();

  const panel = await openPanel(host, '参会者');
  await panel.getByLabel('允许参会者自行解除静音').uncheck();
  await expect(micButton(guest, '解除静音')).toBeVisible();
  await micButton(guest, '解除静音').click();
  await expect(guest.locator('.toast', { hasText: '需要发言请举手' }).first()).toBeVisible();
  await guest.locator('.controls').getByRole('button', { name: '回应' }).click();
  await guest.getByRole('button', { name: '举手' }).click();
  await expect(host.locator(`${tile('小明')} .tile-hand`)).toBeVisible();
  await manage(host, '小明', '允许发言');
  await expect(host.locator(`${tile('小明')} .tile-hand`)).toHaveCount(0);
  await micButton(guest, '解除静音').click();
  await expect(micButton(guest, '静音')).toBeVisible();
  await expect(host.locator(`${tile('小明')} .tile-name svg`)).toHaveCount(0);

  await panel.getByLabel('允许参会者共享屏幕').uncheck();
  await expect(guest.getByRole('button', { name: '共享屏幕' })).toBeDisabled();
  await panel.getByRole('button', { name: '全体静音' }).click();
  await expect(micButton(guest, '解除静音')).toBeVisible();
  await expect(micButton(host, '静音')).toBeVisible();
});

test('改客户端也绕不过发言限制：令牌没有麦克风权限时，发布会被服务器拒绝', async ({ browser }) => {
  const { host, link } = await hostMeeting(browser);
  await (await openPanel(host, '参会者')).getByLabel('允许参会者自行解除静音').uncheck();
  const guest = await newPage(browser);
  // 篡改返回内容，让页面以为自己可以发言
  await guest.route('**/api/join/*', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({ response, json: { ...body, ...(body.rights ? { rights: { speak: true, share: true } } : {}) } });
  });
  await guest.goto(link);
  await enter(guest, '小明');
  await expect(guest.getByTestId('room')).toBeVisible({ timeout: 40_000 });
  await expectPlaying(host, tile('小明'));
  await expect(host.locator(`${tile('小明')} .tile-name svg`)).toBeVisible();
});

test('聊天：群聊、私聊、未读提示，网址可点而标签不会被执行', async ({ browser }) => {
  const { host, link } = await hostMeeting(browser);
  const [a, b] = await Promise.all([guestJoin(browser, link, '小明'), guestJoin(browser, link, '小红')]);
  const say = async (page: Page, text: string, to?: string) => {
    const panel = await openPanel(page, '聊天');
    await panel.getByLabel('发给').selectOption(to ? { label: `${to}（私聊）` } : { label: '所有人' });
    await panel.getByLabel('消息', { exact: true }).fill(text);
    await panel.getByLabel('消息', { exact: true }).press('Enter');
    await expect(panel.getByLabel('消息', { exact: true })).toHaveValue('');
  };
  await say(a, '看 https://example.com/x <img src=x onerror=alert(1)>');
  await expect(host.getByLabel('1 条未读')).toBeVisible();
  const panel = await openPanel(host, '聊天');
  await expect(panel.locator('.chat-text a')).toHaveAttribute('href', 'https://example.com/x');
  await expect(panel.locator('.chat-text img')).toHaveCount(0);
  await expect(host.locator('.count')).toHaveCount(0);
  await say(a, '只告诉小红', '小红');
  await expect((await openPanel(b, '聊天')).getByText('只告诉小红')).toBeVisible();
  await expect(panel.getByText('只告诉小红')).toHaveCount(0);
  await host.screenshot({ path: 'test-results/chat.png' });
});

test('联席主持人、表情、投票，以及移出', async ({ browser }) => {
  const { host, link } = await hostMeeting(browser);
  const [a, b] = await Promise.all([guestJoin(browser, link, '小明'), guestJoin(browser, link, '小红')]);
  await expect(host.getByTestId('tile')).toHaveCount(3);
  await manage(host, '小明', '设为联席主持人');
  await expect((await openPanel(a, '参会者')).getByText('联席主持人')).toBeVisible();
  await b.locator('.controls').getByRole('button', { name: '回应' }).click();
  await b.getByRole('button', { name: '回应 🎉' }).click();
  await expect(host.locator(`${tile('小红')} .tile-reaction`)).toHaveText('🎉');
  await host.screenshot({ path: 'test-results/people.png' });

  const polls = await openPanel(host, '投票');
  await polls.getByRole('button', { name: '发起投票' }).click();
  await polls.getByLabel('题目').fill('下次什么时候开会？');
  await polls.getByLabel('选项 1').fill('周三');
  await polls.getByLabel('选项 2').fill('周五');
  await polls.getByRole('button', { name: '开始投票' }).click();
  const vote = b.getByRole('complementary', { name: '投票' });
  await vote.getByLabel('周五').check();
  await vote.getByRole('button', { name: '投票', exact: true }).click();
  await expect(polls.getByText('1 票')).toBeVisible();
  await expect(vote.locator('.poll-result')).toHaveCount(0);
  await polls.getByRole('button', { name: '结束投票' }).click();
  await expect(vote.getByText('1 票')).toBeVisible();
  await host.screenshot({ path: 'test-results/poll.png' });

  a.on('dialog', (d) => d.accept());
  await manage(a, '小红', '移出会议');
  await expect(b.getByText('你已被移出会议')).toBeVisible();
  await expect(host.getByTestId('tile')).toHaveCount(2);
});
