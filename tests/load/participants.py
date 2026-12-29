"""模拟一场多人互动会议的参会者：入会、连实时消息、收发音视频和聊天。

用法（在服务器本机、项目目录里）：
    workers/captions/.venv/bin/python tests/load/participants.py <邀请链接> <人数> <秒数>

借用字幕进程的 Python 环境，不必另装东西。在服务器本机运行时不占外网带宽，只检验服务端。
收发的方式照着浏览器的画廊视图：只收一页 15 个人的 180p。没人看大图时，浏览器也只上传 180p 这一档。
3 人开麦说话，其余静音。

每人一个进程：一个进程带不动太多人，会把压测端的卡顿算到服务器头上。
看结果时先看 sentFpsMin：低于 14 说明压测端自己没发够，这一轮不能用来判断服务器。
"""
import asyncio
import json
import multiprocessing
import statistics
import sys
import time
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import aiohttp
import numpy as np
from livekit import rtc

WIDTH, HEIGHT, FPS = 320, 180, 15
RATE = 48_000
TALKING = 3
PAGE = 15
CHAT_EVERY = 5
SETTLE = 15

link, count, seconds = sys.argv[1], int(sys.argv[2]), float(sys.argv[3])
parts = urlsplit(link)
ORIGIN, NUMBER = f"{parts.scheme}://{parts.netloc}", parts.path.rsplit("/", 1)[-1]
PASSCODE = parse_qs(parts.fragment)["pwd"][0]
env = dict(line.split("=", 1) for line in Path(".env").read_text().splitlines() if "=" in line and not line.startswith("#"))
# 网站用自签证书，LiveKit 的库不接受，所以音视频信令直连本机端口，不经过 Caddy
LIVEKIT = f"ws://127.0.0.1:{env.get('LIVEKIT_PORT', '7880')}"

errors: dict[str, int] = {}
join_ms: list[float] = []
ack_ms: list[float] = []
chat_ms: list[float] = []


def fail(why: str) -> None:
    errors[why] = errors.get(why, 0) + 1


def percentile(values: list[float], p: float) -> float | None:
    return round(sorted(values)[min(len(values) - 1, int(len(values) * p))], 1) if values else None


