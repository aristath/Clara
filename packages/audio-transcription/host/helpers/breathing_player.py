#!/usr/bin/env python3
"""Sample loop player. Decode once, choose fresh sequences per cycle, with no inference."""

import argparse
import ctypes
import json
import os
import random
import select
import signal
import struct
import subprocess
import sys
import time
import wave


def die_with_parent():
    parent = os.getppid()
    if ctypes.CDLL(None).prctl(1, signal.SIGTERM, 0, 0, 0) != 0:
        raise RuntimeError("Cannot protect breathing playback from orphaning")
    if parent == 1 or os.getppid() != parent:
        raise RuntimeError("Breathing playback parent exited")


def load_pcm(path):
    if str(path).endswith(".opus"):
        result = subprocess.run(
            [
                "ffmpeg",
                "-nostdin",
                "-v",
                "error",
                "-xerror",
                "-i",
                str(path),
                "-map",
                "0:a:0",
                "-ac",
                "1",
                "-ar",
                "48000",
                "-f",
                "s16le",
                "pipe:1",
            ],
            capture_output=True,
            check=True,
            timeout=30,
            preexec_fn=die_with_parent,
        )
        if len(result.stdout) % 2 or not 1 <= len(result.stdout) // 2 <= 8640000:
            raise ValueError("Invalid breathing preset length")
        return result.stdout
    with wave.open(path, "rb") as audio:
        if (audio.getnchannels(), audio.getsampwidth(), audio.getframerate()) != (1, 2, 48000):
            raise ValueError("Breathing playback requires mono 48 kHz PCM16")
        if not 24000 <= audio.getnframes() <= 5760000:
            raise ValueError("Invalid breathing preset length")
        return audio.readframes(audio.getnframes())


def scaled_pcm(data, volume):
    if volume == 0:
        return bytes(len(data))
    samples = struct.unpack(f"<{len(data) // 2}h", data)
    return struct.pack(f"<{len(samples)}h", *(round(sample * volume) for sample in samples))


class GainEnvelope:
    """Linear sample gain ramp, independent of recording and loop boundaries."""

    def __init__(self, fade_in_ms=0):
        self.gain = 0.0 if fade_in_ms else 1.0
        self.target = 1.0
        self.remaining = round(fade_in_ms * 48)
        self.increment = (self.target - self.gain) / self.remaining if self.remaining else 0

    def fade_out(self, milliseconds):
        self.target = 0.0
        self.remaining = max(1, round(milliseconds * 48))
        self.increment = -self.gain / self.remaining

    def apply(self, data, volume):
        samples = struct.unpack(f"<{len(data) // 2}h", data)
        output = []
        for sample in samples:
            if self.remaining:
                self.gain += self.increment
                self.remaining -= 1
                if not self.remaining:
                    self.gain = self.target
            output.append(round(sample * volume * self.gain))
        return struct.pack(f"<{len(output)}h", *output)

    @property
    def finished(self):
        return self.target == 0 and self.remaining == 0


class SequenceSource:
    """Decode referenced samples once; redraw every oneOf and alternative take per cycle."""

    def __init__(self, manifest, choose=random.choice):
        self.choose = choose
        self.name = manifest["name"]
        self.presets = manifest["presets"]
        self.recordings = manifest["recordings"]
        self.pcm = {path: load_pcm(path) for paths in self.recordings.values() for path in paths}
        self.previous = {}
        minimum, maximum = self.bounds(self.name)
        if minimum < 48000 or maximum > 11520000:
            raise ValueError("Every looping preset cycle must last 0.5-120 seconds")
        self.cycle = b""
        self.offset = 0

    def bounds(self, name):
        if name not in self.presets:
            lengths = [len(self.pcm[path]) for path in self.recordings[name]]
            return min(lengths), max(lengths)
        minimum = maximum = 0
        for step in self.presets[name]:
            if step["type"] == "pause":
                low = high = round(step["milliseconds"] * 48) * 2
            elif step["type"] == "oneOf":
                bounds = [self.bounds(choice) for choice in step["names"]]
                low, high = min(v[0] for v in bounds), max(v[1] for v in bounds)
            else:
                low, high = self.bounds(step["name"])
            minimum += low
            maximum += high
        return minimum, maximum

    def expand(self, name):
        if name in self.presets:
            chunks = []
            for step in self.presets[name]:
                if step["type"] == "pause":
                    chunks.append(bytes(round(step["milliseconds"] * 48) * 2))
                else:
                    selected = (
                        self.choose(step["names"]) if step["type"] == "oneOf" else step["name"]
                    )
                    chunks.append(self.expand(selected))
            return b"".join(chunks)
        variants = self.recordings[name]
        selected = self.choose(variants)
        if len(variants) > 1 and self.previous.get(name) == selected:
            selected = variants[(variants.index(selected) + 1) % len(variants)]
        self.previous[name] = selected
        return self.pcm[selected]

    def next_cycle(self):
        cycle = self.expand(self.name)
        if not 48000 <= len(cycle) <= 11520000:
            raise ValueError("A looping preset cycle must last 0.5-120 seconds")
        return cycle

    def read(self, count):
        chunks = []
        while count:
            if self.offset == len(self.cycle):
                self.cycle = self.next_cycle()
                self.offset = 0
            take = min(count, len(self.cycle) - self.offset)
            chunks.append(self.cycle[self.offset : self.offset + take])
            self.offset += take
            count -= take
        return b"".join(chunks)


