import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { MeetingRecord, RecordInfo, User } from '@izoom/shared';
import type { Db } from './db.ts';
import { HttpError } from './errors.ts';
import { ownMeeting, type MeetingRow } from './meetings.ts';
import type { Minutes } from './minutes.ts';

interface Options { db: Db; minutes: Minutes; requireUser: (request: FastifyRequest) => User }
type ById = { Params: { id: string } };
type ByLine = { Params: { id: string; line: string } };

/** 会后查看、修改文字稿和纪要；只有主持人自己能看 */
export function recordRoutes(app: FastifyInstance, { db, minutes, requireUser }: Options): void {
  const own = (request: FastifyRequest<ById>): MeetingRow => ownMeeting(db, request.params.id, requireUser(request).id);

  app.get('/api/records', async (request): Promise<RecordInfo[]> => db.prepare(`
    SELECT m.id AS meetingId, m.title, min(t.started_at) AS startedAt, count(*) AS lines, coalesce(n.status, 'none') AS minutes
    FROM transcript t JOIN meetings m ON m.id = t.meeting_id LEFT JOIN minutes n ON n.meeting_id = m.id
    WHERE m.host_user_id = ? GROUP BY m.id ORDER BY startedAt DESC LIMIT 100`).all(requireUser(request).id) as unknown as RecordInfo[]);

  app.get<ById>('/api/records/:id', async (request): Promise<MeetingRecord> => {
    const meeting = own(request);
    const lines = minutes.lines(meeting.id);
    const row = minutes.get(meeting.id);
    return {
      title: meeting.title,
      startedAt: lines[0]?.started_at ?? meeting.started_at ?? meeting.created_at,
      lines: lines.map((l) => ({ id: l.id, name: l.name, text: l.text, startedAt: l.started_at })),
      minutes: { status: row?.status ?? 'none', markdown: row?.markdown ?? '', edited: row?.edited === 1, error: row?.error ?? null },
    };
  });

  app.post<ById>('/api/records/:id/minutes', async (request) => {
    minutes.request(own(request).id);
    return { ok: true };
  });

  app.put<ById & { Body: { markdown: string } }>('/api/records/:id/minutes', {
    bodyLimit: 1024 * 1024,
    schema: { body: { type: 'object', required: ['markdown'], additionalProperties: false, properties: { markdown: { type: 'string', maxLength: 200_000 } } } },
  }, async (request) => {
    minutes.save(own(request).id, request.body.markdown);
    return { ok: true };
  });

  app.patch<ByLine & { Body: { text: string } }>('/api/records/:id/lines/:line', {
    schema: { body: { type: 'object', required: ['text'], additionalProperties: false, properties: { text: { type: 'string', maxLength: 4000 } } } },
  }, async (request) => {
    const text = request.body.text.trim();
    if (!text) throw new HttpError(400, 'bad-text', '内容不能为空；不要这句可以删除');
    const { changes } = db.prepare('UPDATE transcript SET text = ? WHERE id = ? AND meeting_id = ?').run(text, Number(request.params.line), own(request).id);
    if (!changes) throw new HttpError(404, 'not-found', '这句话不存在');
    return { ok: true };
  });

  app.delete<ByLine>('/api/records/:id/lines/:line', async (request) => {
    db.prepare('DELETE FROM transcript WHERE id = ? AND meeting_id = ?').run(Number(request.params.line), own(request).id);
    return { ok: true };
  });

  app.delete<ById>('/api/records/:id', async (request) => {
    const meeting = own(request);
    if (meeting.captions_on) throw new HttpError(409, 'busy', '正在记录，请先停止字幕');
    db.prepare('DELETE FROM transcript WHERE meeting_id = ?').run(meeting.id);
    db.prepare('DELETE FROM minutes WHERE meeting_id = ?').run(meeting.id);
    return { ok: true };
  });
}
