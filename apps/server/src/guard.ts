import { createReadStream, createWriteStream } from 'node:fs';
import { readdir, readFile, rename, rm, stat, truncate, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import type { SystemStatus } from '@izoom/shared';

/** 值守程序每次运行后留下的结果；后端读它，在首页提醒主持人 */
export interface GuardState {
  checkedAt: number;
  /** 正在发生的问题。seen 是第一次见到的时间；since 为空表示还没确认 */
  problems: { key: string; text: string; seen: number; since: number | null }[];
  /** 最近一次成功备份的时间 */
  backupAt: number | null;
  mirrorAt: number | null;
  /** 这次开机后已经替用户打开过 Docker */
  dockerBoot: string | null;
}
export interface Finding {
  key: string;
  text: string;
  /** 不必等下一次确认 */
  sure?: boolean;
}

const EMPTY: GuardState = { checkedAt: 0, problems: [], backupAt: null, mirrorAt: null, dockerBoot: null };
/** 隔了这么久还在才算数：连着重启两次时，服务可能两次都正在启动 */
const CONFIRM = 2 * 60_000;
/** 超过这么久没有运行，说明值守程序自己出了问题 */
const STALE = 20 * 60_000;

export async function readState(file: string): Promise<GuardState | null> {
  try {
    return { ...EMPTY, ...JSON.parse(await readFile(file, 'utf8')) };
  } catch {
    return null;
  }
}
export async function writeState(file: string, state: GuardState): Promise<void> {
  await writeFile(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 });
  await rename(`${file}.tmp`, file);
}
export const emptyState = (): GuardState => ({ ...EMPTY });

/** 合并这次发现的问题；返回新出现、需要通知的 */
export function track(old: GuardState['problems'], findings: Finding[], now: number): { problems: GuardState['problems']; fresh: string[] } {
  const fresh: string[] = [];
  const problems = findings.map(({ key, text, sure }) => {
    const before = old.find((p) => p.key === key);
    const seen = before?.seen ?? now;
    const since = before?.since ?? (sure || now - seen >= CONFIRM ? now : null);
    if (since !== null && !before?.since) fresh.push(text);
    return { key, text, seen, since };
  });
  return { problems, fresh };
}

/** 给主持人看的状态。没有状态文件（例如在开发机上）时不提醒 */
export function describe(state: GuardState | null, now: number): SystemStatus {
  if (!state) return { problems: [], backupAt: null };
  const problems = now - state.checkedAt > STALE
    ? ['自动检查已经停止，备份和故障提醒都不会再工作']
    : state.problems.filter((p) => p.since !== null).map((p) => p.text);
  return { problems, backupAt: state.backupAt };
}

/** 日志超过上限就压缩存档并清空，留最近几份。服务一直以追加方式写同一个文件，所以是清空而不是换文件 */
export async function rotateLogs(dir: string, limit = 20 * 1024 ** 2, keep = 5): Promise<string[]> {
  const rotated: string[] = [];
  for (const name of (await readdir(dir)).filter((n) => n.endsWith('.log'))) {
    const file = path.join(dir, name);
    if ((await stat(file)).size <= limit) continue;
    await rm(`${file}.${keep}.gz`, { force: true });
    for (let i = keep - 1; i >= 1; i--) await rename(`${file}.${i}.gz`, `${file}.${i + 1}.gz`).catch(() => {});
    await pipeline(createReadStream(file), createGzip(), createWriteStream(`${file}.1.gz`, { mode: 0o600 }));
    await truncate(file);
    rotated.push(name);
  }
  return rotated;
}
