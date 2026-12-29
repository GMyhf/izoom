import { execFile, spawn } from 'node:child_process';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

export interface LiveProcess { stop(): void; readonly exited: boolean }

export interface Encoder {
  /** 把合成画面的直播切片转成观众用的两档；输出 540p.m3u8 和 360p.m3u8 */
  startLive(playlist: string, outDir: string): Promise<LiveProcess>;
  /** 把切片无损拼成 MP4，截到 seconds 为止 */
  concat(segments: string[], seconds: number, output: string): Promise<void>;
}

/** 按先后挑第一个可用的。Mac 用视频硬件；RHEL 系自带的 ffmpeg 没有 libx264，只有 libopenh264 */
const PREFERRED = ['h264_videotoolbox', 'libx264', 'libopenh264'];
/** 软件编码器要另外指定快慢，否则默认档位太费 CPU */
const EXTRA: Record<string, string[]> = { libx264: ['-preset', 'veryfast'] };

export async function pickVideoEncoder(ffmpeg: string): Promise<string> {
  const { stdout } = await promisify(execFile)(ffmpeg, ['-hide_banner', '-encoders']);
  const found = PREFERRED.find((name) => new RegExp(`^ V\\S+ ${name} `, 'm').test(stdout));
  if (!found) throw new Error(`${ffmpeg} 不支持 ${PREFERRED.join('、')} 中的任何一个`);
  return found;
}

export function createEncoder(ffmpeg: string, videoEncoder: string | undefined, log: (text: string) => void): Encoder {
  let picked = videoEncoder;
  const run = (args: string[]) => {
    const child = spawn(ffmpeg, ['-hide_banner', '-nostdin', '-loglevel', 'error', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    let tail = '';
    child.stderr.on('data', (data) => { tail = (tail + data).slice(-2000); });
    const done = new Promise<number | null>((resolve) => {
      child.on('error', (error) => { tail += error.message; resolve(-1); });
      child.on('close', resolve);
    });
    return { child, done, tail: () => tail.trim() };
  };

  return {
    async startLive(playlist, outDir) {
      await mkdir(outDir, { recursive: true });
      picked ??= await pickVideoEncoder(ffmpeg);
      const { child, done, tail } = run([
        '-live_start_index', '-2', '-i', playlist,
        // 360p 降到每秒 15 帧，把有限的码率留给清晰度
        '-filter_complex', '[0:v]split=2[a][b];[a]scale=-2:540[v1];[b]fps=15,scale=-2:360[v2]',
        '-map', '[v1]', '-map', '0:a', '-map', '[v2]', '-map', '0:a',
        '-c:v', picked, ...(EXTRA[picked] ?? []), '-profile:v', 'main', '-force_key_frames', 'expr:gte(t,n_forced*2)',
        '-b:v:0', '420k', '-maxrate:v:0', '500k', '-bufsize:v:0', '1000k',
        '-b:v:1', '240k', '-maxrate:v:1', '290k', '-bufsize:v:1', '580k',
        '-c:a', 'aac', '-b:a', '48k', '-ac', '1',
        '-f', 'hls', '-hls_time', '2', '-hls_list_size', '8', '-hls_delete_threshold', '6',
        '-hls_flags', 'delete_segments+independent_segments+temp_file+omit_endlist',
        '-hls_segment_filename', path.join(outDir, '%v_%05d.ts'),
        '-var_stream_map', 'v:0,a:0,name:540p v:1,a:1,name:360p', path.join(outDir, '%v.m3u8'),
      ]);
      let exited = false;
      let stopped = false;
      void done.then((code) => {
        exited = true;
        if (!stopped && code !== 0) log(`直播转码退出（${code}）：${tail()}`);
      });
      return {
        get exited() { return exited; },
        stop() { stopped = true; child.kill('SIGKILL'); },
      };
    },

    async concat(segments, seconds, output) {
      const list = `${output}.txt`;
      const part = `${output}.part`;
      await writeFile(list, segments.map((file) => `file '${file.replaceAll("'", "'\\''")}'\n`).join(''));
      try {
        const { done, tail } = run([
          '-y', '-f', 'concat', '-safe', '0', '-i', list, '-t', seconds.toFixed(3),
          '-c', 'copy', '-bsf:a', 'aac_adtstoasc', '-movflags', '+faststart', '-f', 'mp4', part,
        ]);
        const code = await done;
        if (code !== 0) throw new Error(`拼接录像失败（${code}）：${tail()}`);
        await rename(part, output);
      } finally {
        await Promise.all([rm(list, { force: true }), rm(part, { force: true })]);
      }
    },
  };
}
