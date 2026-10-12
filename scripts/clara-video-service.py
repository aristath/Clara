#!/usr/bin/env python3
"""Loopback MiniMax H3 job service; ComfyUI/XPU lives only for an active job."""

import argparse
import base64
import hashlib
import json
import math
import os
import re
import signal
import subprocess
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

MODEL = "minimax_h3_ref2va_pruned-Q4_K_M.gguf"
ENCODER = "qwen3vl_32b_minimax_h3-Q4_K_M.gguf"
FPS = 24
TERMINAL = {"succeeded", "failed", "cancelled", "unknown"}


def atomic_json(path, data):
    temporary = path.with_suffix(".tmp")
    with temporary.open("w") as stream:
        json.dump(data, stream, indent=2)
        stream.write("\n")
        stream.flush()
        os.fsync(stream.fileno())
    temporary.replace(path)


def validate_input(value):
    if not isinstance(value, dict):
        raise ValueError("Request must be an object")
    allowed = {
        "id",
        "prompt",
        "width",
        "height",
        "duration_seconds",
        "steps",
        "seed",
        "reference",
        "profile",
        "include_audio",
    }
    if set(value) - allowed:
        raise ValueError("Unknown generation option")
    if type(value.get("include_audio", True)) is not bool:
        raise ValueError("include_audio must be a boolean")
    if not isinstance(value.get("id"), str) or not re.fullmatch(
        r"[a-zA-Z0-9_-]{1,100}", value["id"]
    ):
        raise ValueError("Invalid job ID")
    if (
        not isinstance(value.get("prompt"), str)
        or not value["prompt"].strip()
        or len(value["prompt"]) > 16000
    ):
        raise ValueError("Prompt must contain 1-16000 characters")
    for name, low, high in [
        ("width", 256, 1536),
        ("height", 256, 1536),
        ("steps", 1, 30),
        ("seed", 0, 2147483647),
    ]:
        number = value.get(name)
        if type(number) is not int or not low <= number <= high:
            raise ValueError(f"Invalid {name}")
    if value["width"] % 32 or value["height"] % 32 or value["width"] * value["height"] > 1024 * 608:
        raise ValueError("Dimensions must be multiples of 32, at most 622592 pixels")
    duration = value.get("duration_seconds")
    if type(duration) not in (int, float) or not math.isfinite(duration) or not 1 <= duration <= 10:
        raise ValueError("Duration must be 1-10 seconds")
    if abs(duration * FPS - round(duration * FPS)) > 1e-6:
        raise ValueError("Duration must represent a whole number of frames at 24 fps")
    reference = value.get("reference")
    if reference is not None:
        if not isinstance(reference, dict) or set(reference) != {"mime", "base64"}:
            raise ValueError("Invalid reference")
        if reference["mime"] not in {"image/png", "image/jpeg", "image/webp"}:
            raise ValueError("Unsupported reference image")
        if not isinstance(reference["base64"], str) or len(reference["base64"]) > 28_000_000:
            raise ValueError("Reference image too large")
        data = base64.b64decode(reference["base64"], validate=True)
        if not 0 < len(data) <= 20 * 1024 * 1024:
            raise ValueError("Reference image must be at most 20 MiB")
        signatures = {
            "image/png": data.startswith(b"\x89PNG\r\n\x1a\n"),
            "image/jpeg": data.startswith(b"\xff\xd8\xff"),
            "image/webp": data[:4] == b"RIFF" and data[8:12] == b"WEBP",
        }
        if not signatures[reference["mime"]]:
            raise ValueError("Reference MIME does not match image bytes")
    profile = value.get("profile")
    if profile is not None and (not isinstance(profile, dict) or len(json.dumps(profile)) > 32000):
        raise ValueError("Invalid visual profile snapshot")
    return value


