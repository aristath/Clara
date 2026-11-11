#!/usr/bin/env python3
"""Loopback MiniMax H3 jobs, with router-owned CUDA or legacy XPU workers."""

import argparse
import ast
import base64
import hashlib
import json
import math
import os
import re
import shutil
import signal
import subprocess
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import clara_wan as wan
from clara_gpu_router import ROUTER, run_media
from clara_media_cleanup import remove_render_files, render_input_pattern

MODEL = "minimax_h3_ref2va_pruned-Q4_K_M.gguf"
ENCODER = "qwen3vl_32b_minimax_h3-Q4_K_M.gguf"
FPS = 24
MAX_REQUEST_BYTES = 512 * 1024 * 1024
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
        "reference_images",
        "reference_videos",
        "reference_audios",
        "include_reference_video_audio",
        "reference_image_size",
        "guidance",
        "negative_prompt",
        "sampler",
        "scheduler",
    }
    if value.get("model", "minimax-h3") == wan.MODEL:
        return wan.validate(value, allowed, validate_input)
    if value.get("model", "minimax-h3") != "minimax-h3":
        raise ValueError("Unknown video model")
    allowed |= {"model", "provenance"}
    if set(value) & wan.CONTROLS:
        raise ValueError("Frame anchoring and WAN sampling controls require model=wan-remix")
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
        ("width", 32, 16384),
        ("height", 32, 16384),
        ("steps", 1, 10000),
        ("seed", 0, 9007199254740991),
    ]:
        number = value.get(name)
        if type(number) is not int or not low <= number <= high:
            raise ValueError(f"Invalid {name}")
    if value["width"] % 32 or value["height"] % 32:
        raise ValueError("Dimensions must be multiples of 32")
    duration = value.get("duration_seconds")
    if type(duration) not in (int, float) or not math.isfinite(duration) or not 1 <= duration <= 15:
        raise ValueError("Duration must be 1-15 seconds")
    if abs(duration * FPS - round(duration * FPS)) > 1e-6:
        raise ValueError("Duration must represent a whole number of frames at 24 fps")
    if type(value.get("include_reference_video_audio", True)) is not bool:
        raise ValueError("include_reference_video_audio must be a boolean")
    if value.get("reference_image_size", "match") not in {"match", "max"}:
        raise ValueError("reference_image_size must be match or max")
    guidance = value.get("guidance", 1)
    if (
        type(guidance) not in (int, float)
        or not math.isfinite(guidance)
        or not 0 <= guidance <= 100
    ):
        raise ValueError("guidance must be a finite number from 0 to 100")
    for name in ("negative_prompt", "sampler", "scheduler"):
        if name in value and (not isinstance(value[name], str) or len(value[name]) > 16000):
            raise ValueError(f"Invalid {name}")
    lists = reference_lists(value)
    if (
        any(len(refs) > limit for refs, limit in zip(lists, (9, 3, 3), strict=True))
        or sum(map(len, lists)) > 12
    ):
        raise ValueError("At most 9 images, 3 videos, 3 audio clips and 12 reference files total")
    mimes = (
        {"image/png", "image/jpeg", "image/webp"},
        {"video/mp4", "video/webm", "video/quicktime", "video/x-matroska"},
        {"audio/wav", "audio/mpeg", "audio/flac", "audio/ogg", "audio/mp4"},
    )
    for refs, allowed_mimes in zip(lists, mimes, strict=True):
        for reference in refs:
            if not isinstance(reference, dict) or set(reference) != {"mime", "base64"}:
                raise ValueError("Invalid reference")
            if reference["mime"] not in allowed_mimes or not isinstance(reference["base64"], str):
                raise ValueError("Unsupported reference format")
            if len(reference["base64"]) > MAX_REQUEST_BYTES:
                raise ValueError("Reference exceeds the transport limit")
            data = base64.b64decode(reference["base64"], validate=True)
            if not data:
                raise ValueError("Reference is empty")
            if reference["mime"].startswith("image/"):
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


