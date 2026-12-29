import path from 'node:path';

const root = path.resolve(import.meta.dirname, '../../..');
const mac = process.platform === 'darwin';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`缺少环境变量 ${name}，请检查 .env`);
  return value;
}

export interface Config {
  host: string;
  port: number;
  dbPath: string;
  livekitUrl: string;
  livekitKey: string;
  livekitSecret: string;
  /** 单场互动参会者上限，由上行带宽决定 */
  maxParticipants: number;
  /** 可用于会议和直播的上行带宽 */
  uplinkMbps: number;
  dataDir: string;
  ffmpeg: string;
  /** 直播转码用的编码器；没指定就在 ffmpeg 支持的里面挑 */
  videoEncoder: string | undefined;
  /** 录制组件打开的合成页面，从容器里访问 */
  recorderUrl: string;
  /** 第二份数据库备份放在哪里，最好是另一块盘或 NAS；目录要事先建好 */
  backupDir: string | undefined;
  /** 录像保留天数 */
  recordingDays: number;
  /** 字幕进程调用后端时用；没配置则不提供字幕 */
  internalKey: string | undefined;
  ollamaUrl: string;
  minutesModel: string;
}

export function loadConfig(): Config {
  const dataDir = process.env.DATA_DIR ?? path.join(root, 'data');
  return {
    host: process.env.SERVER_HOST ?? '127.0.0.1',
    port: Number(process.env.SERVER_PORT ?? 3100),
    dbPath: process.env.DB_PATH ?? path.join(dataDir, 'izoom.db'),
    livekitUrl: process.env.LIVEKIT_API_URL ?? `http://127.0.0.1:${process.env.LIVEKIT_PORT ?? 7880}`,
    livekitKey: required('LIVEKIT_API_KEY'),
    livekitSecret: required('LIVEKIT_API_SECRET'),
    maxParticipants: Number(process.env.MAX_PARTICIPANTS ?? 30),
    uplinkMbps: Number(process.env.UPLINK_MBPS ?? 80),
    dataDir,
    ffmpeg: process.env.FFMPEG ?? (mac ? '/opt/homebrew/bin/ffmpeg' : 'ffmpeg'),
    videoEncoder: process.env.VIDEO_ENCODER || undefined,
    // Linux 上录制容器直接用宿主机的网络
    recorderUrl: process.env.RECORDER_URL ?? `http://${mac ? 'host.docker.internal' : '127.0.0.1'}:${process.env.RECORDER_PORT ?? 3180}/recorder.html`,
    backupDir: process.env.BACKUP_DIR || undefined,
    recordingDays: Number(process.env.RECORDING_DAYS ?? 30),
    internalKey: process.env.INTERNAL_KEY || undefined,
    ollamaUrl: process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434',
    minutesModel: process.env.MINUTES_MODEL ?? 'deepseek-r1:14b',
  };
}
