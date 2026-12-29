import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { openDb } from './db.ts';
import { createEncoder } from './encoder.ts';
import { createMedia } from './livekit.ts';

const config = loadConfig();
const db = openDb(config.dbPath);
const { app, program } = buildApp({
  db, media: createMedia(config), encoder: createEncoder(config.ffmpeg, (text) => app.log.warn(text)),
  dataDir: config.dataDir, uplinkMbps: config.uplinkMbps, recordingDays: config.recordingDays, logger: true,
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    await app.close();
    db.close();
    process.exit(0);
  });
}
await program.start();
await app.listen({ host: config.host, port: config.port });
