"""单线程跑 Whisper：显卡一次只做一件事。

Studio 上还有别的任务会占显卡，识别一句可能从 0.3 秒变成两三秒。这时：
- 定稿优先；识别变慢或有积压时，不再做“边说边出”的中间结果
- 积压时把同一个人前后相接的几句合成一段：Whisper 每次固定处理 30 秒，识别一段和一句几乎一样快
"""
from __future__ import annotations

import gc
import logging
import os
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass
from typing import Callable

import numpy as np

from text import clean

# 模型已经在本机，不联网检查更新
os.environ.setdefault("HF_HUB_OFFLINE", "1")
MODEL = os.environ.get("WHISPER_MODEL", "mlx-community/whisper-large-v3-turbo")
IDLE_UNLOAD = 900

log = logging.getLogger("transcriber")


# 平均每次超过这么久就算慢
SLOW = 0.7
MERGE_SECONDS = 25
# 两句隔得太远就不合并，免得把不相干的话连在一起
MERGE_GAP = 6
PAUSE = np.zeros(int(0.3 * 16_000), np.float32)


@dataclass
class Job:
    id: str
    audio: np.ndarray
    lang: str
    prompt: str | None
    # 识别完成：文字，以及这段话的结束时间
    done: Callable[[str, float], None]
    # 同一场会议里的同一个人才能合并
    speaker: str = ""
    started_at: float = 0.0
    ended_at: float = 0.0

    @property
    def seconds(self) -> float:
        return len(self.audio) / 16_000


def whisper(audio: np.ndarray, lang: str, prompt: str | None, final: bool, busy: bool) -> str:
    import mlx_whisper

    result = mlx_whisper.transcribe(
        audio,
        path_or_hf_repo=MODEL,
        language=None if lang == "auto" else lang,
        initial_prompt=prompt,
        condition_on_previous_text=False,
        without_timestamps=True,
        # 定稿遇到重复或把握太低时换温度重试；中间结果不值得，忙的时候也不重试
        temperature=(0.0, 0.2, 0.4) if final and not busy else 0.0,
        verbose=None,
    )
    return result["text"]


def unload() -> None:
    import mlx.core as mx
    from mlx_whisper.transcribe import ModelHolder

    ModelHolder.model = None
    ModelHolder.model_path = None
    gc.collect()
    mx.clear_cache()


class Transcriber:
    def __init__(self, recognize=whisper, release=unload):
        self._recognize = recognize
        self._release = release
        self._finals: list[Job] = []
        self._partials: OrderedDict[str, Job] = OrderedDict()
        self._cond = threading.Condition()
        self._stopped = False
        self._average = 0.0
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()

    def final(self, job: Job) -> None:
        with self._cond:
            self._partials.pop(job.id, None)
            self._finals.append(job)
            self._cond.notify()

    @property
    def busy(self) -> bool:
        return self._average > SLOW or len(self._finals) >= 2

    def partial(self, job: Job) -> None:
        with self._cond:
            # 同一句只留最新的
            self._partials.pop(job.id, None)
            if self.busy:
                return
            self._partials[job.id] = job
            self._cond.notify()

    def _next(self) -> tuple[list[Job], bool] | None:
        if self._finals:
            return self._take_finals(), True
        if self._partials:
            return [self._partials.popitem(last=False)[1]], False
        return None

    def _take_finals(self) -> list[Job]:
        """取最早的一句；积压时把同一个人紧接着的几句一起带上"""
        first = self._finals.pop(0)
        group = [first]
        if not self._finals or not first.speaker:
            return group
        seconds = first.seconds
        for job in list(self._finals):
            if job.speaker != first.speaker:
                continue
            seconds += job.seconds + 0.3
            same = (job.lang, job.prompt) == (first.lang, first.prompt)
            if not same or seconds > MERGE_SECONDS or job.started_at - group[-1].ended_at > MERGE_GAP:
                break
            group.append(job)
            self._finals.remove(job)
        return group

    def _run(self) -> None:
        loaded = False
        while True:
            with self._cond:
                while not self._stopped and (item := self._next()) is None:
                    if not self._cond.wait(IDLE_UNLOAD) and loaded:
                        self._release()
                        loaded = False
                        self._average = 0.0
                        log.info("长时间没有人说话，释放模型")
                if self._stopped:
                    return
            group, final = item
            first = group[0]
            audio = first.audio
            if len(group) > 1:
                audio = np.concatenate([part for job in group for part in (job.audio, PAUSE)])
            began = time.monotonic()
            try:
                text = clean(self._recognize(audio, first.lang, first.prompt, final, self.busy), first.prompt)
                loaded = True
            except Exception:
                log.exception("识别失败")
                text = ""
            took = time.monotonic() - began
            self._average = took if not self._average else self._average * 0.7 + took * 0.3
            if final:
                log.info("%.1f 秒音频，用时 %.2f 秒，排队 %d%s", len(audio) / 16_000, took, len(self._finals), f"，合并 {len(group)} 句" if len(group) > 1 else "")
            first.done(text, group[-1].ended_at)
            # 并进第一句的那些：撤掉界面上各自的中间结果
            for job in group[1:]:
                job.done("", job.ended_at)

    def close(self) -> None:
        with self._cond:
            self._stopped = True
            self._cond.notify()
