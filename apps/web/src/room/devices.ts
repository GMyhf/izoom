import { useEffect, useState } from 'react';

/** 某类设备的列表，插拔后自动更新；deps 变化时（如刚拿到权限）重新读取名称 */
export function useDevices(kind: MediaDeviceKind, refresh: unknown = null): MediaDeviceInfo[] {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  useEffect(() => {
    const media = navigator.mediaDevices;
    if (!media) return;
    let stale = false;
    const update = () => media.enumerateDevices().then(
      (all) => { if (!stale) setDevices(all.filter((d) => d.kind === kind && d.deviceId)); },
      () => {},
    );
    update();
    media.addEventListener('devicechange', update);
    return () => {
      stale = true;
      media.removeEventListener('devicechange', update);
    };
  }, [kind, refresh]);
  return devices;
}

/** 麦克风音量 0–1 */
export function useMicLevel(track: MediaStreamTrack | undefined): number {
  const [level, setLevel] = useState(0);
  useEffect(() => {
    if (!track) return setLevel(0);
    const context = new AudioContext();
    const analyser = context.createAnalyser();
    analyser.fftSize = 512;
    context.createMediaStreamSource(new MediaStream([track])).connect(analyser);
    // 有的浏览器要等用户操作过才允许启动音频
    const resume = () => void context.resume();
    addEventListener('pointerdown', resume);
    const samples = new Float32Array(analyser.fftSize);
    const timer = setInterval(() => {
      analyser.getFloatTimeDomainData(samples);
      const rms = Math.sqrt(samples.reduce((sum, x) => sum + x * x, 0) / samples.length);
      setLevel(Math.min(1, rms * 6));
    }, 100);
    return () => {
      clearInterval(timer);
      removeEventListener('pointerdown', resume);
      void context.close();
    };
  }, [track]);
  return level;
}
