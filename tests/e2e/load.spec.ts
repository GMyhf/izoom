import { expect, test } from '@playwright/test';
import { goLive } from './program-helpers.ts';
import { hostMeeting } from './helpers.ts';
import { remoteAsync } from './remote.ts';

// 占用较多资源，单独运行：IZOOM_LOAD=250 npm run e2e -- load
test.skip(!process.env.IZOOM_LOAD, '需要显式开启');

test('大量观众：都能稳定拉到切片，超出带宽的在排队', async ({ browser }) => {
  test.setTimeout(150_000);
  const { host } = await hostMeeting(browser);
  const link = await goLive(host);
  const load = remoteAsync(`node --no-warnings tests/load/viewers.mjs '${link}' ${process.env.IZOOM_LOAD} 50`);
  await host.waitForTimeout(35_000);
  const top = await remoteAsync('ps -Ao %cpu,rss,command | grep -E "izoom-test|h264_videotoolbox" | grep -v grep | cut -c1-110');
  const result = JSON.parse(await load);
  console.log(result, `\n${top}`);
  expect(result.errors).toEqual({});
  expect(result.stalled).toBe(0);
  expect(result.connected).toBe(result.entered);
});
