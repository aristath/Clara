"""Native Higgs synthesis. Executed only inside a disposable B60 worker process.

The Transformers codec retains XPU tensors across unloads in a long-lived process.
Process exit is therefore the ownership boundary, rather than Python GC alone.
"""

import gc
import io
import os
import time
from pathlib import Path

import numpy as np
import soundfile as sf
import torch
from transformers import AutoTokenizer

from .configuration_higgs_multimodal_qwen3 import HiggsMultimodalQwen3Config
from .modeling_higgs_multimodal_qwen3 import HiggsMultimodalQwen3ForConditionalGeneration

DEVICE = os.environ.get("HIGGS_DEVICE", "xpu:0")
GPU = torch.cuda if DEVICE == "cuda:0" else torch.xpu

HIGGS_ROOT = Path(os.environ.get("HIGGS_TTS_ROOT", str(Path.home() / "higgs-tts-b60")))
model = None
model_mode = None
tokenizer = None
last_generation = None


def unload_model():
    global model, model_mode
    model = None
    model_mode = None
    gc.collect()
    GPU.empty_cache()


def load_model():
    global model, model_mode, tokenizer
    unload_model()
    folder = HIGGS_ROOT / "model"
    config = HiggsMultimodalQwen3Config.from_pretrained(str(folder), local_files_only=True)
    config.audio_tokenizer_id = str(HIGGS_ROOT / "codec")
    candidate, loading = HiggsMultimodalQwen3ForConditionalGeneration.from_pretrained(
        str(folder),
        config=config,
        dtype=torch.bfloat16,
        attn_implementation="sdpa",
        local_files_only=True,
        output_loading_info=True,
    )
    if loading.get("missing_keys") or loading.get("mismatched_keys"):
        raise RuntimeError(f"Incomplete Higgs checkpoint load: {loading}")
    candidate = candidate.to(DEVICE).eval()
    candidate.get_audio_codec()
    if candidate.audio_head.weight is not candidate.audio_embedding.weight:
        raise RuntimeError("Higgs audio head is not tied to its trained embedding")
    if any(p.device.type != DEVICE.split(":")[0] for p in candidate.parameters()):
        raise RuntimeError("Higgs TTS 3 did not load entirely on the configured GPU")
    if tokenizer is None:
        tokenizer = AutoTokenizer.from_pretrained(str(folder), local_files_only=True)
    model, model_mode = candidate, "higgs-tts-3"
    return model


def generate(data, reference, cancelled):
    global last_generation
    started = time.monotonic()
    current = None
    try:
        current = load_model()
        audio, transcript = reference
        text = (
            "".join(
                f"<|{category}:{value}|>"
                for category, value in [
                    ("emotion", data.emotion),
                    ("style", data.style),
                    *[("prosody", v) for v in data.prosody],
                ]
                if value
            )
            + data.input
        )

        def check_stop():
            if cancelled.is_set() or time.monotonic() - started >= 840:
                raise RuntimeError("Speech cancelled or timed out")

        check_stop()
        if data.seed is not None:
            torch.manual_seed(data.seed)
        params = {
            "temperature": data.temperature,
            "top_p": data.top_p,
            "top_k": data.top_k,
            "max_new_tokens": data.max_new_tokens,
            "reference_text": transcript,
            "stop_callback": check_stop,
            "return_details": True,
        }
        if audio is not None:
            params.update(
                reference_audio=torch.from_numpy(audio[0]), reference_sample_rate=audio[1]
            )
        elif data.reference_codes is not None:
            params["reference_codes"] = torch.tensor(data.reference_codes, dtype=torch.long)
        GPU.reset_peak_memory_stats()
        samples, details = current.generate_speech(text, tokenizer, **params)
        GPU.synchronize()
        check_stop()
        samples = samples.numpy()
        if not len(samples) or not np.isfinite(samples).all():
            raise RuntimeError("Model returned invalid audio")
        output = io.BytesIO()
        sf.write(output, samples, 24000, format="WAV", subtype="PCM_16")
        last_generation = dict(
            event="speech.completed",
            model="higgs-tts-3",
            device=DEVICE,
            gpu=GPU.get_device_name(0),
            seconds=round(time.monotonic() - started, 3),
            duration=len(samples) / 24000,
            peak_bytes=GPU.max_memory_allocated(),
            **details,
        )
        return output.getvalue(), last_generation.copy()
    except Exception as error:
        error.__traceback__ = None
        raise RuntimeError(str(error)) from None
    finally:
        current = None
        unload_model()
