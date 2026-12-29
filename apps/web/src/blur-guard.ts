/** 判断虚化是否跑得动。喂入每一帧的处理耗时，返回 true 表示该放弃 */
export function createBlurGuard() {
  let frame = 0;
  let average = 0;
  let verySlow = 0;
  let struggling = 0;
  return {
    /** 已经正常跑了一阵 */
    get settled() { return frame >= 12; },
    push(ms: number): boolean {
      frame++;
      // 第一帧要编译着色器，慢是正常的
      if (frame === 1) return false;
      verySlow = ms > 250 ? verySlow + 1 : 0;
      // 偶尔一帧特别慢不算数，封顶后再计入平均
      const capped = Math.min(ms, 120);
      average = frame === 2 ? capped : average * 0.85 + capped * 0.15;
      struggling = average > 45 ? struggling + 1 : 0;
      // 每帧占住页面这么久，点什么都没反应：连续两帧就停
      return verySlow >= 2 || struggling >= 11;
    },
  };
}
