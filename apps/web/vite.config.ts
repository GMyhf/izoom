import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

/** 白板库给每个字体都附带一个境外 CDN 备用地址，去掉它；字体只用自己站点上的 */
function localBoardFonts(): Plugin {
  let found = false;
  return {
    name: 'local-board-fonts',
    apply: 'build',
    transform(code, id) {
      if (!id.includes('@excalidraw/excalidraw') || !code.includes('ASSETS_FALLBACK_URL')) return;
      const result = code.replace(/\w+\.push\(new URL\(\w+,\w+\.ASSETS_FALLBACK_URL\)\),/, '');
      if (result === code) return;
      found = true;
      return { code: result, map: null };
    },
    buildEnd(error) {
      if (!error && !found) this.error('没有找到白板库的字体备用地址，升级后需要核对 localBoardFonts');
    },
  };
}

export default defineConfig({
  plugins: [react(), localBoardFonts()],
  // recorder.html 只给录制组件打开，渲染录像和直播的画面
  build: { target: 'es2022', chunkSizeWarningLimit: 1200, rolldownOptions: { input: ['index.html', 'recorder.html'] } },
  server: {
    proxy: {
      '/api': 'http://127.0.0.1:3100',
      '/rtc': { target: process.env.LIVEKIT_DEV_URL ?? 'http://127.0.0.1:7880', ws: true },
    },
  },
});
