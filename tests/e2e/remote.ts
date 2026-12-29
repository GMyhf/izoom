import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

/** 在部署所在的机器上、项目目录里执行命令。IZOOM_HOST=local 表示测试就在那台机器上跑 */
const host = process.env.IZOOM_HOST ?? 'macstudio';
const wrap = (command: string) => `export PATH=/opt/homebrew/bin:$PATH; cd ~/${process.env.IZOOM_DIR ?? 'izoom-test'} && ${command}`;
const args = (command: string): [string, string[]] =>
  host === 'local' ? ['bash', ['-c', wrap(command)]] : ['ssh', ['-o', 'BatchMode=yes', host, wrap(command)]];

export const remote = (command: string, input = ''): string => execFileSync(...args(command), { input, encoding: 'utf8' });
export const remoteAsync = async (command: string): Promise<string> => (await promisify(execFile)(...args(command))).stdout;
