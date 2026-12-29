"""python -m unittest；切句和文字整理用假的检测与识别，真实模型的测试在 Mac 上才跑。"""
import logging
import os
import subprocess
import tempfile
import threading
import time
import unittest
import wave

import numpy as np

from segmenter import FRAME, FRAME_SECONDS, MAX_FRAMES, RATE, Segmenter, Vad, load_model
from text import build_prompt, clean
from transcriber import Job, Transcriber


def frames(pattern: str) -> np.ndarray:
    """v 表示一帧人声，. 表示一帧安静"""
    return np.concatenate([np.full(FRAME, 0.5 if c == "v" else 0.0, np.float32) for c in pattern])


class SegmenterTest(unittest.TestCase):
    def setUp(self):
        self.segmenter = Segmenter(lambda frame: float(frame[0]) * 2)

    def push(self, pattern, now=100.0):
        return self.segmenter.push(frames(pattern), now)

    def finals(self, out):
        return [u for u in out if u.final]

    def test_silence_and_clicks_produce_nothing(self):
        self.assertEqual(self.push("." * 200 + "vv" + "." * 50 + "vvvvv" + "." * 50), [])

    def test_one_sentence_with_preroll_and_time(self):
        out = self.finals(self.push("." * 50 + "v" * 30 + "." * 30))
        self.assertEqual(len(out), 1)
        # 起点往前多留一点，终点含停顿
        self.assertAlmostEqual(out[0].started_at, 100 - (30 + 30 + 7) * FRAME_SECONDS, places=3)
        self.assertEqual(len(out[0].audio), 55 * FRAME)

    def test_short_pause_does_not_split(self):
        self.assertEqual(len(self.finals(self.push("v" * 20 + "." * 10 + "v" * 20 + "." * 20))), 1)
        self.assertEqual(len(self.finals(self.push("v" * 20 + "." * 20 + "v" * 20 + "." * 20))), 2)

    def test_partials_share_id_with_final(self):
        out = self.push("v" * 120 + "." * 20)
        self.assertGreaterEqual(len(out), 3)
        self.assertEqual({u.id for u in out}, {out[0].id})
        self.assertEqual([u.final for u in out], [False] * (len(out) - 1) + [True])

    def test_long_speech_splits_at_quiet_point_without_losing_audio(self):
        out = self.finals(self.push("v" * (MAX_FRAMES - 60) + "." * 8 + "v" * 200 + "." * 20))
        self.assertEqual(len(out), 2)
        self.assertNotEqual(out[0].id, out[1].id)
        self.assertAlmostEqual(out[1].started_at, out[0].ended_at, places=6)
        self.assertEqual(sum(len(u.audio) for u in out), (MAX_FRAMES - 60 + 8 + 200 + 18) * FRAME)

    def test_flush_and_arbitrary_chunk_sizes(self):
        audio = frames("." * 5 + "v" * 40)
        for i in range(0, len(audio), 160):
            self.segmenter.push(audio[i : i + 160], 0)
        self.assertTrue(self.segmenter.speaking)
        self.assertEqual(len(self.segmenter.flush()), 1)
        self.assertEqual(self.segmenter.flush(), [])


class TextTest(unittest.TestCase):
    def test_boilerplate_removed(self):
        for text in ("请不吝点赞 订阅 转发 打赏支持明镜与点点栏目", "明镜需要您的支持 欢迎订阅明镜", "字幕由Amara.org社区提供", "谢谢观看!", "Thank you for watching."):
            self.assertEqual(clean(text), "", text)

    def test_normal_speech_kept(self):
        for text in ("谢谢大家。", "这个点赞功能下周上线。", "Let's start with chapter 3, please."):
            self.assertEqual(clean(text), text)

    def test_simplified_and_punctuation(self):
        self.assertEqual(clean("我們開始吧!今天三件事,考試、作業."), "我们开始吧！今天三件事，考试、作业。")
        self.assertEqual(clean("版本是 3.14, 时间 10:30"), "版本是 3.14, 时间 10:30")

    def test_loops_and_noise(self):
        self.assertEqual(clean("掌握因" + "核" * 80), "掌握因核")
        self.assertEqual(clean(" 。.. "), "")

    def test_prompt_echo(self):
        prompt = build_prompt("zh", "周会", "二叉搜索树、OpenJudge")
        self.assertEqual(clean("以下是普通话会议的记录,使用简体中文和标点符号。", prompt), "")
        self.assertEqual(clean("二叉搜索树", prompt), "二叉搜索树")
        self.assertLess(len(build_prompt("zh", "题" * 100, "词" * 1000)), 300)


