"""字幕进程：问后端哪些会议要字幕，进房间听每个人的麦克风，把识别结果交回后端。

每个人的音轨单独识别，所以字幕天然知道是谁说的。声音只在本机处理，不写磁盘。
"""
from __future__ import annotations

import asyncio
import logging
import os
import signal
import time
from pathlib import Path

import aiohttp
import numpy as np
from livekit import rtc

from segmenter import RATE, Segmenter, Utterance, Vad, load_model
from text import build_prompt
from transcriber import Job, Transcriber

log = logging.getLogger("captions")
POLL = 1.0
# 这么久没收到音频就当作停了：有的客户端静音后不再发数据
STALL = 0.7


def load_env(path: Path) -> dict[str, str]:
    pairs = (line.strip().partition("=") for line in path.read_text().splitlines())
    return {key: value for key, sep, value in pairs if sep and not key.startswith("#")}


class Speaker:
    def __init__(self, session: Session, identity: str, track: rtc.Track):
        self.session = session
        self.identity = identity
        self.segmenter = Segmenter(Vad(session.app.vad))
        self.heard_at = time.time()
        self.stream = rtc.AudioStream(track, sample_rate=RATE, num_channels=1)
        self.task = asyncio.create_task(self._listen())

    async def _listen(self) -> None:
        async for event in self.stream:
            samples = np.frombuffer(event.frame.data, np.int16).astype(np.float32) / 32768
            self.heard_at = time.time()
            for utterance in self.segmenter.push(samples, self.heard_at):
                self.session.submit(self.identity, utterance)

    def flush(self) -> None:
        for utterance in self.segmenter.flush():
            self.session.submit(self.identity, utterance)

    async def close(self) -> None:
        self.flush()
        self.task.cancel()
        await self.stream.aclose()


class Session:
    """一场会议"""

    def __init__(self, app: App, info: dict):
        self.app = app
        self.meeting_id: str = info["meetingId"]
        self.update(info)
        self.speakers: dict[str, Speaker] = {}
        self.room = rtc.Room()
        self.closed = False
        self.room.on("track_published", lambda publication, _: self._want(publication))
        self.room.on("track_subscribed", self._subscribed)
        self.room.on("track_unsubscribed", lambda track, publication, _: self._drop(publication.sid))
        self.room.on("track_muted", lambda _, publication: self._flush(publication.sid))
        self.room.on("disconnected", lambda *_: setattr(self, "closed", True))

    def update(self, info: dict) -> None:
        self.lang = info["lang"]
        self.prompt = build_prompt(self.lang, info["title"], info["glossary"])

    async def connect(self, url: str, token: str) -> None:
        await self.room.connect(url, token, rtc.RoomOptions(auto_subscribe=False))
        for participant in self.room.remote_participants.values():
            for publication in participant.track_publications.values():
                self._want(publication)

    def _want(self, publication: rtc.RemoteTrackPublication) -> None:
        # 只听麦克风；共享屏幕里放的视频不记
        if publication.source == rtc.TrackSource.SOURCE_MICROPHONE:
            publication.set_subscribed(True)

    def _subscribed(self, track: rtc.Track, publication: rtc.RemoteTrackPublication, participant: rtc.RemoteParticipant) -> None:
        if track.kind == rtc.TrackKind.KIND_AUDIO:
            self.speakers[publication.sid] = Speaker(self, participant.identity, track)

    def _flush(self, sid: str) -> None:
        if speaker := self.speakers.get(sid):
            speaker.flush()

    def _drop(self, sid: str) -> None:
        if speaker := self.speakers.pop(sid, None):
            asyncio.create_task(speaker.close())

    def tick(self) -> None:
        now = time.time()
        for speaker in self.speakers.values():
            if speaker.segmenter.speaking and now - speaker.heard_at > STALL:
                speaker.flush()

    def submit(self, identity: str, u: Utterance) -> None:
        loop = asyncio.get_running_loop()

        def done(text: str, ended_at: float) -> None:
            # 中间结果没识别出内容就不发；定稿即使为空也要发，好让界面撤掉之前的中间结果
            if text or u.final:
                segment = {
                    "id": u.id, "identity": identity, "text": text, "final": u.final,
                    "startedAt": round(u.started_at * 1000), "endedAt": round(ended_at * 1000),
                }
                loop.call_soon_threadsafe(self.app.results.put_nowait, (self.meeting_id, segment))

        job = Job(
            u.id, u.audio, self.lang, self.prompt, done,
            speaker=f"{self.meeting_id}/{identity}", started_at=u.started_at, ended_at=u.ended_at,
        )
        (self.app.transcriber.final if u.final else self.app.transcriber.partial)(job)

    async def close(self) -> None:
        self.closed = True
        for speaker in list(self.speakers.values()):
            await speaker.close()
        self.speakers.clear()
        await self.room.disconnect()


