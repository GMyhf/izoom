import { defineConfig } from '@playwright/test';
import { remote } from './remote.ts';

// 默认测试环境，不影响正式环境里正在开的会；地址从那台机器的 .env 里取，不写进仓库
process.env.IZOOM_URL ??= `https://${remote(`sed -n 's/^SITE_HOST=//p; s/^SITE_PORT=//p' .env | paste -sd: -`).trim()}`;

export default defineConfig({
  testDir: '.',
  outputDir: '../../test-results',
  globalSetup: './setup.ts',
  fullyParallel: true,
  workers: 3,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: 'line',
  use: {
    baseURL: process.env.IZOOM_URL,
    channel: 'chrome',
    ignoreHTTPSErrors: true,
    viewport: { width: 1280, height: 720 },
    screenshot: 'only-on-failure',
    launchOptions: {
      args: [
        '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
        '--auto-select-desktop-capture-source=izoom', '--autoplay-policy=no-user-gesture-required',
      ],
    },
  },
});
