import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import { createUser } from '../src/auth.ts';
import { backupDatabase, backupDays, backupDue, expiredDays, mirrorBackups } from '../src/backup.ts';
import { openDb } from '../src/db.ts';
import { describe, emptyState, readState, rotateLogs, track, writeState, type Finding } from '../src/guard.ts';

const base = mkdtempSync(path.join(tmpdir(), 'izoom-guard-'));
after(() => rmSync(base, { recursive: true, force: true }));
let n = 0;
const folder = () => { const dir = path.join(base, String(++n)); mkdirSync(dir); return dir; };

test('备份：后端正在读写时也完整，能直接打开，权限只限本人', async () => {
  const dir = folder();
  const file = path.join(dir, 'izoom.db');
  const db = openDb(file);
  await createUser(db, 'teacher', '王老师', 'correct horse battery');
  // 刚写入、还留在 -wal 里的内容也要备份到
  assert.ok(statSync(`${file}-wal`).size > 0);
  const out = path.join(dir, 'daily');
  const made = await backupDatabase(file, out, new Date(2026, 11, 29, 4));
  assert.equal(path.basename(made), 'izoom-2026-12-29.db.gz');
  assert.equal(statSync(made).mode & 0o777, 0o600);
  // 不留半成品
  assert.deepEqual(readdirSync(out), ['izoom-2026-12-29.db.gz']);
  db.prepare('DELETE FROM users').run();
  db.close();

  const restored = path.join(dir, 'restored.db');
  writeFileSync(restored, gunzipSync(readFileSync(made)));
  const copy = openDb(restored);
  assert.equal((copy.prepare('SELECT display_name FROM users').get() as { display_name: string }).display_name, '王老师');
  copy.close();
});

test('备份：数据库读不了就报错，不留下看起来正常的文件', async () => {
  const dir = folder();
  writeFileSync(path.join(dir, 'bad.db'), 'x'.repeat(9000));
  await assert.rejects(backupDatabase(path.join(dir, 'bad.db'), path.join(dir, 'daily')));
  await assert.rejects(backupDatabase(path.join(dir, 'none.db'), path.join(dir, 'daily')));
  new DatabaseSync(path.join(dir, 'empty.db')).close();
  await assert.rejects(backupDatabase(path.join(dir, 'empty.db'), path.join(dir, 'daily')));
  assert.deepEqual(readdirSync(path.join(dir, 'daily')), []);
});

test('备份时间：每天凌晨四点后一次，错过了就补', () => {
  const at = (day: number, hour: number) => new Date(2026, 11, day, hour);
  assert.equal(backupDue([], at(29, 3)), false);
  assert.equal(backupDue(['2026-12-28'], at(29, 4)), true);
  assert.equal(backupDue(['2026-12-29', '2026-12-28'], at(29, 5)), false);
  assert.equal(backupDue(['2026-12-20'], at(29, 22)), true);
});

test('备份保留：最近 30 份全留，更早的每月一份，最多再留 12 个月', () => {
  const days = Array.from({ length: 800 }, (_, i) => new Date(Date.UTC(2026, 11, 31 - i)).toISOString().slice(0, 10));
  const expired = new Set(expiredDays(days));
  const kept = days.filter((d) => !expired.has(d));
  assert.equal(kept.length, 42);
  assert.deepEqual(kept.slice(0, 30), days.slice(0, 30));
  assert.deepEqual(kept.slice(30, 32), ['2026-12-01', '2026-11-01']);
  // 每天清理一次，结果和一次清理到底一样：月初那份不会在变旧途中被删掉
  let rolling: string[] = [];
  for (const day of [...days].reverse()) {
    rolling = [day, ...rolling];
    const gone = new Set(expiredDays(rolling));
    rolling = rolling.filter((d) => !gone.has(d));
  }
  assert.deepEqual(rolling.slice(30, 34).map((d) => d.slice(8)), ['01', '01', '01', '01']);
  assert.equal(rolling.length, 42);
});

test('第二份备份：补齐缺的几天；目录不存在时报错，不会自己建一个', async () => {
  const [dir, mirror] = [folder(), folder()];
  for (const day of ['27', '28', '29']) writeFileSync(path.join(dir, `izoom-2026-12-${day}.db.gz`), day);
  writeFileSync(path.join(mirror, 'izoom-2026-12-27.db.gz'), '27');
  writeFileSync(path.join(mirror, '别人的文件.txt'), 'x');
  await mirrorBackups(dir, mirror);
  assert.deepEqual(await backupDays(mirror), ['2026-12-29', '2026-12-28', '2026-12-27']);
  assert.ok(readdirSync(mirror).includes('别人的文件.txt'));
  await assert.rejects(mirrorBackups(dir, path.join(base, '没挂载')), /网络盘没有连接/);
});

test('日志：超过上限就压缩清空，正在写的程序接着写，只留最近几份', async () => {
  const dir = folder();
  const file = path.join(dir, 'server.log');
  const fd = openSync(file, 'a');
  writeFileSync(path.join(dir, 'small.log'), 'x');
  for (const round of ['一', '二', '三', '四']) {
    writeSync(fd, `第${round}轮`.repeat(100));
    assert.deepEqual(await rotateLogs(dir, 500, 3), ['server.log']);
  }
  writeSync(fd, '之后');
  assert.equal(readFileSync(file, 'utf8'), '之后');
  assert.deepEqual(readdirSync(dir).sort(), ['server.log', 'server.log.1.gz', 'server.log.2.gz', 'server.log.3.gz', 'small.log']);
  assert.match(gunzipSync(readFileSync(`${file}.1.gz`)).toString(), /^第四轮/);
  assert.match(gunzipSync(readFileSync(`${file}.3.gz`)).toString(), /^第二轮/);
});

test('故障提醒：隔一阵还在才算数，只通知一次，恢复后撤下', () => {
  const minute = 60_000;
  const down: Finding = { key: 'docker', text: '录制不可用' };
  const disk: Finding = { key: 'disk', text: '磁盘不足', sure: true };
  const first = track([], [down, disk], minute);
  assert.deepEqual(first.fresh, ['磁盘不足']);
  const state = { ...emptyState(), checkedAt: minute, backupAt: 50, problems: first.problems };
  assert.deepEqual(describe(state, 2 * minute), { problems: ['磁盘不足'], backupAt: 50 });
  // 几秒内连着重启两次，不算故障
  const again = track(first.problems, [down, disk], minute + 3000);
  assert.deepEqual(again.fresh, []);
  const later = track(again.problems, [down, disk], 6 * minute);
  assert.deepEqual(later.fresh, ['录制不可用']);
  assert.deepEqual(track(later.problems, [down, disk], 11 * minute).fresh, []);
  assert.deepEqual(track(later.problems, [], 11 * minute).problems, []);
  // 中途好过一次就重新计
  assert.equal(track(track(first.problems, [], 5 * minute).problems, [down], 6 * minute).problems[0].since, null);
  // 值守程序自己停了也要说
  assert.match(describe(state, 31 * minute).problems[0], /自动检查已经停止/);
  assert.deepEqual(describe(null, 0), { problems: [], backupAt: null });
});

test('状态文件：写坏了当作没有，不影响下一次', async () => {
  const file = path.join(folder(), 'status.json');
  assert.equal(await readState(file), null);
  await writeState(file, { ...emptyState(), checkedAt: 7 });
  assert.equal((await readState(file))?.checkedAt, 7);
  appendFileSync(file, '坏');
  assert.equal(await readState(file), null);
});
