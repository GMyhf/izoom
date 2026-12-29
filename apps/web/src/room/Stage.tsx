import { useSpeakingParticipants, useTracks, useVisualStableUpdate, type TrackReferenceOrPlaceholder } from '@livekit/components-react';
import { Track } from 'livekit-client';
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { bestColumns } from '../layout.ts';
import { useMeeting } from './context.ts';
import { Tile } from './Tile.tsx';

/** 白板库较大，打开白板时才加载 */
const Board = lazy(() => import('./Board.tsx'));

export type View = 'gallery' | 'speaker';

const keyOf = (ref: TrackReferenceOrPlaceholder) => `${ref.participant.identity}:${ref.source}`;

/** 一页超过这么多格就只收 180p。大窗口里每格会要 360p，30 人时服务器得上传约 200 Mbps */
const CROWDED = 12;

function useSize() {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setSize({ width: entry.contentRect.width, height: entry.contentRect.height }));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, size] as const;
}

/** recorder：录制画面用，不显示录制程序自己，人多时自动改用演讲者视图 */
export function Stage({ view: chosen, recorder = false, showOwnShare = false }: { view: View; recorder?: boolean; showOwnShare?: boolean }) {
  const { state } = useMeeting();
  const boardOpen = !!state?.boardOpen && state.self.room === 0;
  const all = useTracks([
    { source: Track.Source.Camera, withPlaceholder: true },
    { source: Track.Source.ScreenShare, withPlaceholder: false },
  ], { onlySubscribed: false }).filter((ref) => !recorder || !ref.participant.isLocal);
  const cameras = all.filter((ref) => ref.source === Track.Source.Camera);
  const view = recorder ? (cameras.length > 4 ? 'speaker' : 'gallery') : chosen;
  // 自己共享的屏幕默认不显示给自己，避免画面无限嵌套；要看别人的批注时才打开
  const screens = all.filter((ref) => ref.source === Track.Source.ScreenShare && (showOwnShare || !ref.participant.isLocal));

  const speakers = useSpeakingParticipants();
  const [lastSpeaker, setLastSpeaker] = useState('');
  const loudest = speakers.find((p) => !p.isLocal)?.identity;
  useEffect(() => {
    // 说话满半秒才切换大画面，避免咳嗽一声就跳
    if (!loudest || loudest === lastSpeaker) return;
    const timer = setTimeout(() => setLastSpeaker(loudest), 500);
    return () => clearTimeout(timer);
  }, [loudest, lastSpeaker]);

  const [pinned, setPinned] = useState<string | null>(null);
  const togglePin = (key: string) => setPinned((old) => (old === key ? null : key));
  const tile = (ref: TrackReferenceOrPlaceholder, { focused = false, crowded = false } = {}) => {
    const key = keyOf(ref);
    return <Tile key={key} trackRef={ref} focused={focused} crowded={crowded} pinned={pinned === key} onPin={() => togglePin(key)} />;
  };

  if (boardOpen) {
    return (
      <div className="stage focus-layout" data-testid="board-layout">
        <div className="focus board"><Suspense fallback={<p className="player-empty muted">正在打开白板…</p>}><Board recorder={recorder} /></Suspense></div>
        <div className="strip">{[...screens, ...cameras].map((ref) => tile(ref))}</div>
      </div>
    );
  }

  const pinnedRef = [...screens, ...cameras].find((ref) => keyOf(ref) === pinned);
  const focus = pinnedRef ?? screens.at(-1) ?? (view === 'speaker'
    ? cameras.find((ref) => ref.participant.identity === lastSpeaker) ?? cameras.find((ref) => !ref.participant.isLocal) ?? cameras[0]
    : undefined);

  if (!focus) return <Gallery cameras={cameras} tile={tile} />;
  const rest = [...screens, ...cameras].filter((ref) => keyOf(ref) !== keyOf(focus));
  return (
    <div className="stage focus-layout" data-testid="focus-layout">
      <div className="focus">{tile(focus, { focused: true })}</div>
      {rest.length > 0 && <div className="strip">{rest.map((ref) => tile(ref))}</div>}
    </div>
  );
}

function Gallery({ cameras, tile }: { cameras: TrackReferenceOrPlaceholder[]; tile: (ref: TrackReferenceOrPlaceholder, options: { crowded: boolean }) => React.ReactNode }) {
  const [ref, { width, height }] = useSize();
  const pageSize = width < 700 ? 6 : 16;
  const [page, setPage] = useState(0);
  // 人多时，正在说话的人会被换到第一页
  const sorted = useVisualStableUpdate(cameras, pageSize);
  const pages = Math.max(1, Math.ceil(sorted.length / pageSize));
  const current = Math.min(page, pages - 1);
  const shown = sorted.slice(current * pageSize, (current + 1) * pageSize);
  const columns = bestColumns(shown.length, width, height);
  const rows = Math.ceil(shown.length / columns);
  const tileWidth = Math.max(0, Math.min((width - 8 * (columns - 1)) / columns, (((height - 8 * (rows - 1)) / rows) * 16) / 9));
  return (
    <div className="stage gallery-layout" data-testid="gallery-layout">
      <div ref={ref} className="gallery" style={{ '--tile-width': `${Math.floor(tileWidth)}px` } as React.CSSProperties}>{shown.map((ref) => tile(ref, { crowded: shown.length > CROWDED }))}</div>
      {pages > 1 && (
        <div className="pager">
          <button disabled={current === 0} onClick={() => setPage(current - 1)}>上一页</button>
          <span className="num">{current + 1} / {pages}</span>
          <button disabled={current === pages - 1} onClick={() => setPage(current + 1)}>下一页</button>
        </div>
      )}
    </div>
  );
}
