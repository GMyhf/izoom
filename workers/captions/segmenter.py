"""把一个人的连续音频切成一句一句。没有人声的部分一律丢掉：Whisper 遇到静音会编出句子。"""
from __future__ import annotations

import uuid
from collections import deque
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import onnxruntime as ort

RATE = 16_000
FRAME = 512  # 32 毫秒，模型规定的长度
FRAME_SECONDS = FRAME / RATE
CONTEXT = 64

START, STOP = 0.5, 0.35
START_FRAMES = 3  # 连续约 0.1 秒像人声才算开始
STOP_FRAMES = 18  # 停顿约 0.6 秒算一句结束
PREROLL = 10  # 往前多留约 0.3 秒，免得切掉第一个字
MIN_VOICED = 8  # 人声不足约 0.25 秒的当作杂音
MAX_FRAMES = int(20 / FRAME_SECONDS)  # 一口气说太久时强制断开
PARTIAL_EVERY = int(1.2 / FRAME_SECONDS)


def load_model(path: Path = Path(__file__).with_name("silero_vad.onnx")) -> ort.InferenceSession:
    options = ort.SessionOptions()
    options.inter_op_num_threads = options.intra_op_num_threads = 1
    return ort.InferenceSession(str(path), options, providers=["CPUExecutionProvider"])


class Vad:
    """带状态的人声检测；每个说话人一个，模型共用。"""

    def __init__(self, model: ort.InferenceSession):
        self._model = model
        self._state = np.zeros((2, 1, 128), np.float32)
        self._context = np.zeros(CONTEXT, np.float32)

    def __call__(self, frame: np.ndarray) -> float:
        audio = np.concatenate([self._context, frame])[None].astype(np.float32)
        inputs = {"input": audio, "state": self._state}
        if any(i.name == "sr" for i in self._model.get_inputs()):
            inputs["sr"] = np.array(RATE, np.int64)
        prob, self._state = self._model.run(None, inputs)
        self._context = frame[-CONTEXT:]
        return float(np.asarray(prob).reshape(-1)[0])


@dataclass
class Utterance:
    id: str
    audio: np.ndarray
    started_at: float
    ended_at: float
    final: bool


class Segmenter:
    def __init__(self, vad):
        self._vad = vad
        self._rest = np.zeros(0, np.float32)
        self._recent: deque[np.ndarray] = deque(maxlen=PREROLL)
        self._voiced_run = 0
        self._reset()

    def _reset(self) -> None:
        self._id = ""
        self._frames: list[np.ndarray] = []
        self._probs: list[float] = []
        self._started_at = 0.0
        self._silence = 0
        self._last_partial = 0

    @property
    def speaking(self) -> bool:
        return bool(self._id)

    def push(self, samples: np.ndarray, now: float) -> list[Utterance]:
        """now 是这批采样结束时的时间（秒）"""
        self._rest = np.concatenate([self._rest, samples])
        out: list[Utterance] = []
        count = len(self._rest) // FRAME
        tail = (len(self._rest) - count * FRAME) / RATE
        for i in range(count):
            frame = self._rest[i * FRAME : (i + 1) * FRAME]
            out += self._frame(frame, now - tail - (count - 1 - i) * FRAME_SECONDS)
        self._rest = self._rest[count * FRAME :].copy()
        return out

    def _frame(self, frame: np.ndarray, now: float) -> list[Utterance]:
        prob = self._vad(frame)
        if not self.speaking:
            self._recent.append(frame)
            self._voiced_run = self._voiced_run + 1 if prob >= START else 0
            if self._voiced_run >= START_FRAMES:
                self._id = uuid.uuid4().hex
                self._frames = list(self._recent)
                self._probs = [0.0] * (len(self._frames) - START_FRAMES) + [prob] * START_FRAMES
                self._started_at = now - len(self._frames) * FRAME_SECONDS
                self._recent.clear()
                self._voiced_run = 0
            return []

        self._frames.append(frame)
        self._probs.append(prob)
        self._silence = self._silence + 1 if prob < STOP else 0
        if self._silence >= STOP_FRAMES:
            return self.flush()
        if len(self._frames) >= MAX_FRAMES:
            return self._split()
        if len(self._frames) - self._last_partial >= PARTIAL_EVERY and self._voiced() >= MIN_VOICED:
            self._last_partial = len(self._frames)
            return [self._utterance(len(self._frames), final=False)]
        return []

    def _voiced(self, end: int | None = None) -> int:
        return sum(p >= START for p in self._probs[:end])

    def _utterance(self, end: int, final: bool) -> Utterance:
        return Utterance(self._id, np.concatenate(self._frames[:end]), self._started_at, self._started_at + end * FRAME_SECONDS, final)

    def _split(self) -> list[Utterance]:
        """在最近 5 秒里最安静的地方断开，后半段接着算下一句"""
        window = int(5 / FRAME_SECONDS)
        probs = np.convolve(self._probs[-window:], np.ones(5) / 5, "same")
        cut = len(self._probs) - window + int(np.argmin(probs[5:-5])) + 5
        done = self._utterance(cut, final=True)
        frames, rest = self._frames[cut:], self._probs[cut:]
        started = self._started_at + cut * FRAME_SECONDS
        self._reset()
        self._id, self._frames, self._probs, self._started_at = uuid.uuid4().hex, frames, rest, started
        return [done]

    def flush(self) -> list[Utterance]:
        """说话人停下、静音或离开：交出手里这句"""
        if not self.speaking:
            return []
        out = [self._utterance(len(self._frames), final=True)] if self._voiced() >= MIN_VOICED else []
        self._reset()
        return out
