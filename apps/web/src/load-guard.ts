/** 省电模式的判断：电脑是不是一直吃力 */

export type SaverSetting = 'auto' | 'on' | 'off';

export interface LoadSample {
  /** 浏览器因为 CPU 不够而降低了编码画质 */
  cpuLimited: boolean;
  /** 页面主线程这段时间里最长的一次停顿（毫秒） */
  lagMs: number;
}

const WINDOW = 5;
const NEEDED = 4;
const LAG = 400;

/** 每隔几秒喂一次采样；最近 5 次里有 4 次吃力就返回 true。偶尔卡一下不算 */
export function createLoadGuard() {
  let recent: boolean[] = [];
  return {
    push({ cpuLimited, lagMs }: LoadSample): boolean {
      recent = [...recent, cpuLimited || lagMs > LAG].slice(-WINDOW);
      return recent.filter(Boolean).length >= NEEDED;
    },
    reset() { recent = []; },
  };
}

/** 双核四线程及以下的电脑，开视频会议本身就会占满；手机有专门的编码芯片，不按这个算 */
export function isWeakHardware({ hardwareConcurrency = 8, userAgent = '' }: { hardwareConcurrency?: number; userAgent?: string }): boolean {
  return hardwareConcurrency <= 4 && !/Android|iPhone|iPad|Mobile/i.test(userAgent);
}

export function shouldSave(setting: SaverSetting, weak: boolean, strained: boolean): boolean {
  return setting === 'on' || (setting === 'auto' && (weak || strained));
}