def reference_lists(settings):
    lists = []
    for name in ("reference_images", "reference_videos", "reference_audios"):
        refs = settings.get(name, [])
        if not isinstance(refs, list):
            raise ValueError(f"{name} must be a list")
        lists.append(list(refs))
    if settings.get("reference") is not None:
        lists[0].insert(0, settings["reference"])
    return lists


def workflow(settings, prefix, reference_name=None, media=None):
    frames = round(settings["duration_seconds"] * FPS)
    native_frames = frames + (5 - frames) % 17
    graph = {}

    def node(key, kind, **inputs):
        graph[str(key)] = {"class_type": kind, "inputs": inputs}

    node(1, "H3GGUFModelLoader")
    node(2, "H3GGUFTextLoader")
    node(3, "VAELoader", vae_name="minimax_h3_video_vae_fp16.safetensors")
    refs = {}
    media = media or {
        "images": [reference_name] if reference_name else [],
        "videos": [],
        "audios": [],
    }
    for index, name in enumerate(media["images"], 1):
        key = 4 if index == 1 else 20 + index
        node(key, "LoadImage", image=name)
        refs[f"ref_images.ref_image_{index}"] = [str(key), 0]
    for index, item in enumerate(media.get("videos", []), 1):
        key = 40 + index * 2
        node(key, "LoadVideo", file=item["name"])
        node(key + 1, "GetVideoComponents", video=[str(key), 0])
        refs[f"ref_videos.ref_video_{index}"] = [str(key + 1), 0]
        if item["audio"]:
            refs[f"ref_video_audios.ref_video_audio_{index}"] = [str(key + 1), 1]
    for index, name in enumerate(media["audios"], 1):
        key = 60 + index
        node(key, "LoadAudio", audio=name)
        refs[f"ref_audios.ref_audio_{index}"] = [str(key), 0]
    reference_audio = bool(media.get("audios", [])) or any(
        item["audio"] for item in media.get("videos", [])
    )
    if settings.get("include_audio", True) or reference_audio:
        node(12, "VAELoader", vae_name="minimax_h3_audio_vae_fp32.safetensors")
    if reference_audio:
        refs["audio_vae"] = ["12", 0]
    node(
        5,
        "MiniMaxH3ReferenceToVideo",
        clip=["2", 0],
        vae=["3", 0],
        prompt=settings["prompt"],
        width=settings["width"],
        height=settings["height"],
        length=native_frames,
        ref_image_size=settings.get("reference_image_size", "match"),
        **refs,
    )
    if settings.get("negative_prompt"):
        node(
            6,
            "MiniMaxH3ReferenceToVideo",
            **{**graph["5"]["inputs"], "prompt": settings["negative_prompt"]},
        )
    else:
        node(6, "ConditioningZeroOut", conditioning=["5", 0])
    node(
        7,
        "KSampler",
        model=["1", 0],
        seed=settings["seed"],
        steps=settings["steps"],
        cfg=settings.get("guidance", 1.0),
        sampler_name=settings.get("sampler", "euler"),
        scheduler=settings.get("scheduler", "simple"),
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


def run_codec(command, timeout):
    try:
        return subprocess.run(
            command, check=True, capture_output=True, text=True, timeout=timeout
        ).stdout
    except subprocess.CalledProcessError as error:
        detail = (error.stderr or error.stdout or str(error)).strip()
        raise RuntimeError(
            f"{command[0]} exited with status {error.returncode}: {detail}"
        ) from error


def check_export_tools(include_audio=True):
    for executable in ("ffmpeg", "ffprobe"):
        if not shutil.which(executable):
            raise RuntimeError(f"Video export requires {executable} on PATH")
    encoders = run_codec(["ffmpeg", "-hide_banner", "-encoders"], timeout=15)
    names = {parts[1] for line in encoders.splitlines() if len(parts := line.split()) >= 2}
    required = {"libx264"}
    if include_audio:
        required.add("aac")
    missing = required - names
    if missing:
        raise RuntimeError(
            "Video export requires FFmpeg encoders: "
            + ", ".join(sorted(missing))
            + ". Install the full codecs (Fedora: libavcodec-freeworld). No GPU render was started."
        )


def export_command(ffmpeg, listing, video, frames, audio=None, fps=FPS):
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
        str(fps),
        "-i",
        str(listing),
    ]
    if audio is None:
        command += ["-an"]
    else:
        duration = str(frames / fps)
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
    fps = settings.get("fps", FPS)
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
    duration = frames / fps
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

    def delete_job(self, job_id):
        if not isinstance(job_id, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,100}", job_id):
            raise ValueError("Invalid video job ID")
        with self.lock:
            job = self.get(job_id)
            if self.active == job_id or (job is not None and job["status"] not in TERMINAL):
                raise BlockingIOError("Video job is still active")
            prefix = "tool-" + job_id
            runtimes = [self.root, wan.ROOT]
            directories = [*(root / "output" / prefix for root in runtimes), self.jobs_dir / job_id]
            inputs = [(root / "input", render_input_pattern("video", job_id)) for root in runtimes]
            found = job is not None or any(path.exists() for path in directories)
            found = found or any(
                pattern.fullmatch(path.name) for root, pattern in inputs for path in root.glob("*")
            )
            remove_render_files(directories, inputs)
            return found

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
        normalized = validate_input(settings)
        samplers, schedulers = self.sampling_options(settings.get("model"))
        for name, choices in (
            ("sampler", samplers),
            ("scheduler", schedulers),
            ("sampler_high", samplers),
            ("sampler_low", samplers),
            ("scheduler_high", schedulers),
            ("scheduler_low", schedulers),
        ):
            if name in settings and settings[name] not in choices:
                raise ValueError(f"Unsupported {name}: {settings[name]}")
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
                "model": normalized.get("model", "minimax-h3"),
                "status": "queued",
                "request_sha256": digest,
                "created_at": time.time(),
            }
            atomic_json(folder / "job.json", job)
            self.active = job_id
            self.cancel.clear()
            self.worker = threading.Thread(target=self.generate, args=(normalized,), daemon=False)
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

    def sampling_options(self, model=None):
        path = (
            wan.ROOT.parent / "ComfyUI" if model == wan.MODEL else self.root / "ComfyUI"
        ) / "comfy/samplers.py"
        if not path.exists():
            return ["euler"], ["simple"]
        assignments = {}
        for node in ast.parse(path.read_text()).body:
            if isinstance(node, ast.Assign):
                for target in node.targets:
                    if isinstance(target, ast.Name):
                        assignments[target.id] = node.value

        def names(node):
            if isinstance(node, ast.List):
                return ast.literal_eval(node)
            if isinstance(node, ast.Name):
                return names(assignments[node.id])
            if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
                return names(node.left) + names(node.right)
            if isinstance(node, ast.Dict):
                return [ast.literal_eval(key) for key in node.keys]
            raise RuntimeError("Unknown ComfyUI sampling-options declaration")

        return names(assignments["SAMPLER_NAMES"]), names(assignments["SCHEDULER_HANDLERS"])

    def prepare_video_reference_runtime(self):
        """Remove the private node's output-length crop of reference clips."""
        path = self.root / "ComfyUI/comfy_extras/nodes_minimax_h3.py"
        source = path.read_text()
        marker = "# Clara: reference clip length is independent of output length."
        if marker in source:
            return
        old = (
            "            if frames.shape[0] > frame_count:\n"
            "                frames = frames[:frame_count]\n"
        )
        if source.count(old) != 1:
            raise RuntimeError(
                "Unknown MiniMax reference node revision; cannot preserve full reference clips"
            )
        backup = path.with_suffix(".py.before-clara-reference-length")
        if not backup.exists():
            backup.write_text(source)
        temporary = path.with_suffix(".clara-tmp")
        temporary.write_text(source.replace(old, "            " + marker + "\n"))
        temporary.replace(path)

    def prepare_references(self, settings, prefix, out, started=None):
        started = time.monotonic() if started is None else started
        media = {"images": [], "videos": [], "audios": []}
        metadata = []
        ffmpeg = "ffmpeg"
        ffprobe = "ffprobe"
        suffixes = {
            "image/png": ".png",
            "image/jpeg": ".jpg",
            "image/webp": ".webp",
            "video/mp4": ".mp4",
            "video/webm": ".webm",
            "video/quicktime": ".mov",
            "video/x-matroska": ".mkv",
            "audio/wav": ".wav",
            "audio/mpeg": ".mp3",
            "audio/flac": ".flac",
            "audio/ogg": ".ogg",
            "audio/mp4": ".m4a",
        }
        for kind, references in zip(media, reference_lists(settings), strict=True):
            total_duration = 0
            for index, reference in enumerate(references, 1):
                self.check(started)
                data = base64.b64decode(reference["base64"], validate=True)
                filename = f"reference-{kind}-{index}" + suffixes[reference["mime"]]
                original = out / filename
                original.write_bytes(data)
                item = {
                    "type": kind,
                    "index": index,
                    "mime": reference["mime"],
                    "sha256": hashlib.sha256(data).hexdigest(),
                }
                name = prefix + "-" + filename
                destination = self.root / "input" / name
                if kind == "images":
                    destination.write_bytes(data)
                    media[kind].append(name)
                else:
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
                                str(original),
                            ],
                            timeout=15,
                        )
                    )
                    stream_type = "video" if kind == "videos" else "audio"
                    streams = probe.get("streams", [])
                    stream = next(
                        (entry for entry in streams if entry.get("codec_type") == stream_type), None
                    )
                    if stream is None:
                        raise ValueError(f"Reference {kind} {index} has no {stream_type} stream")
                    duration = float(
                        stream.get("duration") or probe.get("format", {}).get("duration") or 0
                    )
                    if not math.isfinite(duration) or not 2 <= duration <= 15.01:
                        raise ValueError(f"Reference {kind} clips must be 2-15 seconds long")
                    total_duration += duration
                    if total_duration > 15.01:
                        raise ValueError(f"Reference {kind} total duration exceeds 15 seconds")
                    item["duration_seconds"] = duration
                    if kind == "videos":
                        has_audio = settings.get("include_reference_video_audio", True) and any(
                            entry.get("codec_type") == "audio" for entry in streams
                        )
                        name = prefix + f"-video-{index}.mkv"
                        destination = self.root / "input" / name
                        width, height = int(stream["width"]), int(stream["height"])
                        scale = min(1, math.sqrt((1344 * 768) / (width * height)))
                        width, height = (
                            max(32, round(axis * scale / 32) * 32) for axis in (width, height)
                        )
                        command = [
                            str(ffmpeg),
                            "-v",
                            "error",
                            "-i",
                            str(original),
                            "-map",
                            "0:v:0",
                            "-vf",
                            f"fps=24,scale={width}:{height}",
                            "-c:v",
                            "libx264",
                            "-pix_fmt",
                            "yuv420p",
                        ]
                        command += (
                            ["-map", "0:a:0", "-c:a", "pcm_s16le", "-ar", "32000", "-ac", "2"]
                            if has_audio
                            else ["-an"]
                        )
                        media[kind].append({"name": name, "audio": has_audio})
                        item["include_audio"] = has_audio
                    else:
                        name = prefix + f"-audio-{index}.wav"
                        destination = self.root / "input" / name
                        command = [
                            str(ffmpeg),
                            "-v",
                            "error",
                            "-i",
                            str(original),
                            "-map",
                            "0:a:0",
                            "-vn",
                            "-c:a",
                            "pcm_s16le",
                            "-ar",
                            "32000",
                            "-ac",
                            "2",
                        ]
                        media[kind].append(name)
                    subprocess.run([*command, str(destination)], check=True, timeout=60)
                metadata.append(item)
        return media, metadata

    def generate(self, settings):
        job_id = settings["id"]
        prefix = "tool-" + job_id
        is_wan = settings.get("model") == wan.MODEL
        runtime_root = wan.ROOT if is_wan else self.root
        fps = settings.get("fps", FPS)
        out = runtime_root / "output" / prefix
        process = None
        started = time.monotonic()
        result = None
        error = None
        cancelled = False
        try:
            self.update(job_id, status="running")
            self.check(started)
            check_export_tools(settings.get("include_audio", True))
            out.mkdir(exist_ok=False)
            (out / "prompt.txt").write_text(settings["prompt"] + "\n")
            if is_wan:
                if not ROUTER:
                    raise RuntimeError("WAN requires the CUDA inference router")
                media, reference_metadata = wan.prepare(settings, prefix, out)
            else:
                media, reference_metadata = self.prepare_references(settings, prefix, out, started)
            effective = dict(settings)
            labels = [f"<Picture {i}>" for i in range(1, len(media.get("images", [])) + 1)]
            audio_index = 0
            for index, item in enumerate(media.get("videos", []), 1):
                labels.append(f"<Video {index}>")
                if item["audio"]:
                    audio_index += 1
                    labels.append(f"<Audio {audio_index}> is the soundtrack of <Video {index}>")
            labels += [
                f"<Audio {audio_index + i}>" for i in range(1, len(media.get("audios", [])) + 1)
            ]
            if labels:
                effective["prompt"] = (
                    "Reference inputs in order: " + "; ".join(labels) + ".\n\n" + settings["prompt"]
                )
            (out / "prompt.txt").write_text(effective["prompt"] + "\n")
            graph, frames, native_frames = (wan.workflow if is_wan else workflow)(
                effective, prefix, media=media
            )
            atomic_json(out / "workflow-api.json", graph)
            snapshot = {
                key: value
                for key, value in settings.items()
                if key
                not in {
                    "reference",
                    "reference_images",
                    "reference_videos",
                    "reference_audios",
                    "start_frame",
                    "end_frame",
                }
            }
            snapshot["references"] = reference_metadata
            if reference_metadata:
                snapshot["reference_sha256"] = reference_metadata[0]["sha256"]
            atomic_json(out / "settings.json", snapshot)
            if ROUTER:
                if media.get("videos"):
                    self.prepare_video_reference_runtime()
                value = run_media(
                    "video",
                    {"id": job_id, "workflow": graph, **({"runtime": "wan"} if is_wan else {})},
                    self.cancel,
                )
                item = value["history"]
                atomic_json(out / "history.json", item)
                atomic_json(out / "system-stats.json", value["system_stats"])
                self.update(job_id, comfy_prompt_id=value["prompt_id"])
            else:
                # Never attach to a manually running worker or interrupt another job.
                try:
                    self.request("/system_stats")
                except (OSError, urllib.error.URLError):
                    pass
                else:
                    raise RuntimeError(
                        "ComfyUI port 8196 is already occupied; no generation submitted"
                    )
                if media.get("videos"):
                    self.prepare_video_reference_runtime()
                with (out / "runtime.log").open("w") as log:
                    process = subprocess.Popen(
                        ["bash", str(self.root / "run-in-container.sh")],
                        stdout=log,
                        stderr=subprocess.STDOUT,
                        start_new_session=True,
                    )
                    ticks = (
                        Path(f"/proc/{process.pid}/stat").read_text().split(")", 1)[1].split()[19]
                    )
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
                path = (runtime_root / "output" / image["subfolder"] / image["filename"]).resolve()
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
            ffmpeg = "ffmpeg"
            ffprobe = "ffprobe"
            video = out / "video.mp4"
            self.check(started)
            run_codec(
                export_command(ffmpeg, listing, video, frames, audio_path, fps),
                timeout=60,
            )
            probe = json.loads(
                run_codec(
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
            run_codec(
                [str(ffmpeg), "-v", "error", "-i", str(video), "-f", "null", "-"],
                timeout=30,
            )
            self.check(started)
            result = {
                "video_path": str(video),
                "thumbnail_path": str(paths[0]),
                "report_path": str(out / "report.json"),
                "width": settings["width"],
                "height": settings["height"],
                "duration_seconds": frames / fps,
                "fps": fps,
                "frames": frames,
                "native_frames": native_frames,
                "steps": settings["steps"],
                "seed": settings["seed"],
                "backend": "CUDA ComfyUI" if ROUTER else "Intel XPU",
                "model": wan.MODEL if is_wan else MODEL,
                "encoder": wan.ENCODER if is_wan else ENCODER,
                "include_audio": include_audio,
                "audio_vae_loaded": include_audio
                or bool(media.get("audios", []))
                or any(item["audio"] for item in media.get("videos", [])),
                "audio_encoded": bool(media.get("audios", []))
                or any(item["audio"] for item in media.get("videos", [])),
                "audio_decoded": include_audio,
                "audio_exported": include_audio,
                "audio_sample_rate": int(audio_stream["sample_rate"]) if audio_stream else None,
                "audio_channels": audio_stream["channels"] if audio_stream else None,
                "joint_audio_latent_sampling": not is_wan,
                "frame_conditioning": ("first_last" if "end_frame" in media else "first")
                if is_wan
                else None,
                "settings": snapshot,
                "profile": settings.get("profile"),
                "reference_sha256": snapshot.get("reference_sha256"),
                "references": reference_metadata,
                "guidance": settings.get("guidance", 1),
                "reference_image_size": settings.get("reference_image_size", "match"),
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
                samplers, schedulers = service.sampling_options()
                self.respond(
                    200,
                    {
                        "ok": True,
                        "model": MODEL,
                        "encoder": ENCODER,
                        "backend": "CUDA ComfyUI" if ROUTER else "Intel XPU",
                        "active_job": service.active,
                        "models": {
                            "minimax-h3": {
                                "model": MODEL,
                                "encoder": ENCODER,
                                "fps": 24,
                                "audio": True,
                                "start_frame": False,
                                "end_frame": False,
                            },
                            "wan-remix": {
                                "model": wan.MODEL,
                                "encoder": wan.ENCODER,
                                "fps": 16,
                                "audio": False,
                                "start_frame": True,
                                "end_frame": True,
                                "ready": (wan.ROOT / "runtime.json").exists(),
                                "controls": sorted(wan.CONTROLS),
                                "samplers": service.sampling_options(wan.MODEL)[0],
                                "schedulers": service.sampling_options(wan.MODEL)[1],
                            },
                        },
                        "capabilities": {
                            "api_version": 3,
                            "reference_images": 9,
                            "reference_videos": 3,
                            "reference_audios": 3,
                            "total_references": 12,
                            "max_duration_seconds": 15,
                            "fps": FPS,
                            "min_dimension": 32,
                            "max_dimension": 16384,
                            "max_steps": 10000,
                            "max_request_bytes": MAX_REQUEST_BYTES,
                            "samplers": samplers,
                            "schedulers": schedulers,
                        },
                    },
                )
            elif self.path.startswith("/jobs/"):
                job = service.get(self.path[6:])
                self.respond(200 if job else 404, job or {"error": "Job not found"})
            else:
                self.respond(404, {"error": "Not found"})

        def do_DELETE(self):
            try:
                prefix = "/jobs/"
                if not self.path.startswith(prefix):
                    self.respond(404, {"error": "Not found"})
                    return
                removed = service.delete_job(self.path[len(prefix) :])
                self.respond(200 if removed else 404, {"deleted": removed})
            except BlockingIOError as exception:
                self.respond(409, {"error": str(exception)})
            except ValueError as exception:
                self.respond(400, {"error": str(exception)})
            except Exception as exception:
                self.respond(500, {"error": str(exception)})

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
                if not 0 < length <= MAX_REQUEST_BYTES:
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