def make_frames() -> list[rtc.VideoFrame]:
    """会动、带噪点的画面，码率才接近真实摄像头；所有人共用这几帧"""
    rng = np.random.default_rng(1)
    y, x = np.mgrid[0:HEIGHT, 0:WIDTH]
    frames = []
    for i in range(FPS):
        turn = 2 * np.pi * i / FPS
        luma = 110 + 50 * np.sin(x / 30 + turn) + 30 * np.cos(y / 22 - turn) + rng.normal(0, 4, (HEIGHT, WIDTH))
        chroma = np.full(WIDTH * HEIGHT // 2, 128, np.uint8)
        data = np.clip(luma, 0, 255).astype(np.uint8).tobytes() + chroma.tobytes()
        frames.append(rtc.VideoFrame(WIDTH, HEIGHT, rtc.VideoBufferType.I420, data))
    return frames


class Participant:
    def __init__(self, index: int, frames: list[rtc.VideoFrame]):
        self.index = index
        self.frames = frames
        self.room = rtc.Room()
        self.shown: set[str] = set()
        self.tasks: list[asyncio.Task] = []
        self.acks: dict[int, float] = {}
        self.dropped = False
        self.sent = 0

    async def join(self, http: aiohttp.ClientSession) -> bool:
        await asyncio.sleep(self.index * 0.3)
        began = time.monotonic()
        body = {"name": f"压测{self.index}", "passcode": PASSCODE}
        async with http.post(f"{ORIGIN}/api/join/{NUMBER}", json=body, headers={"cookie": f"izoom_client=people-{self.index}"}) as response:
            info = await response.json()
            if info.get("status") != "ok":
                fail(f"入会 {response.status} {info.get('message', info.get('status'))}")
                return False
        self.socket = await http.ws_connect(f"{ORIGIN.replace('http', 'ws', 1)}/api/ws")
        await self.socket.send_json({"type": "hello", "ticket": info["ticket"]})
        self.room.on("track_subscribed", self._subscribed)
        self.room.on("disconnected", self._disconnected)
        try:
            await self.room.connect(LIVEKIT, info["token"], rtc.RoomOptions(dynacast=True, connect_timeout=15))
        except rtc.ConnectError as error:
            fail(f"连接房间：{error}")
            return False
        await self._publish()
        join_ms.append((time.monotonic() - began) * 1000)
        self.tasks += [asyncio.create_task(self._listen()), asyncio.create_task(self._chat())]
        return True

    def _disconnected(self, *_) -> None:
        if not self.dropped:
            fail("中途掉线")

    def _subscribed(self, track: rtc.Track, publication: rtc.RemoteTrackPublication, _: rtc.RemoteParticipant) -> None:
        if track.kind != rtc.TrackKind.KIND_VIDEO:
            return
        # 画廊视图只收当前页；主持人的浏览器发三档，取最低的
        if len(self.shown) >= PAGE:
            publication.set_enabled(False)
            return
        self.shown.add(publication.sid)
        if publication.simulcasted:
            publication.set_video_quality(rtc.VideoQuality.VIDEO_QUALITY_LOW)

    async def _publish(self) -> None:
        video = rtc.VideoSource(WIDTH, HEIGHT)
        options = rtc.TrackPublishOptions(
            source=rtc.TrackSource.SOURCE_CAMERA, simulcast=False,
            video_encoding=rtc.VideoEncoding(max_bitrate=160_000, max_framerate=FPS),
        )
        await self.room.local_participant.publish_track(rtc.LocalVideoTrack.create_video_track("camera", video), options)
        self.tasks.append(asyncio.create_task(self._send_video(video)))
        if self.index >= TALKING:
            return
        audio = rtc.AudioSource(RATE, 1)
        options = rtc.TrackPublishOptions(source=rtc.TrackSource.SOURCE_MICROPHONE, dtx=True)
        await self.room.local_participant.publish_track(rtc.LocalAudioTrack.create_audio_track("mic", audio), options)
        self.tasks.append(asyncio.create_task(self._send_audio(audio)))

    async def _send_video(self, source: rtc.VideoSource) -> None:
        due = time.monotonic()
        # 各人错开起始帧，避免所有人同一刻编码关键画面
        n = self.index
        while True:
            source.capture_frame(self.frames[n % FPS])
            self.sent += 1
            n += 1
            # 入会时耽误的帧不补发，否则之后一段时间会超过 15 帧
            due = max(due + 1 / FPS, time.monotonic() - 1 / FPS)
            await asyncio.sleep(max(0, due - time.monotonic()))

    async def _send_audio(self, source: rtc.AudioSource) -> None:
        size = RATE // 50
        t = np.arange(RATE) / RATE
        # 一秒里说半秒停半秒，像断断续续地说话
        wave = (5000 * np.sin(2 * np.pi * (180 + 40 * self.index) * t) * (t < 0.5)).astype(np.int16)
        while True:
            for i in range(0, RATE, size):
                await source.capture_frame(rtc.AudioFrame(wave[i:i + size].tobytes(), RATE, 1, size))

    async def _listen(self) -> None:
        async for message in self.socket:
            if message.type != aiohttp.WSMsgType.TEXT:
                continue
            data = json.loads(message.data)
            if data["type"] == "ack":
                ack_ms.append((time.monotonic() - self.acks.pop(data["id"])) * 1000)
                if data.get("error"):
                    fail(f"聊天：{data['error']}")
            elif data["type"] == "chat" and data["message"]["text"].startswith("压测 "):
                chat_ms.append((time.monotonic() - float(data["message"]["text"].split()[1])) * 1000)
        if not self.dropped:
            fail("实时连接中断")

    async def _chat(self) -> None:
        await asyncio.sleep(CHAT_EVERY * self.index / count)
        n = 0
        while True:
            n += 1
            self.acks[n] = time.monotonic()
            await self.socket.send_json({"type": "cmd", "id": n, "cmd": {"type": "chat", "text": f"压测 {time.monotonic()}"}})
            await asyncio.sleep(CHAT_EVERY)

    async def received(self) -> dict[str, tuple]:
        """各路画面和声音到目前为止收到多少：编号 → (类型, 帧数, 停顿秒数, 包数, 丢包数, 字节数, 画面高度)"""
        stats = await self.room.get_rtc_stats()
        out = {}
        # 收发可能共用一条连接，这时接收的统计也在 publisher_stats 里
        for item in [*stats.publisher_stats, *stats.subscriber_stats]:
            if item.WhichOneof("stats") != "inbound_rtp":
                continue
            r = item.inbound_rtp
            out[r.inbound.track_identifier] = (
                r.stream.kind, r.inbound.frames_decoded, r.inbound.total_freeze_duration,
                r.received.packets_received, r.received.packets_lost, r.inbound.bytes_received, r.inbound.frame_height,
            )
        return out

    async def leave(self) -> None:
        self.dropped = True
        for task in self.tasks:
            task.cancel()
        if hasattr(self, "socket"):
            await self.socket.close()
        await self.room.disconnect()


async def worker(index: int, barrier) -> dict:
    """一个人从入会到离开；所有人都进完会之后再一起开始计量"""
    me = Participant(index, make_frames())
    async with aiohttp.ClientSession(connector=aiohttp.TCPConnector(ssl=False, limit=0)) as http:
        joined = False
        try:
            joined = await me.join(http)
        except Exception as error:
            fail(f"入会：{type(error).__name__} {error}")
        await asyncio.to_thread(barrier.wait, 90)
        # 画面档位切换、带宽探测要一阵才稳定，之后再计数
        await asyncio.sleep(SETTLE)
        ack_ms.clear()
        chat_ms.clear()
        streams, slow, sent_fps = [], [], []
        if joined:
            before, sent, began = await me.received(), me.sent, time.monotonic()
            await asyncio.sleep(seconds)
            after, took = await me.received(), time.monotonic() - began
            sent_fps.append((me.sent - sent) / took)
            # 每一路：(类型, 画面高度, 帧率, 停顿秒数, 包数, 丢包数, Mbps)
            mine = []
            for sid, (kind, decoded, freeze, got, missing, received, height) in after.items():
                was = before.get(sid, (kind, 0, 0.0, 0, 0, 0, 0))
                if got == was[3]:
                    continue
                fps = (decoded - was[1]) / took
                mine.append((kind, height, fps, freeze - was[2], got - was[3], missing - was[4], (received - was[5]) * 8 / 1e6 / took))
                if kind == "video" and fps < FPS * 0.7:
                    slow.append(f"压测{index} 有一路 {fps:.1f} 帧，收到 {got - was[3]} 包，丢 {missing - was[4]} 包")
            streams.append(mine)
        # 等别人也量完再走，免得他们看到有人离开
        await asyncio.to_thread(barrier.wait, 90)
        await me.leave()
    return {"errors": errors, "join": join_ms, "ack": ack_ms, "chat": chat_ms, "sent": sent_fps, "streams": streams, "slow": slow}


def run_worker(index: int, barrier, results) -> None:
    try:
        results.put(asyncio.run(worker(index, barrier)))
    except BaseException as error:
        barrier.abort()
        results.put({"errors": {f"压测进程：{type(error).__name__} {error}": 1}, "join": [], "ack": [], "chat": [], "sent": [], "streams": [], "slow": []})


def main() -> None:
    context = multiprocessing.get_context("spawn")
    barrier, results = context.Barrier(count), context.Queue()
    processes = [context.Process(target=run_worker, args=(index, barrier, results)) for index in range(count)]
    for process in processes:
        process.start()
    parts = [results.get(timeout=240) for _ in processes]
    for process in processes:
        process.join(10)

    merged = lambda key: [value for part in parts for value in part[key]]
    problems: dict[str, int] = {}
    for part in parts:
        for why, times in part["errors"].items():
            problems[why] = problems.get(why, 0) + times
    everyone = merged("streams")
    video = [s for mine in everyone for s in mine if s[0] == "video"]
    fps = [s[2] for s in video]
    packets, lost = (sum(s[i] for mine in everyone for s in mine) for i in (4, 5))
    layers: dict[str, list[float]] = {}
    for s in video:
        layers.setdefault(f"{s[1]}p", []).append(s[6])
    # 应收的画面路数：同页的其他人，加上主持人
    expected = min(PAGE, len(everyone))
    print(json.dumps({
        "joined": len(everyone), "errors": problems, "joinP95Ms": percentile(merged("join"), 0.95),
        "sentFpsMin": round(min(merged("sent")), 1) if everyone else None,
        "videoStreams": len(video), "missingStreams": sum(max(0, expected - sum(s[0] == "video" for s in mine)) for mine in everyone),
        "fpsMedian": round(statistics.median(fps), 1) if fps else None, "fpsMin": round(min(fps), 1) if fps else None,
        "slowStreams": len(merged("slow")), "slowDetail": sorted(merged("slow"))[:20],
        "frozenPercent": round(100 * sum(s[3] for s in video) / (seconds * len(video)), 2) if video else None,
        "lostPercent": round(100 * lost / max(1, packets + lost), 3),
        "downMbpsEach": round(statistics.mean(sum(s[6] for s in mine) for mine in everyone), 2) if everyone else None,
        "layers": {name: f"{len(rates)} 路，每路 {statistics.mean(rates):.2f} Mbps" for name, rates in sorted(layers.items())},
        "chatDelivered": len(merged("chat")), "chatP95Ms": percentile(merged("chat"), 0.95), "ackP95Ms": percentile(merged("ack"), 0.95),
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
