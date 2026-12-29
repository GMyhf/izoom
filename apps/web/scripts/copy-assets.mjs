// 背景虚化用到的 wasm 随站点一起发布，不从境外 CDN 加载
import { cpSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(createRequire(import.meta.url).resolve('@livekit/track-processors'));
const wasm = path.join(path.dirname(require.resolve('@mediapipe/tasks-vision')), 'wasm');
const target = path.resolve(import.meta.dirname, '../public/segmenter/wasm');
mkdirSync(target, { recursive: true });
cpSync(wasm, target, { recursive: true });
