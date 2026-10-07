#!/usr/bin/env python3
"""CPU-only configurable keyword spotting and speech activity over mono 16k PCM.

Input: one JSON configuration line, then fixed 80 ms little-endian int16 frames.
Output: bounded JSON ready/frame messages. Microphone audio is never written to disk.
"""

import ctypes
import json
import os
import re
import signal
import sys
import tempfile
from contextlib import ExitStack
from pathlib import Path

FRAME_BYTES = 2560
MODEL_NAME = "sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01"


def phrase(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z][A-Za-z ':-]{0,63}", value):
        raise ValueError("Wake phrase must be 1-64 English letters, spaces or punctuation")
    return value.strip()


def read_frame(source):
    data = bytearray()
    while len(data) < FRAME_BYTES:
        part = source.read(FRAME_BYTES - len(data))
        if not part:
            if data:
                raise ValueError("Truncated microphone PCM frame")
            return None
        data.extend(part)
    return bytes(data)


def emit(value):
    print(json.dumps(value, separators=(",", ":")), flush=True)


def main():
    import numpy as np
    import sherpa_onnx

    config_line = sys.stdin.buffer.readline(4097)
    if len(config_line) > 4096 or not config_line.endswith(b"\n"):
        raise ValueError("Invalid detector configuration")
    config = json.loads(config_line)
    wake_phrase = phrase(config.get("phrase", "Clara"))
    root = Path(os.environ.get("CLARA_WAKE_ROOT", str(Path.home() / "clara-wakeword")))
    mode = config.get("mode", "wake")
    if mode not in ("wake", "always-on"):
        raise ValueError("Invalid listening mode")
    threshold = config.get("threshold", 0.1)
    if not isinstance(threshold, (int, float)) or not 0.1 <= threshold <= 0.9:
        raise ValueError("Wake sensitivity threshold must be 0.1-0.9")
    with ExitStack() as stack:
        detector = None
        stream = None
        if mode == "wake":
            import sentencepiece as spm

            model = root / MODEL_NAME
            tokenizer = spm.SentencePieceProcessor(model_file=str(model / "bpe.model"))
            tokens = tokenizer.encode(wake_phrase.upper(), out_type=str)
            if "<unk>" in tokens:
                raise ValueError("Wake phrase cannot be represented by the detector")
            keyword_file = stack.enter_context(
                tempfile.NamedTemporaryFile(mode="w", suffix=".keywords", encoding="utf8")
            )
            keyword_file.write(" ".join(tokens) + " @wake\n")
            keyword_file.flush()
            detector = sherpa_onnx.KeywordSpotter(
                tokens=str(model / "tokens.txt"),
                encoder=str(model / "encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx"),
                decoder=str(model / "decoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx"),
                joiner=str(model / "joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx"),
                keywords_file=keyword_file.name,
                num_threads=2,
                provider="cpu",
                keywords_threshold=float(threshold),
                keywords_score=1.5,
                num_trailing_blanks=1,
            )
            stream = detector.create_stream()
        vad_config = sherpa_onnx.VadModelConfig()
        vad_config.silero_vad.model = str(root / "silero_vad.onnx")
        vad_config.silero_vad.threshold = 0.5
        vad_config.silero_vad.min_speech_duration = 0.16
        vad_config.silero_vad.min_silence_duration = 0.32
        vad_config.silero_vad.max_speech_duration = 120
        vad_config.sample_rate = 16000
        vad_config.num_threads = 1
        vad_config.provider = "cpu"
        vad = sherpa_onnx.VoiceActivityDetector(vad_config, buffer_size_in_seconds=3)
        emit({"type": "ready", "provider": "cpu", "phrase": wake_phrase})
        index = 0
        while (frame := read_frame(sys.stdin.buffer)) is not None:
            samples = np.frombuffer(frame, dtype="<i2").astype(np.float32) / 32768
            wake = False
            if detector is not None:
                stream.accept_waveform(16000, samples)
                while detector.is_ready(stream):
                    detector.decode_stream(stream)
                wake = bool(detector.get_result(stream))
                if wake:
                    detector.reset_stream(stream)
            vad.accept_waveform(samples)
            while not vad.empty():
                vad.pop()
            emit(
                {"type": "frame", "index": index, "wake": wake, "speech": vad.is_speech_detected()}
            )
            index += 1


if __name__ == "__main__":
    expected_parent = int(os.environ.get("CLARA_PARENT_PID", os.getppid()))
    if ctypes.CDLL(None).prctl(1, signal.SIGKILL, 0, 0, 0) != 0 or os.getppid() != expected_parent:
        raise SystemExit("Cannot arm detector parent-death protection")
    if len(sys.argv) > 1 and sys.argv[1] == "--capture":
        # Preserve parent-death protection across exec for the host microphone
        # process as well, including abrupt Node/service termination.
        os.execvp("parec", ["parec", *sys.argv[2:]])
    main()