def workflow(settings, prefix, reference_name=None):
    frames = round(settings["duration_seconds"] * FPS)
    native_frames = frames + (5 - frames) % 17
    graph = {}

    def node(key, kind, **inputs):
        graph[str(key)] = {"class_type": kind, "inputs": inputs}

    node(1, "H3GGUFModelLoader")
    node(2, "H3GGUFTextLoader")
    node(3, "VAELoader", vae_name="minimax_h3_video_vae_fp16.safetensors")
    refs = {}
    if reference_name:
        node(4, "LoadImage", image=reference_name)
        refs["ref_images.ref_image_1"] = ["4", 0]
    node(
        5,
        "MiniMaxH3ReferenceToVideo",
        clip=["2", 0],
        vae=["3", 0],
        prompt=settings["prompt"],
        width=settings["width"],
        height=settings["height"],
        length=native_frames,
        ref_image_size="match",
        **refs,
    )
    node(6, "ConditioningZeroOut", conditioning=["5", 0])
    node(
        7,
        "KSampler",
        model=["1", 0],
        seed=settings["seed"],
        steps=settings["steps"],
        cfg=1.0,
        sampler_name="euler",
        scheduler="simple",
        positive=["5", 0],
        negative=["6", 0],
        latent_image=["5", 1],
        denoise=1.0,
    )
    node(8, "LTXVSeparateAVLatent", av_latent=["7", 0])
    node(
        9,
        "VAEDecodeTiled",
        samples=["8", 0],
        vae=["3", 0],
        tile_size=256,
        overlap=64,
        temporal_size=32,
        temporal_overlap=8,
    )
    node(10, "ImageFromBatch", image=["9", 0], batch_index=0, length=frames)
    node(11, "SaveImage", images=["10", 0], filename_prefix=prefix + "/frames/frame")
    if settings.get("include_audio", True):
        node(12, "VAELoader", vae_name="minimax_h3_audio_vae_fp32.safetensors")
        node(13, "VAEDecodeAudio", samples=["8", 1], vae=["12", 0])
        node(14, "SaveAudio", audio=["13", 0], filename_prefix=prefix + "/audio/soundtrack")
    return graph, frames, native_frames


def export_command(ffmpeg, listing, video, frames, audio=None):
    command = [
        str(ffmpeg),
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "concat",
        "-safe",
        "0",
        "-r",
        str(FPS),
        "-i",
        str(listing),
    ]
    if audio is None:
        command += ["-an"]
    else:
        duration = str(frames / FPS)
        command += [
            "-i",
            str(audio),
            "-map",
            "0:v:0",
            "-map",
            "1:a:0",
            "-af",
            f"apad,atrim=end={duration},asetpts=PTS-STARTPTS",
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-t",
            duration,
        ]
    return [
        *command,
        "-c:v",
        "libx264",
        "-crf",
        "18",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        str(video),
    ]


def validate_output(probe, settings, frames):
    streams = probe["streams"]
    videos = [stream for stream in streams if stream["codec_type"] == "video"]
    audio = [stream for stream in streams if stream["codec_type"] == "audio"]
    include_audio = settings.get("include_audio", True)
    if (
        len(videos) != 1
        or len(audio) != int(include_audio)
        or len(streams) != 1 + int(include_audio)
    ):
        raise RuntimeError("Unexpected MP4 streams; requested audio must not be silently omitted")
    video = videos[0]
    if video["width"] != settings["width"] or video["height"] != settings["height"]:
        raise RuntimeError("Unexpected MP4 dimensions")
    duration = frames / FPS
    if int(video["nb_frames"]) != frames or abs(float(video["duration"]) - duration) > 0.01:
        raise RuntimeError("Unexpected MP4 video duration or frame count")
    if abs(float(probe["format"]["duration"]) - duration) > 0.01:
        raise RuntimeError("Unexpected MP4 container duration")
    if audio:
        track = audio[0]
        if track["codec_name"] != "aac" or int(track["channels"]) not in (1, 2):
            raise RuntimeError("Unexpected MP4 audio codec or channels")
        if abs(float(track["duration"]) - duration) > 1024 / int(track["sample_rate"]) + 0.01:
            raise RuntimeError("MP4 audio does not cover the requested video duration")
    return audio[0] if audio else None


