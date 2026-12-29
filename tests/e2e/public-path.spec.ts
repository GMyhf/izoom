import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { guestJoin, hostMeeting } from './helpers.ts';
import { remote } from './remote.ts';

// 从校外的机器上验证音视频能否经公网地址直连；网页和信令仍走 SITE_HOST。
// IZOOM_PUBLIC=blind：连公网地址也不上报，模拟客户端用不了 STUN 的情况，检验学校是否放行主动进来的 UDP
// 端口转发指向正式环境，所以要对它跑：IZOOM_PUBLIC=1 IZOOM_DIR=izoom npm run e2e -- public-path
test.skip(!process.env.IZOOM_PUBLIC, '需要显式开启');

// 只用默认出口的网卡，不用 Tailscale 等虚拟网卡
test.use({ launchOptions: { args: [
  '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required',
  '--force-webrtc-ip-handling-policy=default_public_interface_only',
] } });

test('音视频只经公网 UDP 地址也能通', async ({ browser }) => {
  test.setTimeout(90_000);
  const publicIp = remote(`sed -n 's/^PUBLIC_IP=//p' .env`).trim();
  const filter = ([ip, blind]: [string, boolean]) => {
    const keep = (line: string) => line.includes(` ${ip} `) && / udp /i.test(line);
    const peers: RTCPeerConnection[] = ((window as any).peers = []);
    const Native = RTCPeerConnection;
    window.RTCPeerConnection = class extends Native {
      constructor(config?: RTCConfiguration) { super(config); peers.push(this); }
      addIceCandidate(candidate?: any): Promise<void> {
        return candidate?.candidate && !keep(candidate.candidate) ? Promise.resolve() : super.addIceCandidate(candidate);
      }
      setRemoteDescription(d: RTCSessionDescriptionInit): Promise<void> {
        const sdp = d.sdp?.split('\r\n').filter((l) => !l.startsWith('a=candidate') || keep(l)).join('\r\n');
        return super.setRemoteDescription({ type: d.type, sdp });
      }
      // 不把 Tailscale 和内网地址告诉服务器，否则它会主动连过来，测的就不是公网路径了
      set onicecandidate(handler: ((event: RTCPeerConnectionIceEvent) => void) | null) {
        super.onicecandidate = handler && ((event) => { if (!event.candidate || (!blind && event.candidate.type === 'srflx')) handler(event); });
      }
      async createOffer(options?: any): Promise<any> { return strip(await super.createOffer(options)); }
      async createAnswer(options?: any): Promise<any> { return strip(await super.createAnswer(options)); }
    } as typeof RTCPeerConnection;
    function strip(d: RTCSessionDescriptionInit) {
      return { type: d.type, sdp: d.sdp?.split('\r\n').filter((l) => !l.startsWith('a=candidate') || (!blind && / typ srflx/.test(l))).join('\r\n') };
    }
  };
  // helpers 自己建上下文，所以在每个新页面加载前注入
  const original = browser.newContext.bind(browser);
  browser.newContext = async (options) => {
    const context = await original(options);
    await context.addInitScript(filter, [publicIp, process.env.IZOOM_PUBLIC === 'blind'] as [string, boolean]);
    return context;
  };
  const { host, link } = await hostMeeting(browser);
  const guest = await guestJoin(browser, link, '校外用户');
  const sample = () => guest.evaluate(async () => {
    const result = { paths: [] as string[], received: 0, sent: 0, lost: 0, rtt: 0, frames: 0 };
    for (const pc of (window as any).peers as RTCPeerConnection[]) {
      const stats = await pc.getStats();
      for (const s of stats.values() as Iterable<any>) {
        if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') {
          const [l, r] = [stats.get(s.localCandidateId), stats.get(s.remoteCandidateId)] as any[];
          result.paths.push(`${l.candidateType}/${l.protocol} → ${r.address}:${r.port}`);
          result.received += s.bytesReceived;
          result.sent += s.bytesSent;
          result.rtt = s.currentRoundTripTime;
        } else if (s.type === 'inbound-rtp') {
          result.lost += s.packetsLost;
          result.frames += s.framesDecoded ?? 0;
        }
      }
    }
    return result;
  });
  // 独立证据：画面若走了 Tailscale，它的网卡流量会跟着涨
  const tailscale = () => { try { return Number(readFileSync('/sys/class/net/tailscale0/statistics/rx_bytes', 'utf8')); } catch { return 0; } };
  const [first, before] = [await sample(), tailscale()];
  let last = first;
  for (let i = 0; i < 4; i++) {
    await guest.waitForTimeout(4000);
    last = await sample();
    console.log(JSON.stringify(last));
  }
  const media = last.received - first.received;
  const tunnel = tailscale() - before;
  console.log(`浏览器收到 ${media} 字节，同期 Tailscale 网卡收到 ${tunnel} 字节`);
  await guest.screenshot({ path: 'test-results/public-path.png' });
  await host.close();
  expect(last.paths.length).toBeGreaterThan(0);
  for (const path of last.paths) expect(path).toMatch(new RegExp(`→ (${publicIp})?:7882$`));
  // Tailscale 上只该有信令和本机的其他零星流量
  expect(media).toBeGreaterThan(Math.max(50_000, tunnel * 2));
  expect(last.frames).toBeGreaterThan(30);
});
