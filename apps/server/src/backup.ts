import { createReadStream, createWriteStream } from 'node:fs';
import { access, copyFile, mkdir, readdir, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';

const NAME = /^izoom-(\d{4}-\d{2}-\d{2})\.db\.gz$/;
const KEEP_DAYS = 30;
const KEEP_MONTHS = 12;
/** 几点以后做当天的备份：这时一般没人开会 */
const HOUR = 4;

const pad = (n: number) => String(n).padStart(2, '0');
export const dayOf = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const fileOf = (day: string) => `izoom-${day}.db.gz`;

/** 目录里已有哪些天的备份，从新到旧 */
export async function backupDays(dir: string): Promise<string[]> {
  const names = await readdir(dir).catch(() => []);
  return names.flatMap((name) => NAME.exec(name)?.[1] ?? []).sort().reverse();
}

/** 今天的还没做就该做；电脑当时关着的话，开机后补上 */
export const backupDue = (days: string[], now: Date) => now.getHours() >= HOUR && !days.includes(dayOf(now));

/** 该删的：保留最近 30 份，更早的每月留最早一份，共留 12 个月 */
export function expiredDays(days: string[]): string[] {
  const sorted = [...days].sort().reverse();
  const old = sorted.slice(KEEP_DAYS);
  const firsts = new Map<string, string>();
  for (const day of old) firsts.set(day.slice(0, 7), day);
  const kept = new Set([...firsts.values()].slice(0, KEEP_MONTHS));
  return old.filter((day) => !kept.has(day));
}

async function prune(dir: string): Promise<void> {
  for (const day of expiredDays(await backupDays(dir))) await rm(path.join(dir, fileOf(day)));
}

/** 备份正在使用的数据库：复制、检查完整、压缩，全部成功才换成正式文件名 */
export async function backupDatabase(dbPath: string, dir: string, now = new Date()): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = path.join(dir, '.writing.db');
  const target = path.join(dir, fileOf(dayOf(now)));
  const clean = () => Promise.all(['', '-wal', '-shm', '-journal', '.gz'].map((end) => rm(temp + end, { force: true })));
  await clean();
  try {
    const source = new DatabaseSync(dbPath, { readOnly: true });
    try {
      await backup(source, temp);
    } finally {
      source.close();
    }
    const copy = new DatabaseSync(temp);
    try {
      // 合成单个文件，恢复时不会少带一半
      copy.exec('PRAGMA journal_mode = DELETE');
      const { integrity_check: result } = copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
      if (result !== 'ok') throw new Error(`备份的数据库不完整：${result}`);
      copy.prepare('SELECT COUNT(*) FROM users').get();
    } finally {
      copy.close();
    }
    await pipeline(createReadStream(temp), createGzip(), createWriteStream(`${temp}.gz`, { mode: 0o600 }));
    await rename(`${temp}.gz`, target);
  } finally {
    await clean();
  }
  await prune(dir);
  return target;
}

/** 把缺的备份补到另一块盘上。目录要事先建好：网络盘没挂载时不能在本机建出一个同名目录来 */
export async function mirrorBackups(dir: string, mirror: string): Promise<void> {
  await access(mirror).catch(() => { throw new Error('存放第二份备份的目录打不开，可能是网络盘没有连接'); });
  const there = new Set(await backupDays(mirror));
  const days = await backupDays(dir);
  const expired = new Set(expiredDays([...new Set([...there, ...days])]));
  for (const day of days) {
    if (there.has(day) || expired.has(day)) continue;
    const [from, to] = [path.join(dir, fileOf(day)), path.join(mirror, fileOf(day))];
    const temp = path.join(mirror, `.writing-${fileOf(day)}`);
    try {
      await copyFile(from, temp);
      if (!(await readFile(temp)).equals(await readFile(from))) throw new Error('复制到第二份位置的备份和原件不一致');
      await rename(temp, to);
    } finally {
      await rm(temp, { force: true });
    }
  }
  await prune(mirror);
}
