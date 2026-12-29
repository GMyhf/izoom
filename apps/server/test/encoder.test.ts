import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { pickVideoEncoder } from '../src/encoder.ts';

const dir = mkdtempSync(path.join(tmpdir(), 'izoom-encoder-'));
after(() => rmSync(dir, { recursive: true, force: true }));
/** 只会报告自己支持哪些编码器的 ffmpeg */
const ffmpeg = (...names: string[]) => {
  const file = path.join(dir, `ffmpeg-${names.join('-') || 'none'}`);
  writeFileSync(file, `#!/bin/sh\ncat <<'END'\nEncoders:\n V..... = Video\n ------\n${names.map((n) => ` V....D ${n.padEnd(20)} ${n} H.264 (codec h264)`).join('\n')}\nEND\n`);
  chmodSync(file, 0o755);
  return file;
};

test('转码：优先用视频硬件，其次 libx264；RHEL 系的 ffmpeg 只有 libopenh264', async () => {
  assert.equal(await pickVideoEncoder(ffmpeg('libx264', 'libx264rgb', 'h264_videotoolbox')), 'h264_videotoolbox');
  assert.equal(await pickVideoEncoder(ffmpeg('libopenh264', 'libx264', 'h264_nvenc')), 'libx264');
  // libx264rgb 不能当成 libx264
  assert.equal(await pickVideoEncoder(ffmpeg('libx264rgb', 'libopenh264')), 'libopenh264');
  await assert.rejects(pickVideoEncoder(ffmpeg('h264_nvenc')), /不支持/);
});
