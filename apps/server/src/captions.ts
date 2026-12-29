import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ProgramStatus } from '@izoom/shared';
import { sha256 } from './auth.ts';
import type { Db } from './db.ts';
import { HttpError } from './errors.ts';
import type { Hub } from './hub.ts';
import type { Media } from './livekit.ts';
import { meetingById, participantById, type MeetingRow } from './meetings.ts';

/** 字幕进程每秒来问一次；这么久没来就当它没在运行 */
const ALIVE = 8000;
/** 关掉字幕或散会后，这段时间内送到的定稿仍然收下：话是在那之前说的 */
const LATE = 20_000;

interface Segment { id: string; identity: string; text: string; final: boolean; startedAt: number; endedAt: number }

/** 与字幕进程（workers/captions）的配合：告诉它哪些会议要字幕，收下识别结果 */
export class Captions {
  readonly #db: Db;
  #polledAt = 0;
  #active = new Set<string>();
  readonly #stoppedAt = new Map<string, number>();
  readonly available: boolean;

  constructor(db: Db, available: boolean) {
    this.#db = db;
    this.available = available;
  }

  get alive(): boolean { return Date.now() - this.#polledAt < ALIVE; }

  status(meeting: MeetingRow): ProgramStatus {
    if (!meeting.captions_on) return 'off';
    return this.alive && this.#active.has(meeting.id) ? 'on' : 'starting';
  }

  /** 记下停止时间，好接收稍后送到的最后几句 */
  stopped(meetingId: string): void { this.#stoppedAt.set(meetingId, Date.now()); }

  accepts(meeting: MeetingRow): boolean {
    return meeting.captions_on === 1 || Date.now() - (this.#stoppedAt.get(meeting.id) ?? 0) < LATE;
  }

  routes(app: FastifyInstance, { media, hub, key, late }: {
    media: Media; hub: Hub; key: string | undefined;
    /** 散会后又收到了定稿 */
    late: (meetingId: string) => void;
  }): void {
    // 只给本机的字幕进程用：Caddy 不转发这个路径，这里再核对密钥
    const authorize = async (request: FastifyRequest) => {
      const given = request.headers.authorization?.replace(/^Bearer /, '') ?? '';
      if (!key || !timingSafeEqual(Buffer.from(sha256(given)), Buffer.from(sha256(key)))) throw new HttpError(403, 'forbidden', '没有权限');
    };

    app.post<{ Body: { active: string[] } }>('/api/internal/captions/poll', {
      onRequest: authorize,
      // 每秒一次，正常的不记，否则日志几乎全是它
      logLevel: 'warn',
      schema: { body: { type: 'object', required: ['active'], properties: { active: { type: 'array', items: { type: 'string' } } } } },
    }, async (request) => {
      const wasAlive = this.alive;
      this.#polledAt = Date.now();
      const active = new Set(request.body.active);
      const changed = [...active, ...this.#active].filter((id) => active.has(id) !== this.#active.has(id));
      this.#active = active;
      const rows = this.#db.prepare(`SELECT m.*, u.glossary FROM meetings m JOIN users u ON u.id = m.host_user_id
                                     WHERE m.status = 'live' AND m.captions_on = 1`).all() as unknown as (MeetingRow & { glossary: string })[];
      for (const id of new Set([...changed, ...(wasAlive ? [] : rows.map((r) => r.id))])) hub.changed(id);
      for (const [id, at] of this.#stoppedAt) if (Date.now() - at > LATE) this.#stoppedAt.delete(id);
      return {
        meetings: await Promise.all(rows.map(async (row) => ({
          meetingId: row.id, title: row.title, lang: row.caption_lang, glossary: row.glossary,
          // 已经在听的不必再发令牌；主会场空着（都在分组）时等有人再进
          ...(!active.has(row.id) && (await media.isActive(row.id)) ? { token: await media.listenerToken(row.id) } : {}),
        }))),
      };
    });

    app.post<{ Body: { meetingId: string; segment: Segment } }>('/api/internal/captions/segment', {
      onRequest: authorize,
      schema: { body: {
        type: 'object', required: ['meetingId', 'segment'],
        properties: {
          meetingId: { type: 'string' },
          segment: {
            type: 'object', required: ['id', 'identity', 'text', 'final', 'startedAt', 'endedAt'],
            properties: {
              id: { type: 'string', maxLength: 64 }, identity: { type: 'string' }, text: { type: 'string', maxLength: 4000 },
              final: { type: 'boolean' }, startedAt: { type: 'integer' }, endedAt: { type: 'integer' },
            },
          },
        },
      } },
    }, async (request) => {
      const { meetingId, segment: s } = request.body;
      const meeting = meetingById(this.#db, meetingId);
      const person = meeting && participantById(this.#db, meetingId, s.identity);
      if (!person || !this.accepts(meeting)) return { ok: false };
      if (s.final && s.text) {
        // 字幕进程没收到回应时会重发，同一句只存一次
        this.#db.prepare(`INSERT INTO transcript (meeting_id, utterance, identity, name, text, started_at, ended_at)
                          VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (utterance) DO NOTHING`)
          .run(meetingId, s.id, s.identity, person.name, s.text, s.startedAt, s.endedAt);
        if (meeting.status !== 'live') late(meetingId);
      }
      if (meeting.captions_on) hub.caption(meetingId, { id: s.id, identity: s.identity, name: person.name, text: s.text, final: s.final });
      return { ok: true };
    });
  }
}
