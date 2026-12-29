// 部署脚本读写数据库用的几个动作。不用 sqlite3 命令：RHEL 9 自带的版本太旧，打不开我们的库
// 用法：node db.mjs live|counts|check|compact <数据库>，node db.mjs backup <数据库> <备份到>
import { existsSync } from 'node:fs';
import { backup, DatabaseSync } from 'node:sqlite';

const [action, file, target] = process.argv.slice(2);
if (!existsSync(file)) { console.error(`没有 ${file}`); process.exit(1); }
const db = new DatabaseSync(file, { readOnly: action === 'live' || action === 'counts' || action === 'backup' });
const count = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
switch (action) {
  // 正在开的会议，一行一个标题
  case 'live': for (const { title } of db.prepare(`SELECT title FROM meetings WHERE status = 'live'`).all()) console.log(title); break;
  case 'counts': console.log(`账号 ${count('users')}，会议 ${count('meetings')}，文字稿 ${count('transcript')} 句，录像 ${count('recordings')}`); break;
  case 'check': if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') process.exitCode = 1; break;
  // 把还没合并的写入并进主文件，之后只搬这一个文件就行
  case 'compact': db.exec('PRAGMA journal_mode = DELETE'); break;
  case 'backup': await backup(db, target); break;
  default: console.error('不认识的动作'); process.exitCode = 1;
}
db.close();