class App:
    def __init__(self, env: dict[str, str]):
        self.server = f"http://127.0.0.1:{env.get('SERVER_PORT', '3100')}/api/internal/captions"
        self.livekit = f"ws://127.0.0.1:{env.get('LIVEKIT_PORT', '7880')}"
        self.headers = {"authorization": f"Bearer {env['INTERNAL_KEY']}"}
        self.vad = load_model()
        self.transcriber = Transcriber()
        self.results: asyncio.Queue[tuple[str, dict]] = asyncio.Queue()
        self.sessions: dict[str, Session] = {}

    async def _send(self, http: aiohttp.ClientSession) -> None:
        while True:
            meeting_id, segment = await self.results.get()
            # 定稿要进文字稿，后端正在重启就多等几次；中间结果丢了无所谓
            for attempt in range(8 if segment["final"] else 1):
                try:
                    async with http.post(f"{self.server}/segment", json={"meetingId": meeting_id, "segment": segment}) as response:
                        if response.status < 500:
                            break
                except aiohttp.ClientError:
                    pass
                await asyncio.sleep(1)
            else:
                if segment["final"]:
                    log.error("有一句定稿没能交给后端")

    async def _reconcile(self, http: aiohttp.ClientSession) -> None:
        for meeting_id, session in list(self.sessions.items()):
            if session.closed:
                log.info("停止字幕 %s", meeting_id)
                del self.sessions[meeting_id]
                await session.close()
        async with http.post(f"{self.server}/poll", json={"active": list(self.sessions)}) as response:
            response.raise_for_status()
            wanted = {m["meetingId"]: m for m in (await response.json())["meetings"]}
        for meeting_id in self.sessions.keys() - wanted.keys():
            log.info("停止字幕 %s", meeting_id)
            await self.sessions.pop(meeting_id).close()
        for meeting_id, info in wanted.items():
            if session := self.sessions.get(meeting_id):
                session.update(info)
            elif info.get("token"):
                session = Session(self, info)
                await session.connect(self.livekit, info["token"])
                self.sessions[meeting_id] = session
                log.info("开始字幕 %s", meeting_id)

    async def run(self, stop: asyncio.Event) -> None:
        async with aiohttp.ClientSession(headers=self.headers, timeout=aiohttp.ClientTimeout(total=5)) as http:
            sender = asyncio.create_task(self._send(http))
            polled = 0.0
            while not stop.is_set():
                if time.monotonic() - polled >= POLL:
                    polled = time.monotonic()
                    try:
                        await self._reconcile(http)
                    except (aiohttp.ClientError, asyncio.TimeoutError, rtc.ConnectError) as error:
                        log.warning("暂时连不上：%s", error)
                for session in self.sessions.values():
                    session.tick()
                await asyncio.sleep(0.2)
            for session in self.sessions.values():
                await session.close()
            sender.cancel()
        self.transcriber.close()


async def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    # WebRTC 库会把每次网络探测超时都记成错误，太吵
    logging.getLogger("livekit").setLevel(logging.CRITICAL)
    root = Path(__file__).resolve().parents[2]
    env = load_env(root / ".env")
    stop = asyncio.Event()
    for name in (signal.SIGTERM, signal.SIGINT):
        asyncio.get_running_loop().add_signal_handler(name, stop.set)
    log.info("字幕进程启动")
    await App(env).run(stop)


if __name__ == "__main__":
    asyncio.run(main())
    # 识别线程可能还占着显卡，不等它
    os._exit(0)
