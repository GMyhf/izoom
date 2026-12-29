import { createBlurGuard } from './blur-guard.ts';
import type { SaverSetting } from './load-guard.ts';
import {
  AudioPresets, LocalVideoTrack, RemoteVideoTrack, Room, RoomEvent, ScreenSharePresets, VideoPresets,
  type RoomOptions, type ScreenShareCaptureOptions, type TrackPublishOptions,
} from 'livekit-client';

export interface Prefs {
  name: string;
  mic: boolean;
  cam: boolean;
  micId?: string;
  camId?: string;
  speakerId?: string;
  blur: boolean;
  /** 是否在画面上显示字幕 */
  captions: boolean;
  /** 省电模式 */
  saver: SaverSetting;
}

const KEY = 'izoom.prefs';
/** 虚化从开始加载到确认跑得动之间存在的标记 */
const BLUR_TRIAL = 'izoom.blur-trial';

export function loadPrefs(): Prefs {
  const defaults: Prefs = { name: '', mic: true, cam: true, blur: false, captions: true, saver: 'auto' };
  try {
    const prefs: Prefs = { ...defaults, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') };
    // 上次开虚化时页面没走完就没了，多半是卡死后被强行关掉：别再自动打开
    if (prefs.blur && localStorage.getItem(BLUR_TRIAL)) prefs.blur = false;
    localStorage.removeItem(BLUR_TRIAL);
    return prefs;
  } catch {
    return defaults;
  }
}

export function savePrefs(prefs: Prefs): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(prefs));
  } catch {
    // 隐私模式下可能写不进去，不影响开会
  }
}

export function createRoom(prefs: Prefs, saving: boolean): Room {
  const options: RoomOptions = {
    // 按画面实际显示大小订阅清晰度，看不见的不拉流；没人看的档位也不上传
    adaptiveStream: { pixelDensity: 1 },
    dynacast: true,
    audioCaptureDefaults: { deviceId: prefs.micId, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    videoCaptureDefaults: { deviceId: prefs.camId, resolution: saving ? { ...VideoPresets.h360.resolution, frameRate: 15 } : VideoPresets.h720.resolution },
    audioOutput: prefs.speakerId ? { deviceId: prefs.speakerId } : undefined,
    publishDefaults: {
      simulcast: !saving,
      videoSimulcastLayers: [VideoPresets.h180, VideoPresets.h360],
      audioPreset: AudioPresets.speech,
      dtx: true,
      red: true,
      // 课件以文字为主：保清晰度、降帧率，把码率控制在上行带宽能承受的范围
      screenShareEncoding: { maxBitrate: 1_500_000, maxFramerate: 15 },
      screenShareSimulcastLayers: [ScreenSharePresets.h360fps3],
    },
  };
  const room = new Room(options);
  // 从没显示过的画面（比如在画廊的下一页），LiveKit 会当成看得见，一直收着。
  // 等一会儿让格子先挂上画面，再让它按实际情况重新判断一次
  room.on(RoomEvent.TrackSubscribed, (track) => {
    if (track instanceof RemoteVideoTrack) setTimeout(() => track.setStreamState(track.streamState), 1000);
  });
  return room;
}

export const screenShareOptions: ScreenShareCaptureOptions = {
  audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  systemAudio: 'include',
  selfBrowserSurface: 'exclude',
  surfaceSwitching: 'include',
  contentHint: 'detail',
  resolution: ScreenSharePresets.h1080fps15.resolution,
};

/** 省电时共享的画面仍是 1080p，保证文字清楚，只降帧率 */
export const saverShareCapture: ScreenShareCaptureOptions = { ...screenShareOptions, resolution: { width: 1920, height: 1080, frameRate: 5 } };
export const saverSharePublish: TrackPublishOptions = { simulcast: false, screenShareEncoding: { maxBitrate: 1_000_000, maxFramerate: 5 } };

export const canShareScreen = () => typeof navigator.mediaDevices?.getDisplayMedia === 'function';
export const canPickSpeaker = () => 'setSinkId' in HTMLMediaElement.prototype;

/** 太慢而自动关掉虚化时触发 */
export const blurEvents = new EventTarget();
export const BLUR_TOO_SLOW = '这台电脑带不动背景虚化，已自动关闭';

const blurWanted = new WeakMap<LocalVideoTrack, boolean>();

/** 开关背景虚化；处理库较大，用到时才加载 */
export async function applyBlur(track: LocalVideoTrack, on: boolean): Promise<void> {
  blurWanted.set(track, on);
  if (!on) {
    if (track.getProcessor()) await track.stopProcessor();
    return;
  }
  if (track.getProcessor()) return;
  const mark = (pending: boolean) => {
    try {
      if (pending) localStorage.setItem(BLUR_TRIAL, '1');
      else localStorage.removeItem(BLUR_TRIAL);
    } catch {
      // 隐私模式下写不进去，只是少一层保护
    }
  };
  mark(true);
  try {
    const { BackgroundProcessor, supportsBackgroundProcessors } = await import('@livekit/track-processors');
    if (!supportsBackgroundProcessors()) throw new Error('当前浏览器不支持背景虚化');
    // 加载期间可能已经取消了
    if (!blurWanted.get(track)) return mark(false);
    const guard = createBlurGuard();
    let stopped = false;
    await track.setProcessor(BackgroundProcessor({
      mode: 'background-blur',
      blurRadius: 12,
      maxFps: 20,
      assetPaths: { tasksVisionFileSet: '/segmenter/wasm', modelAssetPath: '/segmenter/selfie_segmenter.tflite' },
      onFrameProcessed: ({ processingTimeMs }) => {
        if (stopped) return;
        const giveUp = guard.push(processingTimeMs);
        if (guard.settled && !giveUp) mark(false);
        if (!giveUp) return;
        stopped = true;
        blurWanted.set(track, false);
        mark(false);
        void track.stopProcessor().catch(() => {});
        blurEvents.dispatchEvent(new Event('too-slow'));
      },
    }));
    // 加载模型期间取消的
    if (!blurWanted.get(track)) {
      mark(false);
      if (track.getProcessor()) await track.stopProcessor();
    }
  } catch (error) {
    mark(false);
    throw error;
  }
}

export function deviceErrorText(error: unknown, device: string): string {
  const name = error instanceof Error ? error.name : '';
  if (name === 'NotAllowedError') return `没有${device}权限，请在浏览器地址栏的网站设置里允许`;
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return `没有找到${device}`;
  if (name === 'NotReadableError') return `${device}被其他程序占用`;
  return `${device}打不开：${error instanceof Error ? error.message : error}`;
}
