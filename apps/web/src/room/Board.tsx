import '@excalidraw/excalidraw/index.css';
import { CaptureUpdateAction, Excalidraw, MainMenu, reconcileElements, restoreElements } from '@excalidraw/excalidraw';
import type { ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types';
import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { BOARD_TYPES, isManager, type BoardElement } from '@izoom/shared';
import { errorText } from '../api.ts';
import { useMeeting } from './context.ts';

type Elements = ReturnType<ExcalidrawImperativeAPI['getSceneElementsIncludingDeleted']>;
type Remote = Parameters<typeof reconcileElements>[1];

const UI: ComponentProps<typeof Excalidraw>['UIOptions'] = {
  canvasActions: { loadScene: false, saveToActiveFile: false, toggleTheme: false, changeViewBackgroundColor: false },
  tools: { image: false },
};
/** 补全缺失的字段，免得别人发来的残缺内容让画布出错 */
const sanitize = (elements: BoardElement[]) => restoreElements(elements as never, null) as unknown as Elements;
const stamp = (e: { version: number; versionNonce: number }) => `${e.version}:${e.versionNonce}`;

/** 会议里的协作白板 */
export default function Board({ recorder }: { recorder: boolean }) {
  const { link, state } = useMeeting();
  const [api, setApi] = useState<ExcalidrawImperativeAPI | null>(null);
  const [error, setError] = useState('');
  const canDraw = !recorder && !!state?.self.draw;
  /** 每个元素上次与服务器一致的版本 */
  const synced = useRef(new Map<string, string>([...link.board.values()].map((e) => [e.id, stamp(e)])));
  const initial = useRef(sanitize([...link.board.values()]));
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const flush = useRef(async () => {});

  // 一直用最新的闭包；放在 ref 里供定时器调用
  flush.current = async () => {
    timer.current = undefined;
    if (!api || !canDraw) return;
    const all = api.getSceneElementsIncludingDeleted();
    const unsupported = all.filter((e) => !e.isDeleted && !BOARD_TYPES.includes(e.type));
    if (unsupported.length) {
      setError('白板不支持图片和嵌入网页');
      api.updateScene({ elements: all.filter((e) => !unsupported.includes(e)), captureUpdate: CaptureUpdateAction.NEVER });
    }
    const changed = all.filter((e) => BOARD_TYPES.includes(e.type) && synced.current.get(e.id) !== stamp(e)).slice(0, 500);
    if (changed.length === 0) return;
    const sent = changed.map((e) => [e.id, stamp(e)] as const);
    try {
      await link.send({ type: 'board', elements: changed as unknown as BoardElement[] });
      for (const [id, version] of sent) synced.current.set(id, version);
      setError('');
      // 发送期间又有新改动
      schedule();
    } catch (e) {
      setError(errorText(e));
      timer.current ??= setTimeout(() => void flush.current(), 2000);
    }
  };

  const schedule = () => {
    if (!api || timer.current) return;
    const pending = api.getSceneElementsIncludingDeleted().filter((e) => synced.current.get(e.id) !== stamp(e));
    if (pending.length === 0) return;
    // 一笔画得越长，每次重发的数据越多，就隔得越久，避免占满带宽
    const bytes = JSON.stringify(pending).length;
    timer.current = setTimeout(() => void flush.current(), Math.min(2000, Math.max(80, bytes / 20)));
  };

  useEffect(() => {
    if (!api) return;
    const cursors = new Map<string, { username: string; pointer: { x: number; y: number; tool: 'pointer' }; at: number }>();
    const showCursors = () => api.updateScene({ collaborators: new Map(cursors) as never });
    let fitTimer: ReturnType<typeof setTimeout> | undefined;
    // 录制画面没有人操作，自动缩放到能看全
    const fit = () => {
      if (!recorder) return;
      fitTimer ??= setTimeout(() => {
        fitTimer = undefined;
        if (api.getSceneElements().length) api.scrollToContent(undefined, { fitToContent: true, animate: false });
      }, 500);
    };
    const receive = (elements: BoardElement[]) => {
      try {
        const remote = sanitize(elements);
        const merged = reconcileElements(api.getSceneElementsIncludingDeleted(), remote as unknown as Remote, api.getAppState());
        const versions = new Map(merged.map((e) => [e.id, stamp(e)]));
        api.updateScene({ elements: merged, captureUpdate: CaptureUpdateAction.NEVER });
        for (const e of elements) if (versions.get(e.id) === stamp(e)) synced.current.set(e.id, stamp(e));
        schedule();
        fit();
      } catch (e) {
        console.error('白板内容无法显示', e);
      }
    };
    // 白板加载期间到达的内容
    receive([...link.board.values()]);
    const off = link.onEvent((event) => {
      if (event.type === 'board') receive(event.elements);
      else if (event.type === 'cursor') {
        cursors.set(event.identity, { username: event.name, pointer: { x: event.x, y: event.y, tool: 'pointer' }, at: Date.now() });
        showCursors();
      }
    });
    const cleanup = setInterval(() => {
      let removed = false;
      for (const [id, c] of cursors) if (Date.now() - c.at > 5000) removed = cursors.delete(id);
      if (removed) showCursors();
    }, 2000);
    return () => {
      off();
      clearInterval(cleanup);
      clearTimeout(fitTimer);
      clearTimeout(timer.current);
      timer.current = undefined;
    };
  }, [api, link]);

  const lastCursor = useRef(0);
  return (
    <div className="board-canvas" data-testid="board">
      <Excalidraw
        excalidrawAPI={setApi} langCode="zh-CN" theme="light" viewModeEnabled={!canDraw} zenModeEnabled={recorder}
        UIOptions={UI} validateEmbeddable={false} aiEnabled={false} isCollaborating
        initialData={{ elements: initial.current as never, scrollToContent: true }}
        onChange={() => { if (canDraw) schedule(); }}
        onPointerUpdate={({ pointer }) => {
          if (!canDraw || Date.now() - lastCursor.current < 150) return;
          lastCursor.current = Date.now();
          link.send({ type: 'cursor', x: Math.round(pointer.x), y: Math.round(pointer.y) }).catch(() => {});
        }}
      >
        <MainMenu>
          <MainMenu.DefaultItems.SaveAsImage />
          {state && isManager(state.self.role) && <MainMenu.DefaultItems.ClearCanvas />}
        </MainMenu>
      </Excalidraw>
      {error && <p className="player-note" role="alert">{error}</p>}
    </div>
  );
}

/** 会后查看保存下来的白板 */
export function SavedBoard({ elements }: { elements: BoardElement[] }) {
  return (
    <Excalidraw langCode="zh-CN" viewModeEnabled UIOptions={UI} validateEmbeddable={false} aiEnabled={false} initialData={{ elements: sanitize(elements) as never, scrollToContent: true }}>
      <MainMenu><MainMenu.DefaultItems.SaveAsImage /></MainMenu>
    </Excalidraw>
  );
}
