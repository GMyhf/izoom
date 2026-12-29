import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  // recorder.html 只给录制组件打开，渲染录像和直播的画面
  build: { target: 'es2022', chunkSizeWarningLimit: 1200, rolldownOptions: { input: ['index.html', 'recorder.html'] } },
  server: {
    proxy: {
      '/api': 'http://127.0.0.1:3100',
      '/rtc': { target: process.env.LIVEKIT_DEV_URL ?? 'http://127.0.0.1:7880', ws: true },
    },
  },
});
