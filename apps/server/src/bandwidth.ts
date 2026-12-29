/** 按上行带宽控制人数。数值是每人占用的下行估算（Mbps），含协议开销；tile 是画廊里的一格 180p */
export const COST = { participant: 1.5, tile: 0.17, high: 0.5, low: 0.33 } as const;
/** 画廊一页除了自己最多显示这么多人，和前端 Stage 的每页格数对应 */
const PAGE = 15;

/** 一场有这么多人互动的会议要占多少。都开摄像头时人越多每人收的越多，直到占满一页；实测见 docs/压力测试.md */
export const meetingCost = (people: number): number =>
  people * Math.max(COST.participant, Math.min(people - 1, PAGE) * COST.tile);

/** meetings：会议 → 互动人数 */
export interface Load { meetings: Map<string, number>; viewers: number }

const QUEUE_TTL = 15_000;
const RESERVE_TTL = 20_000;

/** 观众入场闸门：带宽紧张时全体降到 360p，再满就按先来后到排队 */
export class Gate {
  readonly #budget: number;
  readonly #load: () => Load;
  readonly #now: () => number;
  /** 键 → 最近一次询问的时间；Map 的插入顺序就是排队顺序 */
  readonly #queue = new Map<string, number>();
  /** 已放行但还没连上的人，先占住名额 */
  readonly #reserved = new Map<string, number>();
  #low = false;

  constructor(budgetMbps: number, load: () => Load, now: () => number = Date.now) {
    this.#budget = budgetMbps;
    this.#load = load;
    this.#now = now;
  }

  /** 除去互动会议，还剩多少给观众 */
  #forViewers({ meetings }: Load): number {
    return this.#budget - [...meetings.values()].reduce((sum, people) => sum + meetingCost(people), 0);
  }

  #prune(): void {
    const now = this.#now();
    for (const [key, seen] of this.#queue) if (now - seen > QUEUE_TTL) this.#queue.delete(key);
    for (const [key, at] of this.#reserved) if (now - at > RESERVE_TTL) this.#reserved.delete(key);
  }

  /** 返回 0 表示可以进，否则是排队位置 */
  request(key: string): number {
    this.#prune();
    if (this.#reserved.has(key)) return 0;
    this.#queue.set(key, this.#now());
    const load = this.#load();
    const free = Math.floor(this.#forViewers(load) / COST.low) - load.viewers - this.#reserved.size;
    const index = [...this.#queue.keys()].indexOf(key);
    if (index >= free) return index + 1;
    this.#queue.delete(key);
    this.#reserved.set(key, this.#now());
    return 0;
  }

  isReserved(key: string): boolean {
    this.#prune();
    return this.#reserved.has(key);
  }

  connected(key: string): void { this.#reserved.delete(key); }

  /** 这场会议还能不能再进一个人 */
  participantFits(meetingId: string): boolean {
    const { meetings, viewers } = this.#load();
    const more = new Map(meetings).set(meetingId, (meetings.get(meetingId) ?? 0) + 1);
    return viewers * COST.low <= this.#forViewers({ meetings: more, viewers });
  }

  /** 是否降到 360p；恢复的门槛低一些，避免来回切换 */
  get low(): boolean {
    const load = this.#load();
    const available = this.#forViewers(load);
    const demand = load.viewers * COST.high;
    this.#low = demand > (this.#low ? available * 0.8 : available);
    return this.#low;
  }
}
