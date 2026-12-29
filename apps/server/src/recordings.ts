import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Recording, SharedRecording, User } from '@izoom/shared';
import { newSecret } from './auth.ts';
import type { Db } from './db.ts';
import { HttpError } from './errors.ts';
import type { Program, RecordingRow } from './program.ts';

interface Options { db: Db; program: Program; requireUser: (request: FastifyRequest) => User }

export function recordingRoutes(app: FastifyInstance, { db, program, requireUser }: Options): void {
  const toRecording = (row: RecordingRow): Recording => ({
    id: row.id, title: row.title, startedAt: row.started_at, durationMs: row.duration_ms, size: row.size,
    status: row.status, shareKey: row.share_key, expiresAt: row.keep ? null : program.expiresAt(row),
  });
  const own = (request: FastifyRequest<{ Params: { id: string } }>): RecordingRow => {
    const row = db.prepare('SELECT * FROM recordings WHERE id = ? AND host_user_id = ?').get(request.params.id, requireUser(request).id);
    if (!row) throw new HttpError(404, 'not-found', '录像不存在');
    return row as unknown as RecordingRow;
  };
  const shared = (key: string): RecordingRow => {
    const row = db.prepare(`SELECT * FROM recordings WHERE share_key = ? AND status = 'ready'`).get(key);
    if (!row) throw new HttpError(404, 'not-found', '录像不存在，或已取消分享');
    return row as unknown as RecordingRow;
  };
  /** 文件由 Caddy 发送（支持拖动进度），这里只核对权限、给出内部路径 */
  const sendFile = (reply: FastifyReply, row: RecordingRow, download: boolean) => {
    if (row.status !== 'ready') throw new HttpError(409, 'not-ready', '录像还没处理好');
    const date = new Date(row.started_at).toISOString().slice(0, 10);
    const name = encodeURIComponent(`${row.title} ${date}.mp4`.replace(/[\\/:*?"<>|]/g, '_'));
    return reply
      .header('x-accel-redirect', `/${row.id}.mp4`)
      .header('content-disposition', download ? `attachment; filename*=UTF-8''${name}` : 'inline')
      .send();
  };

  app.get('/api/recordings', async (request) => {
    const rows = db.prepare('SELECT * FROM recordings WHERE host_user_id = ? ORDER BY started_at DESC LIMIT 200').all(requireUser(request).id);
    return (rows as unknown as RecordingRow[]).map(toRecording);
  });

  app.patch<{ Params: { id: string }; Body: { keep?: boolean; shared?: boolean } }>('/api/recordings/:id', {
    schema: { body: { type: 'object', additionalProperties: false, properties: { keep: { type: 'boolean' }, shared: { type: 'boolean' } } } },
  }, async (request) => {
    const row = own(request);
    const { keep, shared: share } = request.body;
    if (keep !== undefined) db.prepare('UPDATE recordings SET keep = ? WHERE id = ?').run(keep ? 1 : 0, row.id);
    // 取消分享后旧链接作废，再次分享会换新链接
    if (share === false) db.prepare('UPDATE recordings SET share_key = NULL WHERE id = ?').run(row.id);
    else if (share && !row.share_key) db.prepare('UPDATE recordings SET share_key = ? WHERE id = ?').run(newSecret(), row.id);
    return toRecording(db.prepare('SELECT * FROM recordings WHERE id = ?').get(row.id) as unknown as RecordingRow);
  });

  app.delete<{ Params: { id: string } }>('/api/recordings/:id', async (request) => {
    await program.deleteRecording(own(request));
    return { ok: true };
  });

  app.get<{ Params: { id: string }; Querystring: { download?: string } }>('/api/recordings/:id/file', async (request, reply) =>
    sendFile(reply, own(request), request.query.download === '1'));

  app.get<{ Params: { key: string } }>('/api/shared/:key', async (request): Promise<SharedRecording> => {
    const row = shared(request.params.key);
    return { title: row.title, startedAt: row.started_at, durationMs: row.duration_ms };
  });

  app.get<{ Params: { key: string }; Querystring: { download?: string } }>('/api/shared/:key/file', async (request, reply) =>
    sendFile(reply, shared(request.params.key), request.query.download === '1'));
}
