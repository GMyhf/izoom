import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { cleanName, LIMITS, type User } from '@izoom/shared';
import type { Db } from './db.ts';
import { HttpError } from './errors.ts';

const scryptAsync = promisify(scrypt) as (
  password: string, salt: Buffer, keylen: number, opts: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>;
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
export const SESSION_MS = 30 * 24 * 3600_000;

export const newId = () => randomBytes(12).toString('base64url');
export const newSecret = () => randomBytes(32).toString('base64url');
export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(password.normalize('NFKC'), salt, 32, SCRYPT);
  return `${salt.toString('base64')}:${key.toString('base64')}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt, key] = stored.split(':').map((part) => Buffer.from(part, 'base64'));
  const actual = await scryptAsync(password.normalize('NFKC'), salt, 32, SCRYPT);
  return timingSafeEqual(actual, key);
}

// 用户不存在时也做一次同样耗时的校验，避免通过响应时间探测用户名
const DUMMY_HASH = await hashPassword(newSecret());

interface UserRow { id: string; username: string; display_name: string; password_hash: string }
const toUser = (row: UserRow): User => ({ id: row.id, username: row.username, displayName: row.display_name });

function checkPassword(password: string): void {
  if (password.length < LIMITS.password) {
    throw new HttpError(400, 'weak-password', `密码至少 ${LIMITS.password} 位`);
  }
}

export async function createUser(db: Db, username: string, displayName: string, password: string): Promise<User> {
  if (!/^[a-z0-9_.-]{2,32}$/i.test(username)) {
    throw new HttpError(400, 'bad-username', '用户名只能用字母、数字和 _.-，长度 2–32');
  }
  const name = cleanName(displayName);
  if (!name) throw new HttpError(400, 'bad-name', '请填写显示名称');
  checkPassword(password);
  const id = newId();
  const hash = await hashPassword(password);
  try {
    db.prepare('INSERT INTO users (id, username, display_name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)').run(id, username, name, hash, Date.now());
  } catch (error) {
    if (String(error).includes('UNIQUE')) throw new HttpError(409, 'user-exists', '用户名已存在');
    throw error;
  }
  return { id, username, displayName: name };
}

export async function verifyLogin(db: Db, username: string, password: string): Promise<User | null> {
  const row = db.prepare('SELECT * FROM users WHERE username = ?').get(username) as UserRow | undefined;
  const ok = await verifyPassword(password, row?.password_hash ?? DUMMY_HASH);
  return row && ok ? toUser(row) : null;
}

/** 修改密码并让该用户的所有登录失效 */
export async function setPassword(db: Db, userId: string, password: string): Promise<void> {
  checkPassword(password);
  const hash = await hashPassword(password);
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, userId);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
}

export function createSession(db: Db, userId: string): string {
  const token = newSecret();
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(sha256(token), userId, Date.now() + SESSION_MS);
  return token;
}

export function deleteSession(db: Db, token: string): void {
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
}

export function sessionUser(db: Db, token: string | undefined): User | null {
  if (!token) return null;
  const row = db
    .prepare('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?')
    .get(sha256(token), Date.now()) as UserRow | undefined;
  return row ? toUser(row) : null;
}
