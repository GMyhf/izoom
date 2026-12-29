// 背景虚化的 wasm 和白板字体随站点一起发布，不从境外 CDN 加载
import { cpSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const here = createRequire(import.meta.url);
const processors = createRequire(here.resolve('@livekit/track-processors'));
const copies = [
  [path.join(path.dirname(processors.resolve('@mediapipe/tasks-vision')), 'wasm'), '../public/segmenter/wasm'],
  [path.join(path.dirname(here.resolve('@excalidraw/excalidraw')), '../prod/fonts'), '../public/board/fonts'],
];
for (const [from, to] of copies) {
  const target = path.resolve(import.meta.dirname, to);
  mkdirSync(target, { recursive: true });
  cpSync(from, target, { recursive: true });
}
