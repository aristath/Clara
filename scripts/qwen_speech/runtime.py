"""Official full BF16 Qwen3-TTS inference, confined to one router-owned RTX 3090."""

import io
import random
import time
from contextlib import contextmanager

import numpy as np
import soundfile as sf
import torch
from qwen_tts import Qwen3TTSModel
from transformers import StoppingCriteria, StoppingCriteriaList

from .contract import (
    MODEL_NAMES,
    ROOT,
    ClonePrompt,
    effective_instruction,
    model_manifest,
    validate_input,
)


class Cancelled(StoppingCriteria):
    def __init__(self, event, deadline):
        self.event, self.deadline = event, deadline

    def __call__(self, input_ids, scores, **kwargs):
        return self.event.is_set() or time.monotonic() >= self.deadline


@contextmanager
def generation_guard(current, stop, captured):
    """The SDK drops arbitrary kwargs before the actual talker generation loop."""
    talker = current.model.talker
    original = talker.generate
    previous = talker.__dict__.get("generate")

    def generate(*args, **kwargs):
        kwargs["stopping_criteria"] = StoppingCriteriaList([stop])
        captured["generation_options"] = {
            key: kwargs[key]
            for key in (
                "do_sample",
                "temperature",
                "top_p",
                "top_k",
                "repetition_penalty",
                "subtalker_dosample",
                "subtalker_top_k",
                "subtalker_top_p",
                "subtalker_temperature",
                "max_new_tokens",
                "eos_token_id",
            )
            if key in kwargs
        }
        result = original(*args, **kwargs)
        tokens = result.sequences[0].detach().cpu().tolist()
        captured["generated_steps"] = len(tokens)
        eos = kwargs.get("eos_token_id", current.model.config.talker_config.codec_eos_token_id)
        endings = eos if isinstance(eos, list) else [eos]
        captured["finish_reason"] = "stop" if tokens and tokens[-1] in endings else "length"
        return result

    talker.generate = generate
    try:
        yield
    finally:
        if previous is None:
            del talker.generate
        else:
            talker.generate = previous


def load_model(mode):
    if (
        not torch.cuda.is_available()
        or torch.version.hip
        or torch.cuda.device_count() != 1
        or "3090" not in torch.cuda.get_device_name(0)
    ):
        raise RuntimeError("Expected exactly one NVIDIA RTX 3090; no CPU, Intel or AMD fallback")
    current = Qwen3TTSModel.from_pretrained(
        str(ROOT / "models" / MODEL_NAMES[mode]),
        device_map="cuda:0",
        dtype=torch.bfloat16,
        attn_implementation="sdpa",
        local_files_only=True,
    )
    if any(p.device.type != "cuda" for p in current.model.parameters()):
        raise RuntimeError("All Qwen model parameters must reside on CUDA")
    if current.model.speech_tokenizer.device.type != "cuda":
        raise RuntimeError("The speech tokenizer must reside on CUDA")
    return current


@torch.inference_mode()
def generate(data, cancelled, prompt_only=False):
    if prompt_only and data.mode != "clone":
        raise ValueError("Clone prompt creation requires clone mode")
    torch.set_num_threads(4)
    started = time.monotonic()
    reference = validate_input(data)
    current = load_model(data.mode)
    loaded = time.monotonic()
    if cancelled.is_set():
        raise RuntimeError("Speech cancelled before decoding")
    seed = data.seed if data.seed is not None else random.SystemRandom().randrange(2**32)
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    torch.cuda.manual_seed_all(seed)
    torch.cuda.reset_peak_memory_stats()
    manifest = model_manifest()[MODEL_NAMES[data.mode]]
    metadata = {
        "model": manifest["repo"],
        "revision": manifest["revision"],
        "mode": data.mode,
        "voice": data.voice if data.mode == "custom" else None,
        "language": data.language,
        "voice_description": effective_instruction(data).split("\n")[0]
        if data.mode == "design"
        else None,
        "device": "cuda:0",
        "gpu": torch.cuda.get_device_name(0),
        "dtype": "bfloat16",
        "attention": "sdpa",
        "seed": seed,
        "load_seconds": round(loaded - started, 3),
        "instructions": effective_instruction(data),
    }
    if prompt_only:
        item = current.create_voice_clone_prompt(
            ref_audio=reference,
            ref_text=data.reference_text,
            x_vector_only_mode=data.x_vector_only_mode,
        )[0]
        if cancelled.is_set():
            raise RuntimeError("Clone prompt creation cancelled")
        prompt = ClonePrompt(
            format="clara-qwen3-tts-clone-v1",
            speaker_embedding=item.ref_spk_embedding.detach().float().cpu().tolist(),
            ref_code=item.ref_code.detach().cpu().tolist() if item.ref_code is not None else None,
            x_vector_only_mode=item.x_vector_only_mode,
            ref_text=item.ref_text,
        )
        return {"prompt": prompt.model_dump(), "metadata": metadata}
    params = {
        key: getattr(data, key)
        for key in (
            "non_streaming_mode",
            "do_sample",
            "top_k",
            "top_p",
            "temperature",
            "repetition_penalty",
            "subtalker_dosample",
            "subtalker_top_k",
            "subtalker_top_p",
            "subtalker_temperature",
            "max_new_tokens",
            "eos_token_id",
        )
        if getattr(data, key) is not None
    }
    params.update(text=data.input, language=data.language)
    stop = Cancelled(cancelled, started + 840)
    captured = {}
    with generation_guard(current, stop, captured):
        if data.mode == "custom":
            wavs, rate = current.generate_custom_voice(
                **params,
                speaker=data.voice,
                instruct=effective_instruction(data),
            )
        elif data.mode == "design":
            wavs, rate = current.generate_voice_design(
                **params, instruct=effective_instruction(data)
            )
        elif data.voice_clone_prompt is not None:
            wavs, rate = current.generate_voice_clone(
                **params, voice_clone_prompt=[data.voice_clone_prompt.item()]
            )
        else:
            wavs, rate = current.generate_voice_clone(
                **params,
                ref_audio=reference,
                ref_text=data.reference_text,
                x_vector_only_mode=data.x_vector_only_mode,
            )
    torch.cuda.synchronize()
    if cancelled.is_set() or time.monotonic() >= stop.deadline:
        raise RuntimeError("Speech cancelled or timed out")
    samples = np.asarray(wavs[0], dtype=np.float32)
    if not len(samples) or not np.isfinite(samples).all() or np.max(np.abs(samples)) < 1e-5:
        raise RuntimeError("Qwen returned empty, non-finite or silent audio")
    output = io.BytesIO()
    sf.write(output, samples, rate, format="WAV", subtype="PCM_16")
    if len(output.getvalue()) > 32 * 1024 * 1024:
        raise RuntimeError("Speech output exceeds 32 MiB; split the passage")
    metadata.update(
        captured,
        duration=len(samples) / rate,
        sample_rate=rate,
        seconds=round(time.monotonic() - started, 3),
        generation_seconds=round(time.monotonic() - loaded, 3),
        peak_bytes=torch.cuda.max_memory_allocated(),
    )
    return {"audio": output.getvalue(), "metadata": metadata}
