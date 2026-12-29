import { randomBytes } from 'node:crypto';
import { remote } from './remote.ts';

/** 在目标机器上建一个临时主持人账号，测完连同会议一起删除 */
export default function setup() {
  const username = `e2e-${randomBytes(4).toString('hex')}`;
  const password = randomBytes(12).toString('hex');
  const cli = (args: string, input = '') => remote(`node --no-warnings apps/server/src/cli.ts ${args}`, input);
  cli(`add ${username} 测试主持人`, `${password}\n`);
  process.env.E2E_USER = username;
  process.env.E2E_PASSWORD = password;
  return () => { cli(`remove ${username}`); };
}
