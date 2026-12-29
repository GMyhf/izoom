"""单线程跑 Whisper：显卡一次只做一件事。定稿优先，来不及的中间结果直接跳过。"""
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


@dataclass
class Job:
    id: str
    audio: np.ndarray
    lang: str
    prompt: str | None
    done: Callable[[str], None]


def whisper(audio: np.ndarray, lang: str, prompt: str | None, final: bool) -> str:
    import mlx_whisper

    result = mlx_whisper.transcribe(
        audio,
        path_or_hf_repo=MODEL,
        language=None if lang == "auto" else lang,
        initial_prompt=prompt,
        condition_on_previous_text=False,
        without_timestamps=True,
        # 定稿遇到重复或把握太低时换温度重试；中间结果不值得
        temperature=(0.0, 0.2, 0.4) if final else 0.0,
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
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()

    def final(self, job: Job) -> None:
        with self._cond:
            self._partials.pop(job.id, None)
            self._finals.append(job)
            self._cond.notify()

    def partial(self, job: Job) -> None:
        with self._cond:
            # 同一句只留最新的
            self._partials.pop(job.id, None)
            self._partials[job.id] = job
            self._cond.notify()

    def _next(self) -> tuple[Job, bool] | None:
        if self._finals:
            return self._finals.pop(0), True
        if self._partials:
            return self._partials.popitem(last=False)[1], False
        return None

    def _run(self) -> None:
        loaded = False
        while True:
            with self._cond:
                while not self._stopped and (item := self._next()) is None:
                    if not self._cond.wait(IDLE_UNLOAD) and loaded:
                        self._release()
                        loaded = False
                        log.info("长时间没有人说话，释放模型")
                if self._stopped:
                    return
            job, final = item
            began = time.monotonic()
            try:
                text = clean(self._recognize(job.audio, job.lang, job.prompt, final), job.prompt)
                loaded = True
            except Exception:
                log.exception("识别失败")
                text = ""
            if final:
                log.info("%.1f 秒音频，用时 %.2f 秒，排队 %d", len(job.audio) / 16_000, time.monotonic() - began, len(self._finals))
            job.done(text)

    def close(self) -> None:
        with self._cond:
            self._stopped = True
            self._cond.notify()