class VideoService:
    def __init__(self, root):
        self.root = root.resolve()
        self.jobs_dir = self.root / "video-jobs"
        self.jobs_dir.mkdir(parents=True, exist_ok=True)
        self.lock = threading.RLock()
        self.active = None
        self.cancel = threading.Event()
        self.worker = None
        self.url = "http://127.0.0.1:8196"
        self.stopping = False
        for path in self.jobs_dir.glob("*/job.json"):
            job = json.loads(path.read_text())
            if job["status"] not in TERMINAL:
                # A killed gateway can leave its container child alive. Identify
                # that exact worker by PID AND Linux start time, never PID alone.
                pid = job.get("worker_pid")
                if type(pid) is int:
                    try:
                        ticks = Path(f"/proc/{pid}/stat").read_text().split(")", 1)[1].split()[19]
                        if ticks == job.get("worker_start_ticks") and os.getpgid(pid) == pid:
                            os.killpg(pid, signal.SIGTERM)
                            for _ in range(100):
                                if not Path(f"/proc/{pid}").exists():
                                    break
                                time.sleep(0.1)
                            if Path(f"/proc/{pid}").exists():
                                os.killpg(pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    except FileNotFoundError:
                        pass
                job.update(
                    status="unknown",
                    error="Video service restarted during execution; job will not be replayed.",
                )
                atomic_json(path, job)

    def get(self, job_id):
        if not re.fullmatch(r"[a-zA-Z0-9_-]{1,100}", job_id):
            return None
        with self.lock:
            path = self.jobs_dir / job_id / "job.json"
            return json.loads(path.read_text()) if path.exists() else None

    def update(self, job_id, **changes):
        with self.lock:
            job = self.get(job_id)
            job.update(changes, updated_at=time.time())
            atomic_json(self.jobs_dir / job_id / "job.json", job)
            return job

    def submit(self, settings):
        validate_input(settings)
        digest = hashlib.sha256(json.dumps(settings, sort_keys=True).encode()).hexdigest()
        job_id = settings["id"]
        with self.lock:
            old = self.get(job_id)
            if old:
                if old["request_sha256"] != digest:
                    raise ValueError("Job ID already exists with different arguments")
                return old
            if self.active or self.stopping:
                raise BlockingIOError("Video backend is busy; no job accepted")
            folder = self.jobs_dir / job_id
            folder.mkdir(exist_ok=False)
            atomic_json(folder / "request.json", settings)
            job = {
                "id": job_id,
                "status": "queued",
                "request_sha256": digest,
                "created_at": time.time(),
            }
            atomic_json(folder / "job.json", job)
            self.active = job_id
            self.cancel.clear()
            self.worker = threading.Thread(target=self.generate, args=(settings,), daemon=False)
            self.worker.start()
            return job

    def cancel_job(self, job_id):
        with self.lock:
            job = self.get(job_id)
            if job and job["status"] not in TERMINAL and self.active == job_id:
                self.cancel.set()
                return self.update(job_id, cancellation_requested=True)
            return job

    def check(self, started):
        if self.cancel.is_set():
            raise InterruptedError("Video generation cancelled")
        if time.monotonic() - started > 1200:
            raise TimeoutError("Video generation exceeded 20 minutes")
        available = next(
            int(line.split()[1])
            for line in Path("/proc/meminfo").read_text().splitlines()
            if line.startswith("MemAvailable:")
        )
        if available < 1024 * 1024:
            raise MemoryError("Stopped video generation: less than 1 GiB host RAM available")

    def request(self, path, body=None):
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(
            self.url + path, data=data, headers={"Content-Type": "application/json"}
        )
        with urllib.request.urlopen(req, timeout=10) as response:
            return json.load(response)

    def stop_process(self, process):
        if process is None or process.poll() is not None:
            return
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except ProcessLookupError:
            process.wait(timeout=10)
            return
        try:
            process.wait(timeout=15)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait(timeout=10)

    def generate(self, settings):
        job_id = settings["id"]
        prefix = "tool-" + job_id
        out = self.root / "output" / prefix
        process = None
        started = time.monotonic()
        result = None
        error = None
        cancelled = False
        try:
            self.update(job_id, status="running")
            self.check(started)
            out.mkdir(exist_ok=False)
            (out / "prompt.txt").write_text(settings["prompt"] + "\n")
            reference_name = None
            if settings.get("reference"):
                reference = settings["reference"]
                suffix = {"image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp"}[
                    reference["mime"]
                ]
                reference_name = prefix + suffix
                data = base64.b64decode(reference["base64"], validate=True)
                (self.root / "input" / reference_name).write_bytes(data)
                (out / ("reference" + suffix)).write_bytes(data)
            graph, frames, native_frames = workflow(settings, prefix, reference_name)
            atomic_json(out / "workflow-api.json", graph)
            snapshot = {key: value for key, value in settings.items() if key != "reference"}
            if settings.get("reference"):
                snapshot["reference_sha256"] = hashlib.sha256(data).hexdigest()
            atomic_json(out / "settings.json", snapshot)
            # Never attach to a manually running worker or interrupt another job.
            try:
                self.request("/system_stats")
            except (OSError, urllib.error.URLError):
                pass
            else:
                raise RuntimeError("ComfyUI port 8196 is already occupied; no generation submitted")
            with (out / "runtime.log").open("w") as log:
                process = subprocess.Popen(
                    ["bash", str(self.root / "run-in-container.sh")],
                    stdout=log,
                    stderr=subprocess.STDOUT,
                    start_new_session=True,
                )
                ticks = Path(f"/proc/{process.pid}/stat").read_text().split(")", 1)[1].split()[19]
                self.update(job_id, worker_pid=process.pid, worker_start_ticks=ticks)
                while True:
                    self.check(started)
                    if process.poll() is not None:
                        raise RuntimeError(
                            "ComfyUI worker failed to start (GPU may be busy); see runtime.log"
                        )
                    try:
                        stats = self.request("/system_stats")
                        break
                    except (OSError, urllib.error.URLError):
                        self.cancel.wait(1)
                devices = stats.get("devices", [])
                if not any(
                    item.get("type") == "xpu" and "Pro B60" in item.get("name", "")
                    for item in devices
                ):
                    raise RuntimeError("ComfyUI did not report the Intel XPU B60")
                atomic_json(out / "system-stats.json", stats)
                submitted = self.request("/prompt", {"prompt": graph, "client_id": job_id})
                comfy_id = submitted["prompt_id"]
                self.update(job_id, comfy_prompt_id=comfy_id)
                while True:
                    self.check(started)
                    if process.poll() is not None:
                        raise RuntimeError("ComfyUI exited before finishing video generation")
                    history = self.request("/history/" + comfy_id)
                    if comfy_id in history:
                        item = history[comfy_id]
                        atomic_json(out / "history.json", item)
                        if item["status"]["status_str"] != "success":
                            raise RuntimeError("ComfyUI generation failed; see history.json")
                        break
                    self.cancel.wait(2)
            images = item["outputs"]["11"]["images"]
            if len(images) != frames:
                raise RuntimeError(f"Expected {frames} output frames; received {len(images)}")
            paths = []
            for image in images:
                path = (self.root / "output" / image["subfolder"] / image["filename"]).resolve()
                if not path.is_relative_to(out.resolve()) or not path.is_file():
                    raise RuntimeError("Invalid output frame path")
                paths.append(path)
            audio_path = None
            include_audio = settings.get("include_audio", True)
            if include_audio:
                tracks = item["outputs"].get("14", {}).get("audio", [])
                if len(tracks) != 1:
                    raise RuntimeError(
                        "Expected one generated audio track; refusing silent fallback"
                    )
                track = tracks[0]
                audio_path = (
                    self.root / "output" / track["subfolder"] / track["filename"]
                ).resolve()
                if not audio_path.is_relative_to(out.resolve()) or not audio_path.is_file():
                    raise RuntimeError("Invalid output audio path")
            # Generated UUID paths cannot contain concat quoting characters.
            listing = out / "frames.txt"
            listing.write_text("".join("file '" + str(path) + "'\n" for path in paths))
            ffmpeg = self.root.parent / "runtime/export/bin/ffmpeg"
            ffprobe = self.root.parent / "runtime/export/bin/ffprobe"
            video = out / "video.mp4"
            self.check(started)
            subprocess.run(
                export_command(ffmpeg, listing, video, frames, audio_path),
                check=True,
                timeout=60,
            )
            probe = json.loads(
                subprocess.check_output(
                    [
                        str(ffprobe),
                        "-v",
                        "error",
                        "-show_streams",
                        "-show_format",
                        "-of",
                        "json",
                        str(video),
                    ],
                    timeout=15,
                )
            )
            audio_stream = validate_output(probe, settings, frames)
            subprocess.run(
                [str(ffmpeg), "-v", "error", "-i", str(video), "-f", "null", "-"],
                check=True,
                timeout=30,
            )
            self.check(started)
            result = {
                "video_path": str(video),
                "thumbnail_path": str(paths[0]),
                "report_path": str(out / "report.json"),
                "width": settings["width"],
                "height": settings["height"],
                "duration_seconds": frames / FPS,
                "fps": FPS,
                "frames": frames,
                "native_frames": native_frames,
                "steps": settings["steps"],
                "seed": settings["seed"],
                "backend": "Intel XPU",
                "model": MODEL,
                "encoder": ENCODER,
                "include_audio": include_audio,
                "audio_vae_loaded": include_audio,
                "audio_encoded": False,
                "audio_decoded": include_audio,
                "audio_exported": include_audio,
                "audio_sample_rate": int(audio_stream["sample_rate"]) if audio_stream else None,
                "audio_channels": audio_stream["channels"] if audio_stream else None,
                "joint_audio_latent_sampling": True,
                "profile": settings.get("profile"),
                "reference_sha256": snapshot.get("reference_sha256"),
            }
        except Exception as exception:
            error = str(exception)
            cancelled = isinstance(exception, InterruptedError)
        finally:
            # Publish terminal state only AFTER the worker exits and its GPU locks close.
            try:
                self.stop_process(process)
            except Exception as exception:
                error = f"Worker cleanup failed: {exception}"
            with self.lock:
                if error:
                    self.update(job_id, status="cancelled" if cancelled else "failed", error=error)
                else:
                    result["total_seconds"] = time.monotonic() - started
                    atomic_json(out / "report.json", result)
                    self.update(job_id, status="succeeded", result=result)
                self.active = None


def handler_for(service):
    class Handler(BaseHTTPRequestHandler):
        def respond(self, status, body):
            data = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            if self.path == "/health":
                self.respond(
                    200,
                    {
                        "ok": True,
                        "model": MODEL,
                        "encoder": ENCODER,
                        "backend": "Intel XPU",
                        "active_job": service.active,
                    },
                )
            elif self.path.startswith("/jobs/"):
                job = service.get(self.path[6:])
                self.respond(200 if job else 404, job or {"error": "Job not found"})
            else:
                self.respond(404, {"error": "Not found"})

        def do_POST(self):
            try:
                if self.path.startswith("/jobs/") and self.path.endswith("/cancel"):
                    job = service.cancel_job(self.path[6:-7])
                    self.respond(200 if job else 404, job or {"error": "Job not found"})
                    return
                if self.path != "/jobs":
                    self.respond(404, {"error": "Not found"})
                    return
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= 29_000_000:
                    raise ValueError("Invalid request size")
                self.connection.settimeout(15)
                job = service.submit(json.loads(self.rfile.read(length)))
                self.respond(202, job)
            except BlockingIOError as exception:
                self.respond(409, {"error": str(exception)})
            except (ValueError, TypeError) as exception:
                self.respond(400, {"error": str(exception)})
            except Exception as exception:
                self.respond(500, {"error": str(exception)})

    return Handler


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path.home() / "minimax-h3-b60/comfy-xpu")
    parser.add_argument("--port", type=int, default=8896)
    args = parser.parse_args()
    service = VideoService(args.root)
    server = ThreadingHTTPServer(("127.0.0.1", args.port), handler_for(service))

    def stop(_signal, _frame):
        service.stopping = True
        service.cancel.set()
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        server.serve_forever()
    finally:
        server.server_close()
        if service.worker:
            service.worker.join(timeout=40)


if __name__ == "__main__":
    main()
