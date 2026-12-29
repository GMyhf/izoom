import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { Config } from '../src/config.ts';
import { createMedia } from '../src/livekit.ts';

test('录制：LiveKit 丢了登记时当作已停止，并让还在跑的合成停下', async (t) => {
  const calls: string[] = [];
  let code = 'not_found';
  // 登记丢失后 LiveKit 就是这样回答的
  const server = createServer((request, response) => {
    calls.push(request.url!.split('/').at(-1)!);
    response.writeHead(code === 'not_found' ? 404 : 503, { 'content-type': 'application/json' }).end(JSON.stringify({ code, msg: 'egress does not exist' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const media = createMedia({
    livekitUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, livekitKey: 'key', livekitSecret: 'secret-secret-secret-secret-secret', maxParticipants: 30,
  } as Config);
  assert.deepEqual(await media.egressState('EG_1'), { running: false, error: undefined });
  assert.deepEqual(calls, ['ListEgress', 'StopEgress']);
  // 只是暂时不通的，不能当作已停止，否则会重复开始
  code = 'unavailable';
  await assert.rejects(media.egressState('EG_1'));
});
