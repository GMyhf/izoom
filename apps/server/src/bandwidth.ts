/** 按上行带宽控制人数。数值是每人占用的下行估算（Mbps），含协议开销 */
export const COST = { participant: 1.5, high: 0.5, low: 0.33 } as const;

const QUEUE_TTL = 15_000;
const RESERVE_TTL = 20_000;

/** 观众入场闸门：带宽紧张时全体降到 360p，再满就按先来后到排队 */
export class Gate {
  readonly #budget: number;
  readonly #load: () => { participants: number; viewers: number };
  readonly #now: () => number;
  /** 键 → 最近一次询问的时间；Map 的插入顺序就是排队顺序 */
  readonly #queue = new Map<string, number>();
  /** 已放行但还没连上的人，先占住名额 */
  readonly #reserved = new Map<string, number>();
  #low = false;

  constructor(budgetMbps: number, load: () => { participants: number; viewers: number }, now: () => number = Date.now) {
    this.#budget = budgetMbps;
    this.#load = load;
    this.#now = now;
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
    const { participants, viewers } = this.#load();
    const capacity = Math.floor((this.#budget - participants * COST.participant) / COST.low);
    const free = capacity - viewers - this.#reserved.size;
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

  participantFits(): boolean {
    const { participants, viewers } = this.#load();
    return (participants + 1) * COST.participant + viewers * COST.low <= this.#budget;
  }

  /** 是否降到 360p；恢复的门槛低一些，避免来回切换 */
  get low(): boolean {
    const { participants, viewers } = this.#load();
    const available = this.#budget - participants * COST.participant;
    const demand = viewers * COST.high;
    this.#low = demand > (this.#low ? available * 0.8 : available);
    return this.#low;
  }
}
