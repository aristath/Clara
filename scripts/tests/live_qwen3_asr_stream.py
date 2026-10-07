"""Run against an idle resident CPU ASR using a supplied test sample."""

import argparse
import asyncio
import base64
import io
import json
import time

import httpx
import numpy as np
import soundfile as sf
from websockets.asyncio.client import connect


async def probe(sample, base, contains):
    samples, rate = sf.read(sample, dtype="float32")
    assert rate == 24000 or rate == 16000
    if samples.ndim > 1:
        samples = samples.mean(axis=1)
    if rate != 16000:
        samples = np.interp(
            np.arange(round(len(samples) * 16000 / rate)) / 16000,
            np.arange(len(samples)) / rate,
            samples,
        )
    pcm = (np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes()
    started = time.monotonic()
    partial_times, text_times, result = [], [], None
    async with connect(base.replace("http", "ws") + "/v1/asr/stream", proxy=None) as socket:
        await socket.send(json.dumps({"chunk_seconds": 1.0}))
        assert json.loads(await socket.recv())["type"] == "ready"

        async def receive():
            nonlocal result
            async for message in socket:
                event = json.loads(message)
                if event["type"] == "partial":
                    partial_times.append(time.monotonic() - started)
                    if event["text"].strip():
                        text_times.append(time.monotonic() - started)
                elif event["type"] == "final":
                    result = event
                    return
                else:
                    raise AssertionError(event["type"])

        receiving = asyncio.create_task(receive())
        for offset in range(0, len(pcm), 32000):
            await socket.send(pcm[offset : offset + 32000])
            await asyncio.sleep(min(1, len(pcm[offset : offset + 32000]) / 32000))
        finish_time = time.monotonic() - started
        await socket.send('{"type":"finish"}')
        await asyncio.wait_for(receiving, 60)
    assert result and contains.lower() in result["text"].lower()
    assert partial_times and partial_times[0] < finish_time
    assert abs(result["durationMs"] - len(pcm) / 32) < 2
    final_tail = time.monotonic() - started - finish_time
    audio = io.BytesIO()
    sf.write(audio, np.frombuffer(pcm, dtype="<i2"), 16000, format="WAV", subtype="PCM_16")
    async with httpx.AsyncClient(timeout=120, trust_env=False) as client:
        response = await client.post(
            base + "/v1/audio/transcriptions",
            json={"audio": base64.b64encode(audio.getvalue()).decode(), "max_new_tokens": 1024},
        )
        response.raise_for_status()
        assert contains.lower() in response.json()["transcript"].lower()
        assert response.json()["transcriptionModel"] == "Qwen3-ASR-0.6B"
        assert response.json()["device"] == "cpu"
        status = (await client.get(base + "/health")).json()
        assert status["resident"] and status["device"] == "cpu"
        for action in ["sleep", "wake"]:
            assert (await client.post(base + "/" + action)).status_code == 404
        # Drop a session while it may be decoding; CPU admission must eventually drain.
        async with connect(base.replace("http", "ws") + "/v1/asr/stream", proxy=None) as socket:
            await socket.send("{}")
            assert json.loads(await socket.recv())["type"] == "ready"
            await socket.send(pcm[:32000])
        for _ in range(120):
            status = (await client.get(base + "/health")).json()
            if not status["active"]:
                break
            await asyncio.sleep(0.25)
        assert not status["active"]
    print(
        json.dumps(
            {
                "ok": True,
                "partials": len(partial_times),
                "first_partial_seconds": round(partial_times[0], 3),
                "first_text_seconds": round(text_times[0], 3) if text_times else None,
                "text": result["text"],
                "language": result["language"],
                "capture_seconds": round(finish_time, 3),
                "final_duration_ms": result["durationMs"],
                "batch_residency_abort": "passed",
                "final_tail_seconds": round(final_tail, 3),
            }
        )
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--sample", required=True)
    parser.add_argument("--base", default="http://127.0.0.1:8894")
    parser.add_argument("--contains", default="Jabra")
    args = parser.parse_args()
    asyncio.run(probe(args.sample, args.base, args.contains))
