import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { openDb } from './db.ts';
import { createEncoder } from './encoder.ts';
import { createOllama } from './llm.ts';
import { createMedia } from './livekit.ts';

const config = loadConfig();
const db = openDb(config.dbPath);
const { app, program, minutes } = buildApp({
  db, media: createMedia(config), encoder: createEncoder(config.ffmpeg, config.videoEncoder, (text) => app.log.warn(text)),
  dataDir: config.dataDir, uplinkMbps: config.uplinkMbps, maxParticipants: config.maxParticipants, recordingDays: config.recordingDays, logger: true,
  llm: createOllama(config.ollamaUrl, config.minutesModel), internalKey: config.internalKey,
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    await app.close();
    db.close();
    process.exit(0);
  });
}
await program.start();
minutes.start();
await app.listen({ host: config.host, port: config.port });
