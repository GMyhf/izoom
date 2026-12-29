import { INK_COLORS, type Stroke } from '@izoom/shared';
import { HttpError } from './errors.ts';

const MAX = { strokes: 500, points: 6000, batch: 400 };
const bad = () => new HttpError(400, 'bad-ink', '批注内容有误');

/** 共享画面上的批注，按房间保存，只在内存里；换一次共享就清空 */
export class Ink {
  readonly #rooms = new Map<string, { share: string; strokes: Map<string, Stroke> }>();
  /** 各房间正在共享的人，来自 LiveKit 的事件；后端刚重启时可能还不知道 */
  readonly #shares = new Map<string, { share: string; identity: string }>();

  shareStarted(room: string, identity: string, share: string): void {
    this.#shares.set(room, { share, identity });
    this.#rooms.delete(room);
  }

  shareStopped(room: string, share: string): void {
    if (this.#shares.get(room)?.share === share) this.#shares.delete(room);
    if (this.#rooms.get(room)?.share === share) this.#rooms.delete(room);
  }

  isSharer(room: string, identity: string): boolean { return this.#shares.get(room)?.identity === identity; }

  #get(room: string, share: unknown) {
    if (typeof share !== 'string' || !share || share.length > 64) throw bad();
    const known = this.#shares.get(room);
    if (known && known.share !== share) throw new HttpError(409, 'share-ended', '这次共享已经结束');
    let ink = this.#rooms.get(room);
    if (ink?.share !== share) this.#rooms.set(room, (ink = { share, strokes: new Map() }));
    return ink!;
  }

  /** 追加几个点；返回要转发给别人的增量 */
  add(room: string, by: string, cmd: { share: unknown; id: unknown; color: unknown; points: unknown }): Stroke {
    const { id, color, points } = cmd;
    if (typeof id !== 'string' || !id || id.length > 64 || !Number.isInteger(color) || !INK_COLORS[color as number]) throw bad();
    if (!Array.isArray(points) || points.length === 0 || points.length % 2 || points.length > MAX.batch) throw bad();
    if (!points.every((p) => typeof p === 'number' && p >= -0.05 && p <= 1.05)) throw bad();
    const { strokes } = this.#get(room, cmd.share);
    const old = strokes.get(id);
    if (old && old.by !== by) throw bad();
    if ((!old && strokes.size >= MAX.strokes) || (old && old.points.length + points.length > MAX.points)) {
      throw new HttpError(413, 'ink-full', '批注太多了，请先清除一些');
    }
    if (old) old.points.push(...points);
    else strokes.set(id, { id, by, color: color as number, points: [...points] });
    return { id, by, color: color as number, points };
  }

  undo(room: string, by: string, share: unknown): string[] {
    const { strokes } = this.#get(room, share);
    const last = [...strokes.values()].findLast((s) => s.by === by);
    if (last) strokes.delete(last.id);
    return last ? [last.id] : [];
  }

  clear(room: string, share: unknown, by: string | null): string[] {
    const { strokes } = this.#get(room, share);
    const ids = [...strokes.values()].filter((s) => by === null || s.by === by).map((s) => s.id);
    for (const id of ids) strokes.delete(id);
    return ids;
  }

  current(room: string): { share: string; strokes: Stroke[] } | null {
    const ink = this.#rooms.get(room);
    return ink ? { share: ink.share, strokes: [...ink.strokes.values()] } : null;
  }

  drop(room: string): void {
    this.#rooms.delete(room);
    this.#shares.delete(room);
  }
}
