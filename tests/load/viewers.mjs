// 模拟大量直播观众：入场、保持实时连接、按节奏拉取播放列表和切片。
// 用法：node viewers.mjs <观看链接> <人数> <秒数>。在服务器本机运行时不占外网带宽，只检验服务端。
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
const [link, count, seconds] = process.argv.slice(2);
const { origin, pathname, hash } = new URL(link);
const number = pathname.split('/').pop();
const passcode = new URLSearchParams(hash.slice(1)).get('pwd');
const stats = { entered: 0, queued: 0, connected: 0, segments: 0, bytes: 0, errors: {}, slow: 0, playlistMs: [], stalled: 0, low: 0, peak: 0 };
const fail = (why) => { stats.errors[why] = (stats.errors[why] ?? 0) + 1; };
const deadline = Date.now() + Number(seconds) * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function viewer(i) {
  await sleep(i * 40);
  const jar = new Map([['izoom_client', `load-${i}`]]);
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  let info;
  let waited = false;
  for (;;) {
    const res = await fetch(`${origin}/api/watch/${number}`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: cookie() }, body: JSON.stringify({ name: `观众${i}`, passcode }),
    });
    if (!res.ok) return fail(`入场 ${res.status}`);
    for (const c of res.headers.getSetCookie()) { const [k, v] = c.split(';')[0].split('='); jar.set(k, v); }
    info = await res.json();
    // 截止后先来的人陆续离开，这时才轮到的不算，否则会以为超过了上限
    if (Date.now() > deadline) return;
    if (info.status === 'ok') break;
    if (!waited) { waited = true; stats.queued++; }
    await sleep(5000);
  }
  stats.entered++;
  const socket = new WebSocket(`${origin.replace('http', 'ws')}/api/ws`);
  socket.onopen = () => socket.send(JSON.stringify({ type: 'hello', ticket: info.ticket }));
  socket.onmessage = (e) => {
    const program = i === 0 && JSON.parse(e.data).state?.program;
    if (!program) return;
    if (program.low) stats.low = 1;
    // 后端统计的同时在线人数
    stats.peak = Math.max(stats.peak, program.viewers);
  };
  await new Promise((r) => { socket.addEventListener('message', r, { once: true }); socket.addEventListener('close', r, { once: true }); });
  if (socket.readyState !== WebSocket.OPEN) return fail('实时连接');
  stats.connected++;
  const get = (path) => fetch(`${origin}${path}`, { headers: { cookie: cookie() } });
  const base = `/api/live/${info.meetingId}/`;
  const variants = (await (await get(`${base}master.m3u8`)).text()).match(/^\w+\.m3u8$/gm) ?? [];
  if (!variants.length) return fail('没有可用清晰度');
  const seen = new Set();
  let lastNew = Date.now();
  while (Date.now() < deadline) {
    const began = Date.now();
    const res = await get(base + variants[0]);
    if (!res.ok) fail(`播放列表 ${res.status}`);
    const text = await res.text();
    stats.playlistMs.push(Date.now() - began);
    for (const segment of (text.match(/^\/live\/\S+$/gm) ?? []).slice(-3)) {
      if (seen.has(segment)) continue;
      seen.add(segment);
      const start = Date.now();
      const file = await get(segment);
      if (!file.ok) { fail(`切片 ${file.status}`); continue; }
      stats.bytes += (await file.arrayBuffer()).byteLength;
      stats.segments++;
      if (Date.now() - start > 2000) stats.slow++;
      if (Date.now() - lastNew > 8000) stats.stalled++;
      lastNew = Date.now();
    }
    await sleep(Math.max(0, 2000 - (Date.now() - began)));
  }
  socket.close();
}

await Promise.all(Array.from({ length: Number(count) }, (_, i) => viewer(i).catch((e) => fail(e.cause?.code ?? e.message))));
const sorted = stats.playlistMs.sort((a, b) => a - b);
const { playlistMs, bytes, ...rest } = stats;
console.log(JSON.stringify({ ...rest, playlistP95: sorted[Math.floor(sorted.length * 0.95)], mbps: +((bytes * 8) / 1e6 / Number(seconds)).toFixed(1) }));
