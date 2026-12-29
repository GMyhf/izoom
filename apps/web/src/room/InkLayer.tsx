import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { INK_COLORS, isManager } from '@izoom/shared';
import { errorText } from '../api.ts';
import { useMeeting } from './context.ts';

const COLOR_NAMES = ['红色', '黄色', '绿色', '蓝色'];
const SEND_INTERVAL = 60;

/** 画面在容器里实际占据的区域：共享画面按比例缩放，四周可能留黑边 */
function contentRect(video: HTMLVideoElement | null, width: number, height: number) {
  const ratio = video?.videoWidth ? video.videoWidth / video.videoHeight : width / height;
  const w = Math.min(width, height * ratio);
  const h = w / ratio;
  return { x: (width - w) / 2, y: (height - h) / 2, w, h };
}

/** 盖在共享画面上的批注。坐标按画面比例保存，各人窗口大小不同也能对上 */
export function InkLayer({ share, mine, toolbar }: { share: string; mine: boolean; toolbar: boolean }) {
  const { link, state, send } = useMeeting();
  const canvas = useRef<HTMLCanvasElement>(null);
  const [active, setActive] = useState(false);
  const [color, setColor] = useState(0);
  const [error, setError] = useState('');
  const stroke = useRef<{ id: string; pending: number[] } | null>(null);
  const redraw = useRef(() => {});
  const allowed = !!state && (state.self.draw || mine);
  const drawing = active && allowed && toolbar;

  useEffect(() => {
    const element = canvas.current!;
    const video = element.parentElement!.querySelector('video');
    let frame = 0;
    const draw = () => {
      frame = 0;
      const { clientWidth: width, clientHeight: height } = element;
      const scale = devicePixelRatio;
      if (element.width !== Math.round(width * scale) || element.height !== Math.round(height * scale)) {
        element.width = Math.round(width * scale);
        element.height = Math.round(height * scale);
      }
      const context = element.getContext('2d')!;
      context.setTransform(scale, 0, 0, scale, 0, 0);
      context.clearRect(0, 0, width, height);
      if (link.ink.share !== share) return;
      const rect = contentRect(video, width, height);
      context.lineWidth = Math.max(2, rect.w / 320);
      context.lineCap = context.lineJoin = 'round';
      for (const { points, color: c } of link.ink.strokes.values()) {
        context.strokeStyle = INK_COLORS[c];
        context.beginPath();
        for (let i = 0; i < points.length; i += 2) context.lineTo(rect.x + points[i] * rect.w, rect.y + points[i + 1] * rect.h);
        // 只有一个点时也画出来
        if (points.length === 2) context.lineTo(rect.x + points[0] * rect.w + 0.1, rect.y + points[1] * rect.h);
        context.stroke();
      }
    };
    redraw.current = () => { frame ||= requestAnimationFrame(draw); };
    const observer = new ResizeObserver(() => redraw.current());
    observer.observe(element);
    video?.addEventListener('resize', redraw.current);
    const off = link.onEvent((event) => { if (event.type === 'ink' || event.type === 'ink-remove') redraw.current(); });
    redraw.current();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      video?.removeEventListener('resize', redraw.current);
      off();
    };
  }, [link, share]);

  useEffect(() => {
    if (!error) return;
    const timer = setTimeout(() => setError(''), 4000);
    return () => clearTimeout(timer);
  }, [error]);

  const flush = () => {
    const current = stroke.current;
    if (!current?.pending.length) return;
    const points = current.pending.splice(0);
    link.send({ type: 'ink', share, id: current.id, color, points }).catch((e) => setError(errorText(e)));
  };
  const add = (event: PointerEvent) => {
    const element = canvas.current!;
    const box = element.getBoundingClientRect();
    const rect = contentRect(element.parentElement!.querySelector('video'), box.width, box.height);
    const round = (n: number) => Math.round(Math.min(1, Math.max(0, n)) * 10_000) / 10_000;
    const points = [round((event.clientX - box.left - rect.x) / rect.w), round((event.clientY - box.top - rect.y) / rect.h)];
    stroke.current!.pending.push(...points);
    if (link.ink.share !== share) link.ink = { share, strokes: new Map() };
    link.addInk({ id: stroke.current!.id, by: state!.self.identity, color, points });
    redraw.current();
  };
  const down = (event: PointerEvent) => {
    if (!drawing || event.button !== 0) return;
    event.preventDefault();
    canvas.current!.setPointerCapture(event.pointerId);
    stroke.current = { id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`, pending: [] };
    add(event);
  };
  const up = () => { flush(); stroke.current = null; };
  useEffect(() => {
    if (!drawing) return;
    const timer = setInterval(flush, SEND_INTERVAL);
    return () => clearInterval(timer);
  });

  return (
    <>
      <canvas
        ref={canvas} className={drawing ? 'ink active' : 'ink'} data-testid="ink"
        onPointerDown={down} onPointerMove={(e) => { if (stroke.current) add(e); }} onPointerUp={up} onPointerCancel={up}
        onDoubleClick={(e) => { if (drawing) e.stopPropagation(); }}
      />
      {toolbar && allowed && (
        <div className="ink-tools" role="toolbar" aria-label="批注" onDoubleClick={(e) => e.stopPropagation()}>
          <button type="button" aria-pressed={active} onClick={() => setActive(!active)}>{active ? '结束批注' : '批注'}</button>
          {active && (
            <>
              {INK_COLORS.map((c, i) => <button key={c} type="button" className="swatch" aria-label={COLOR_NAMES[i]} aria-pressed={color === i} style={{ background: c }} onClick={() => setColor(i)} />)}
              <button type="button" onClick={() => send({ type: 'ink-undo', share })}>撤销</button>
              <button type="button" onClick={() => send({ type: 'ink-clear', share, all: false })}>清除我的</button>
              {(mine || isManager(state.self.role)) && <button type="button" onClick={() => send({ type: 'ink-clear', share, all: true })}>全部清除</button>}
            </>
          )}
          {error && <span className="error" role="alert">{error}</span>}
        </div>
      )}
    </>
  );
}
