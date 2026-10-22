#!/usr/bin/env python3
"""CPU-only loop player. Opus is decoded once into memory; no inference or microphone capture."""

import argparse
import ctypes
import json
import os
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
        if len(result.stdout) % 2 or not 24000 <= len(result.stdout) // 2 <= 5760000:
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


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--file", required=True)
    parser.add_argument("--device", required=True)
    parser.add_argument("--volume", type=float, required=True)
    parser.add_argument("--user", default="")
    args = parser.parse_args()
    if not 0 <= args.volume <= 1:
        raise ValueError("volume must be between 0 and 1")
    die_with_parent()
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
                    if "volume" in command:
                        value = command["volume"]
                        if type(value) not in (int, float) or not 0 <= value <= 1:
                            raise ValueError("Breathing volume must be between 0 and 1")
                        volume = value
            if muted:
                output = bytes(chunk_bytes)
            else:
                output = pcm[offset : offset + chunk_bytes]
                if len(output) < chunk_bytes:
                    output += pcm[: chunk_bytes - len(output)]
                offset = (offset + chunk_bytes) % len(pcm)
                output = scaled_pcm(output, volume)
            player.stdin.write(output)
            player.stdin.flush()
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