def main():
    parser = argparse.ArgumentParser()
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--file")
    source.add_argument("--sequence")
    parser.add_argument("--device", required=True)
    parser.add_argument("--volume", type=float, required=True)
    parser.add_argument("--user", default="")
    parser.add_argument("--fade-in-ms", type=int, default=0)
    args = parser.parse_args()
    if not 0 <= args.volume <= 1:
        raise ValueError("volume must be between 0 and 1")
    if not 0 <= args.fade_in_ms <= 10000:
        raise ValueError("Invalid breathing fade duration")
    envelope = GainEnvelope(args.fade_in_ms)
    die_with_parent()
    sequence = None
    if args.sequence:
        with open(args.sequence, encoding="utf-8") as manifest:
            sequence = SequenceSource(json.load(manifest))
        sequence.cycle = sequence.next_cycle()
        pcm = b""
    else:
        pcm = load_pcm(args.file)
    player = subprocess.Popen(
        [
            "pacat",
            "--playback",
            "--raw",
            "--format=s16le",
            "--rate=48000",
            "--channels=1",
            f"--device={args.device}",
            "--client-name=Clara",
            "--stream-name=Clara breathing",
            # PCM already includes gain; never inherit the speech stream's saved gain.
            "--volume=65536",
            f"--property=clara.user.id={args.user}",
            "--latency-msec=60",
            "--process-time-msec=20",
            "--property=node.dont-fallback=true",
            "--property=node.dont-reconnect=true",
        ],
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
        stderr=sys.stderr,
        preexec_fn=die_with_parent,
    )
    running = True

    def stop(_signum, _frame):
        nonlocal running
        running = False
        player.terminate()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    muted = False
    volume = args.volume
    offset = 0
    pending = b""
    deadline = time.monotonic()
    chunk_bytes = 1920  # 20 ms; bounded writes keep control changes responsive.
    try:
        # Confirm only after pacat has had an opportunity to reject the selected sink.
        time.sleep(0.15)
        if player.poll() is not None:
            raise RuntimeError("Selected breathing output could not be opened")
        print(json.dumps({"ready": True}), flush=True)
        while running:
            if player.poll() is not None:
                raise RuntimeError("Breathing audio output disconnected")
            if select.select([sys.stdin.buffer], [], [], 0)[0]:
                chunk = os.read(sys.stdin.fileno(), 4096)
                if not chunk:
                    break
                pending += chunk
                if len(pending) > 8192:
                    raise ValueError("Breathing control message exceeds limit")
                while b"\n" in pending:
                    line, pending = pending.split(b"\n", 1)
                    command = json.loads(line)
                    muted = command.get("muted", muted)
                    if "fadeOutMilliseconds" in command:
                        value = command["fadeOutMilliseconds"]
                        if type(value) not in (int, float) or not 0 < value <= 10000:
                            raise ValueError("Invalid breathing fade duration")
                        envelope.fade_out(value)
                    if "volume" in command:
                        value = command["volume"]
                        if type(value) not in (int, float) or not 0 <= value <= 1:
                            raise ValueError("Breathing volume must be between 0 and 1")
                        volume = value
            if muted:
                output = bytes(chunk_bytes)
            elif sequence is not None:
                output = sequence.read(chunk_bytes)
            else:
                output = pcm[offset : offset + chunk_bytes]
                if len(output) < chunk_bytes:
                    output += pcm[: chunk_bytes - len(output)]
                offset = (offset + chunk_bytes) % len(pcm)
            output = envelope.apply(output, volume)
            player.stdin.write(output)
            player.stdin.flush()
            if envelope.finished:
                # Let the bounded PulseAudio queue play the end of the fade before closing.
                time.sleep(0.08)
                break
            deadline = max(deadline + 0.02, time.monotonic())
            time.sleep(max(0, deadline - time.monotonic()))
    finally:
        player.terminate()
        try:
            player.wait(timeout=2)
        except subprocess.TimeoutExpired:
            player.kill()
            player.wait()


if __name__ == "__main__":
    main()
