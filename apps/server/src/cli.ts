/** 账号管理。用法：node src/cli.ts add <用户名> <显示名称> | passwd <用户名> | remove <用户名> | list
 *  密码从终端输入，不出现在命令行参数和 shell 历史里。 */
import { rmSync } from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { createUser, setPassword } from './auth.ts';
import { openDb } from './db.ts';
import { HttpError } from './errors.ts';

const dbPath = process.env.DB_PATH ?? path.resolve(import.meta.dirname, '../../../data/izoom.db');
const db = openDb(dbPath);

async function readPassword(): Promise<string> {
  if (!process.stdin.isTTY) {
    for await (const line of createInterface({ input: process.stdin })) return line;
    return '';
  }
  const ask = (prompt: string) => new Promise<string>((resolve, reject) => {
    process.stdout.write(prompt);
    let value = '';
    process.stdin.setRawMode(true).resume().setEncoding('utf8');
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\u0003') { process.stdin.setRawMode(false); reject(new HttpError(400, 'cancelled', '已取消')); return; }
        if (ch === '\r' || ch === '\n') {
          process.stdin.off('data', onData).setRawMode(false).pause();
          process.stdout.write('\n');
          resolve(value);
          return;
        }
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
    };
    process.stdin.on('data', onData);
  });
  const first = await ask('密码（至少 10 位，输入时不显示）：');
  if (first !== (await ask('再输一次：'))) throw new HttpError(400, 'mismatch', '两次输入不一致');
  return first;
}

const [command, username, displayName] = process.argv.slice(2);
try {
  if (command === 'add' && username) {
    const user = await createUser(db, username, displayName ?? username, await readPassword());
    console.log(`已创建账号 ${user.username}（${user.displayName}）`);
  } else if (command === 'passwd' && username) {
    const row = db.prepare('SELECT id FROM users WHERE username = ?').get(username) as { id: string } | undefined;
    if (!row) throw new HttpError(404, 'not-found', '没有这个用户');
    await setPassword(db, row.id, await readPassword());
    console.log('密码已更新，原有登录已全部失效');
  } else if (command === 'remove' && username) {
    const row = db.prepare('SELECT id FROM users WHERE username = ?').get(username) as { id: string } | undefined;
    if (!row) throw new HttpError(404, 'not-found', '没有这个用户');
    const recordings = db.prepare('SELECT id FROM recordings WHERE host_user_id = ?').all(row.id) as { id: string }[];
    db.exec('BEGIN');
    db.prepare('DELETE FROM recordings WHERE host_user_id = ?').run(row.id);
    db.prepare('UPDATE participants SET user_id = NULL WHERE user_id = ?').run(row.id);
    const { changes } = db.prepare('DELETE FROM meetings WHERE host_user_id = ?').run(row.id);
    db.prepare('DELETE FROM users WHERE id = ?').run(row.id);
    db.exec('COMMIT');
    for (const { id } of recordings) rmSync(path.join(path.dirname(dbPath), 'recordings', `${id}.mp4`), { force: true });
    console.log(`已删除账号 ${username} 和名下 ${changes} 场会议、${recordings.length} 个录像`);
  } else if (command === 'list') {
    for (const row of db.prepare('SELECT username, display_name FROM users ORDER BY created_at').all()) {
      console.log(`${row.username}\t${row.display_name}`);
    }
  } else {
    console.log('用法：cli.ts add <用户名> [显示名称] | passwd <用户名> | remove <用户名> | list');
    process.exitCode = 1;
  }
} catch (error) {
  if (!(error instanceof HttpError)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
db.close();
