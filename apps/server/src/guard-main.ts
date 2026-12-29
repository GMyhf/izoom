/** 值守：launchd（Mac）或 systemd（Linux）每 5 分钟运行一次。备份数据库、清理日志、检查各项服务，有新问题就在 Mac 上弹出通知 */
import { execFile } from 'node:child_process';
import { access, statfs } from 'node:fs/promises';
import { get } from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { backupDatabase, backupDays, backupDue, mirrorBackups } from './backup.ts';
import { loadConfig } from './config.ts';
import { emptyState, readState, rotateLogs, track, writeState, type Finding } from './guard.ts';

const run = promisify(execFile);
const mac = process.platform === 'darwin';
const config = loadConfig();
const root = path.resolve(import.meta.dirname, '../../..');
const instance = process.env.INSTANCE || 'izoom';
const statusFile = path.join(config.dataDir, 'status.json');
const now = new Date();
const GB = 1024 ** 3;
const LOW_DISK = 50 * GB;
/** 一天没备份可能只是关机了，两天就要提醒 */
const OVERDUE = 2 * 24 * 3600_000;

const log = (text: string) => console.log(`${new Date().toISOString()} ${text}`);
const message = (error: unknown) => (error as Error).message;
const state = (await readState(statusFile)) ?? emptyState();
const findings: Finding[] = [];

// —— 备份 ——
const daily = path.join(config.dataDir, 'backup/daily');
let failure = '';
try {
  if (backupDue(await backupDays(daily), now)) {
    log(`已备份 ${await backupDatabase(config.dbPath, daily, now)}`);
    state.backupAt = Date.now();
  }
} catch (error) {
  failure = message(error);
  log(`备份失败：${failure}`);
}
if (failure || state.backupAt === null || now.getTime() - state.backupAt > OVERDUE) {
  // 刚装好、还没到备份时间的不算
  if (failure || state.backupAt !== null) findings.push({ key: 'backup', text: `数据库备份失败${failure && `：${failure}`}` });
}
if (config.backupDir) {
  try {
    await mirrorBackups(daily, config.backupDir);
    state.mirrorAt = Date.now();
  } catch (error) {
    log(`第二份备份失败：${message(error)}`);
    if (now.getTime() - (state.mirrorAt ?? 0) > OVERDUE) findings.push({ key: 'mirror', text: `备份只有本机一份：${message(error)}` });
  }
}

// —— 日志 ——
try {
  for (const name of await rotateLogs(path.join(config.dataDir, 'log'))) log(`已存档 ${name}`);
} catch (error) {
  log(`清理日志失败：${message(error)}`);
}

// —— 磁盘 ——
const { bavail, bsize } = await statfs(config.dataDir);
if (bavail * bsize < LOW_DISK) findings.push({ key: 'disk', sure: true, text: `磁盘只剩 ${Math.floor(bavail * bsize / GB)} GB，低于 20 GB 时不能开始录制` });

// —— 服务 ——
const reachable = async (url: string) => {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(5000) })).ok;
  } catch {
    return false;
  }
};
/** 网站用自签证书，这里只看通不通 */
const siteUp = () => new Promise<boolean>((resolve) => {
  const request = get({
    host: process.env.SITE_HOST, port: process.env.SITE_PORT, path: '/api/health', rejectUnauthorized: false, timeout: 5000,
  }, (response) => { response.resume(); resolve(response.statusCode === 200); });
  request.on('timeout', () => request.destroy());
  request.on('error', () => resolve(false));
});
const captionsRunning = async () => {
  if (!mac) return true;
  const { stdout } = await run('/bin/launchctl', ['print', `gui/${os.userInfo().uid}/${instance}.captions`]).catch(() => ({ stdout: '' }));
  if (stdout) return /state = running/.test(stdout);
  // 没装字幕组件的不算问题
  return access(path.join(os.homedir(), `Library/LaunchAgents/${instance}.captions.plist`)).then(() => false, () => true);
};
const [server, livekit, site, captions] = await Promise.all([
  reachable(`http://127.0.0.1:${config.port}/api/health`), reachable(config.livekitUrl), siteUp(), captionsRunning(),
]);
if (!server) findings.push({ key: 'server', text: '后端没有响应，会议不能使用' });
if (!livekit) findings.push({ key: 'livekit', text: '音视频服务没有响应，会议不能使用' });
// 后端不通时网站这一项必然也不通，不重复提醒
if (server && !site) findings.push({ key: 'site', text: '网站打不开，请检查 Tailscale 是否已连接' });
if (!captions) findings.push({ key: 'captions', text: '字幕程序没有运行，字幕和文字记录不可用' });

// —— 录制用的容器 ——
// Linux 上容器是 systemd 的服务，停了会自己拉起来，这里只看结果
const checkEgressUnit = () => run('systemctl', ['--user', 'is-active', `${instance}-egress.service`])
  .catch(() => findings.push({ key: 'egress', text: '录制和直播不可用：录制容器没有运行' }));
const checkDockerDesktop = async () => {
  const docker = (...args: string[]) => run('/opt/homebrew/bin/docker', args, {
    timeout: 60_000, env: { ...process.env, PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', DOCKER_HOST: `unix://${os.homedir()}/.docker/run/docker.sock` },
  });
  const dockerUp = () => docker('info').then(() => true, () => false);
  let ready = await dockerUp();
  if (!ready) {
    // 只在每次开机后替用户打开一次；之后要是被人为关掉，就只提醒
    const boot = (await run('/usr/sbin/sysctl', ['-n', 'kern.boottime'])).stdout.trim();
    if (state.dockerBoot !== boot) {
      state.dockerBoot = boot;
      log('Docker 没有运行，正在打开');
      await run('/usr/bin/open', ['-g', '-a', 'Docker']).catch((error) => log(`打不开 Docker：${message(error)}`));
      for (let i = 0; i < 36 && !ready; i++) {
        await new Promise((r) => setTimeout(r, 5000));
        ready = await dockerUp();
      }
    }
  }
  if (!ready) findings.push({ key: 'docker', text: '录制和直播不可用：Studio 上的 Docker 没有运行' });
  else {
    const compose = ['compose', '-p', instance, '-f', path.join(root, 'deploy/egress/compose.yaml')];
    try {
      if (!(await docker(...compose, 'ps', '--status', 'running', '-q', 'egress')).stdout.trim()) {
        log('录制容器没有运行，正在启动');
        await docker(...compose, 'up', '-d');
      }
    } catch (error) {
      log(`录制容器启动失败：${message(error)}`);
      findings.push({ key: 'egress', text: '录制和直播不可用：录制容器启动失败' });
    }
  }
};
await (mac ? checkDockerDesktop() : checkEgressUnit());

const { problems, fresh } = track(state.problems, findings, Date.now());
await writeState(statusFile, { ...state, checkedAt: Date.now(), problems });
for (const text of fresh) {
  log(`新问题：${text}`);
  // 测试环境不打扰人；Linux 服务器多半没有桌面，看主持人首页
  if (instance !== 'izoom' || !mac) continue;
  await run('/usr/bin/osascript', ['-e', 'on run a', '-e', 'display notification (item 1 of a) with title "izoom"', '-e', 'end run', text])
    .catch((error) => log(`通知没有弹出：${message(error)}`));
}
for (const old of state.problems) if (old.since && !problems.some((p) => p.key === old.key)) log(`已恢复：${old.text}`);
