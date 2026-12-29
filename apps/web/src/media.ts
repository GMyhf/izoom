import {
  AudioPresets, LocalVideoTrack, Room, ScreenSharePresets, VideoPresets,
  type RoomOptions, type ScreenShareCaptureOptions,
} from 'livekit-client';

export interface Prefs {
  name: string;
  mic: boolean;
  cam: boolean;
  micId?: string;
  camId?: string;
  speakerId?: string;
  blur: boolean;
}

const KEY = 'izoom.prefs';

export function loadPrefs(): Prefs {
  const defaults: Prefs = { name: '', mic: true, cam: true, blur: false };
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') };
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

export function createRoom(prefs: Prefs): Room {
  const options: RoomOptions = {
    // 按画面实际显示大小订阅清晰度，看不见的不拉流；没人看的档位也不上传
    adaptiveStream: { pixelDensity: 1 },
    dynacast: true,
    audioCaptureDefaults: { deviceId: prefs.micId, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    videoCaptureDefaults: { deviceId: prefs.camId, resolution: VideoPresets.h720.resolution },
    audioOutput: prefs.speakerId ? { deviceId: prefs.speakerId } : undefined,
    publishDefaults: {
      simulcast: true,
      videoSimulcastLayers: [VideoPresets.h180, VideoPresets.h360],
      audioPreset: AudioPresets.speech,
      dtx: true,
      red: true,
      // 课件以文字为主：保清晰度、降帧率，把码率控制在上行带宽能承受的范围
      screenShareEncoding: { maxBitrate: 1_500_000, maxFramerate: 15 },
      screenShareSimulcastLayers: [ScreenSharePresets.h360fps3],
    },
  };
  return new Room(options);
}

export const screenShareOptions: ScreenShareCaptureOptions = {
  audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  systemAudio: 'include',
  selfBrowserSurface: 'exclude',
  surfaceSwitching: 'include',
  contentHint: 'detail',
  resolution: ScreenSharePresets.h1080fps15.resolution,
};

export const canShareScreen = () => typeof navigator.mediaDevices?.getDisplayMedia === 'function';
export const canPickSpeaker = () => 'setSinkId' in HTMLMediaElement.prototype;

/** 开关背景虚化；处理库较大，用到时才加载 */
export async function applyBlur(track: LocalVideoTrack, on: boolean): Promise<void> {
  if (!on) {
    if (track.getProcessor()) await track.stopProcessor();
    return;
  }
  if (track.getProcessor()) return;
  const { BackgroundProcessor, supportsBackgroundProcessors } = await import('@livekit/track-processors');
  if (!supportsBackgroundProcessors()) throw new Error('当前浏览器不支持背景虚化');
  await track.setProcessor(BackgroundProcessor({
    mode: 'background-blur',
    blurRadius: 12,
    assetPaths: { tasksVisionFileSet: '/segmenter/wasm', modelAssetPath: '/segmenter/selfie_segmenter.tflite' },
  }));
}

export function deviceErrorText(error: unknown, device: string): string {
  const name = error instanceof Error ? error.name : '';
  if (name === 'NotAllowedError') return `没有${device}权限，请在浏览器地址栏的网站设置里允许`;
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return `没有找到${device}`;
  if (name === 'NotReadableError') return `${device}被其他程序占用`;
  return `${device}打不开：${error instanceof Error ? error.message : error}`;
}