class TranscriberTest(unittest.TestCase):
    def setUp(self):
        self.gate, self.calls, self.results = threading.Event(), [], []
        self.delay = 0.0

        def recognize(audio, lang, prompt, final, busy):
            self.gate.wait(5)
            time.sleep(self.delay)
            self.calls.append((round(len(audio) / RATE, 1), final, busy))
            return f"第{len(self.calls)}次"

        self.t = Transcriber(recognize, lambda: None)
        self.addCleanup(self.t.close)

    def job(self, id, seconds=1.0, speaker="m/a", at=0.0, lang="zh"):
        audio = np.zeros(int(seconds * RATE), np.float32)
        return Job(id, audio, lang, None, lambda text, end: self.results.append((id, text, end)), speaker, at, at + seconds)

    def wait(self, count):
        for _ in range(500):
            if len(self.results) >= count:
                return
            time.sleep(0.01)
        self.fail(f"只等到 {self.results}")

    def block(self):
        """占住识别线程，好让后面的任务排起队"""
        self.t.partial(self.job("占位", 0.1, "m/z"))
        time.sleep(0.05)

    def test_finals_first_and_only_latest_partial(self):
        self.block()
        self.t.partial(self.job("a", 1))
        self.t.partial(self.job("a", 2))
        self.t.partial(self.job("b", 3))
        self.t.final(self.job("b", 4))
        self.gate.set()
        self.wait(3)
        self.assertEqual([c[:2] for c in self.calls], [(0.1, False), (4.0, True), (2.0, False)])

    def test_backlog_merges_same_speaker(self):
        self.block()
        self.t.final(self.job("a1", 2, at=10))
        self.t.final(self.job("b1", 1, "m/b", at=11))
        self.t.final(self.job("a2", 3, at=13))
        self.t.final(self.job("a3", 1, at=17))
        self.gate.set()
        self.wait(5)
        # a 的三句合成一次（含停顿），b 单独一次
        self.assertEqual([c[0] for c in self.calls], [0.1, 6.9, 1.0])
        self.assertEqual(self.results[1:], [("a1", "第2次", 18), ("a2", "", 16), ("a3", "", 18), ("b1", "第3次", 12)])

    def test_no_merge_when_far_apart_too_long_or_other_language(self):
        self.block()
        self.t.final(self.job("a1", 2, at=0))
        self.t.final(self.job("a2", 2, at=30))
        self.t.final(self.job("c1", 15, "m/c", at=0))
        self.t.final(self.job("c2", 15, "m/c", at=15))
        self.t.final(self.job("d1", 1, "m/d", at=0))
        self.t.final(self.job("d2", 1, "m/d", at=1, lang="en"))
        self.gate.set()
        self.wait(7)
        self.assertEqual([c[0] for c in self.calls], [0.1, 2.0, 2.0, 15.0, 15.0, 1.0, 1.0])
        self.assertTrue(all(text for _, text, _ in self.results))

    def test_partials_pause_while_slow_and_resume(self):
        self.gate.set()
        self.delay = 0.9
        self.t.final(self.job("a", 1))
        self.wait(1)
        self.t.partial(self.job("b", 1))
        time.sleep(0.1)
        self.assertTrue(self.t.busy)
        self.assertEqual(len(self.results), 1)
        # 显卡空下来，几句之后恢复
        self.delay = 0.0
        for i in range(3):
            self.t.final(self.job(f"c{i}", 1))
            self.wait(2 + i)
        self.assertFalse(self.t.busy)
        self.t.partial(self.job("d", 1))
        self.wait(5)

    def test_failure_does_not_stop_the_thread(self):
        results = []

        def recognize(audio, *_):
            if len(audio) == 1:
                raise RuntimeError("boom")
            return "好的"

        logging.disable(logging.CRITICAL)
        self.addCleanup(logging.disable, logging.NOTSET)
        t = Transcriber(recognize, lambda: None)
        for n in (1, 2):
            t.final(Job(str(n), np.zeros(n), "zh", None, lambda text, _: results.append(text)))
        for _ in range(200):
            if len(results) == 2:
                break
            time.sleep(0.01)
        self.assertEqual(results, ["", "好的"])
        t.close()


@unittest.skipUnless(os.environ.get("IZOOM_REAL_MODEL"), "需要 Mac 上的模型：IZOOM_REAL_MODEL=1")
class RealModelTest(unittest.TestCase):
    SENTENCES = [
        ("二叉搜索树的中序遍历结果是一个递增序列。", ("二叉搜索树", "中序遍历")),
        ("期末考试定在一月八号下午两点。", ("期末考试", "下午")),
        ("OpenJudge 的新版本下周二晚上停机。", ("OpenJudge", "停机")),
    ]

    def test_speech_in_noise_and_silence(self):
        rng = np.random.default_rng(0)
        noise = lambda seconds: rng.normal(0, 0.003, int(seconds * RATE)).astype(np.float32)
        parts = [noise(3)]
        with tempfile.TemporaryDirectory() as folder:
            for i, (sentence, _) in enumerate(self.SENTENCES):
                file = f"{folder}/{i}.wav"
                subprocess.run(["say", "-v", "Tingting", "-o", file, "--data-format=LEI16@16000", sentence], check=True)
                with wave.open(file) as w:
                    voice = np.frombuffer(w.readframes(w.getnframes()), np.int16).astype(np.float32) / 32768
                parts += [voice + noise(len(voice) / RATE)[: len(voice)], noise(4)]
        segmenter = Segmenter(Vad(load_model()))
        finals = [u for u in segmenter.push(np.concatenate(parts), 0) if u.final] + segmenter.flush()
        self.assertEqual(len(finals), len(self.SENTENCES), "静音和底噪不应产生句子")

        prompt = build_prompt("zh", "数据结构课", "二叉搜索树、中序遍历、OpenJudge")
        t = Transcriber()
        for utterance, (sentence, words) in zip(finals, self.SENTENCES):
            texts, done = [], threading.Event()
            t.final(Job(utterance.id, utterance.audio, "zh", prompt, lambda text, _: (texts.append(text), done.set())))
            self.assertTrue(done.wait(30))
            print(f"\n原文 {sentence}\n识别 {texts[0]}")
            for word in words:
                self.assertIn(word, texts[0])
        t.close()


if __name__ == "__main__":
    unittest.main()
