import { BOARD_TYPES, type BoardElement, type BoardInfo } from '@izoom/shared';
import type { Db } from './db.ts';
import { HttpError } from './errors.ts';

/** 不收图片、嵌入网页等类型：前者要另存文件，后者会让别人的浏览器加载外部内容 */
const TYPES = new Set(BOARD_TYPES);
const MAX = { elements: 5000, elementBytes: 100_000, totalBytes: 8_000_000 };
const SAVE_DELAY = 2000;

function clean(input: unknown): BoardElement | null {
  if (typeof input !== 'object' || input === null) return null;
  const e = input as BoardElement;
  const valid = typeof e.id === 'string' && e.id.length > 0 && e.id.length <= 64 && TYPES.has(e.type)
    && Number.isInteger(e.version) && e.version > 0 && e.version < 1e9 && Number.isInteger(e.versionNonce) && typeof e.isDeleted === 'boolean';
  if (!valid) return null;
  // 链接只留网址，挡掉 javascript: 之类
  return { ...e, link: typeof e.link === 'string' && /^https?:\/\//i.test(e.link) ? e.link : null };
}

interface Loaded { elements: Map<string, { element: BoardElement; bytes: number }>; bytes: number; timer?: NodeJS.Timeout }

/** 各会议的白板。同一元素以版本高的为准，版本相同取随机数小的，与 Excalidraw 客户端的规则一致 */
export class Boards {
  readonly #db: Db;
  readonly #loaded = new Map<string, Loaded>();

  constructor(db: Db) { this.#db = db; }

  #get(meetingId: string): Loaded {
    let board = this.#loaded.get(meetingId);
    if (!board) {
      const row = this.#db.prepare('SELECT elements FROM boards WHERE meeting_id = ?').get(meetingId) as { elements: string } | undefined;
      board = { elements: new Map(), bytes: 0 };
      for (const element of JSON.parse(row?.elements ?? '[]') as BoardElement[]) this.#put(board, element);
      this.#loaded.set(meetingId, board);
    }
    return board;
  }

  #put(board: Loaded, element: BoardElement): void {
    const bytes = JSON.stringify(element).length;
    board.bytes += bytes - (board.elements.get(element.id)?.bytes ?? 0);
    board.elements.set(element.id, { element, bytes });
  }

  /** 合并改动，返回真正生效的部分 */
  merge(meetingId: string, input: unknown): BoardElement[] {
    if (!Array.isArray(input) || input.length > 1000) throw new HttpError(400, 'bad-board', '白板内容有误');
    const board = this.#get(meetingId);
    const accepted: BoardElement[] = [];
    for (const raw of input) {
      const element = clean(raw);
      if (!element) throw new HttpError(400, 'bad-board', '白板上有不支持的内容');
      const old = board.elements.get(element.id)?.element;
      if (old && (old.version > element.version || (old.version === element.version && old.versionNonce <= element.versionNonce))) continue;
      if (JSON.stringify(element).length > MAX.elementBytes || (!old && board.elements.size >= MAX.elements) || board.bytes > MAX.totalBytes) {
        throw new HttpError(413, 'board-full', '白板内容太多了，请清理一些再画');
      }
      this.#put(board, element);
      accepted.push(element);
    }
    if (accepted.length) board.timer ??= setTimeout(() => this.save(meetingId), SAVE_DELAY);
    return accepted;
  }

  /** 包括已删除的：断线重连的人要据此知道哪些被删了 */
  all(meetingId: string): BoardElement[] {
    return [...this.#get(meetingId).elements.values()].map((e) => e.element);
  }

  save(meetingId: string): void {
    const board = this.#loaded.get(meetingId);
    if (!board) return;
    clearTimeout(board.timer);
    board.timer = undefined;
    const visible = this.all(meetingId).filter((e) => !e.isDeleted);
    // 会议可能刚被删除
    this.#db.prepare(`INSERT INTO boards SELECT id, ?, ? FROM meetings WHERE id = ?
                      ON CONFLICT (meeting_id) DO UPDATE SET elements = excluded.elements, updated_at = excluded.updated_at`)
      .run(JSON.stringify(visible), Date.now(), meetingId);
  }

  /** 散会后保存并释放内存 */
  release(meetingId: string): void {
    if (this.#loaded.get(meetingId)?.timer) this.save(meetingId);
    this.#loaded.delete(meetingId);
  }

  close(): void { for (const id of [...this.#loaded.keys()]) this.release(id); }

  list(userId: string): BoardInfo[] {
    return this.#db.prepare(`SELECT b.meeting_id AS meetingId, m.title, b.updated_at AS updatedAt FROM boards b JOIN meetings m ON m.id = b.meeting_id
                             WHERE m.host_user_id = ? AND b.elements != '[]' ORDER BY b.updated_at DESC LIMIT 100`).all(userId) as unknown as BoardInfo[];
  }
}
