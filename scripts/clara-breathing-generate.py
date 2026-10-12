#!/usr/bin/env python3
"""One-shot, offline LAION breathing generation. All inference is explicitly CPU-only."""

import argparse
import ctypes
import json
import os
import signal
import wave
from pathlib import Path

MIN_PRESET_SECONDS = 15
MAX_TAKE_ATTEMPTS = 64


def choose_adapter(description):
    words = description.casefold()
    for needles, adapter in [
        (("moan", "passionat", "sensual"), "pleasure_moan"),
        (("pant",), "panting"),
        (("sigh",), "contented_sigh"),
        (("heavy", "labour", "labor", "exert"), "heavy_breathing"),
        (("fast", "rapid", "quick"), "fast_breathing"),
        (("deep",), "deep_breathing"),
        (("slow", "calm", "relax", "peace", "gentle"), "slow_breathing"),
    ]:
        if any(word in words for word in needles):
            return adapter
    return "normal_breathing"


def target_seconds(description, cycles):
    # This is only a prompt budget. Actual inhale/exhale timing comes from the model.
    adapter = choose_adapter(description)
    period = {
        "slow_breathing": 10,
        "deep_breathing": 8,
        "normal_breathing": 6,
        "fast_breathing": 3,
        "panting": 3,
        "heavy_breathing": 5,
        "pleasure_moan": 7,
        "contented_sigh": 5,
    }[adapter]
    return period * cycles


def prepare_loop(audio, rate):
    """Trim at quiet breath boundaries and fade the endpoints; never normalize to full volume."""
    import numpy as np

    audio = np.asarray(audio, dtype=np.float32)
    if audio.ndim == 2:
        audio = audio.mean(axis=0)
    if audio.ndim != 1 or not np.isfinite(audio).all():
        raise ValueError("Breathing generation returned invalid samples")
    if not rate // 2 <= len(audio) <= rate * 120:
        raise ValueError(
            f"Breathing generation returned an invalid duration: {len(audio) / rate:.2f}s"
        )
    peak = float(np.max(np.abs(audio)))
    if peak < 0.0005:
        raise ValueError("Breathing generation returned silence")
    # Quiet windows are a seam heuristic, not an anatomical cycle-count classifier.
    window = rate // 25
    count = len(audio) // window
    rms = np.sqrt(np.mean(audio[: count * window].reshape(count, window) ** 2, axis=1))
    audible = np.flatnonzero(rms > max(0.0002, float(np.max(rms)) * 0.06))
    if not len(audible):
        raise ValueError("No breathing activity detected")
    start = max(0, (int(audible[0]) - 4) * window)
    end = min(len(audio), (int(audible[-1]) + 5) * window)
    audio = audio[start:end].copy()
    if len(audio) < rate // 2:
        raise ValueError("Breathing generation is too short")
    # Leave headroom for foreground speech. Preserve quiet performances; only attenuate loud ones.
    audio *= min(1.0, 0.5 / peak)
    fade = min(rate // 40, len(audio) // 4)
    ramp = np.linspace(0, 1, fade, dtype=np.float32)
    audio[:fade] *= ramp
    audio[-fade:] *= ramp[::-1]
    return np.clip(np.rint(audio * 32767), -32768, 32767).astype("<i2")


def parent_guard():
    parent = os.getppid()
    if ctypes.CDLL(None).prctl(1, signal.SIGKILL, 0, 0, 0) != 0:
        raise RuntimeError("Cannot protect breathing generation from orphaning")
    if parent == 1 or os.getppid() != parent:
        raise RuntimeError("Breathing generation parent exited")


def assemble_preset(generate_take, cycles, rate=48000):
    """Use fresh performances until both the cycle preference and minimum length are met."""
    import numpy as np

    clips = []
    samples = 0
    for attempt in range(MAX_TAKE_ATTEMPTS):
        print(f"Generating fresh take {attempt + 1}/{MAX_TAKE_ATTEMPTS} on CPU", flush=True)
        try:
            clip = prepare_loop(generate_take(), rate)
        except ValueError as error:
            print(f"Rejected take: {error}", flush=True)
            continue
        samples += len(clip)
        if samples > rate * 120:
            raise ValueError("Breathing preset exceeds its 120-second limit")
        clips.append(clip)
        print(f"Accepted {len(clips)} takes, {samples / rate:.2f}s total", flush=True)
        if len(clips) >= cycles and samples >= rate * MIN_PRESET_SECONDS:
            return np.concatenate(clips), len(clips)
    raise ValueError("Could not generate a 15-second breathing preset within the take budget")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--request", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    parent_guard()
    os.nice(5)
    os.environ["CUDA_VISIBLE_DEVICES"] = ""
    os.environ["HIP_VISIBLE_DEVICES"] = ""
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    os.environ["TOKENIZERS_PARALLELISM"] = "false"
    root = Path(os.environ.get("CLARA_BREATHING_ROOT", str(Path.home() / "clara-breathing")))
    manifest = json.loads((root / "manifest.json").read_text())
    request = json.loads(args.request.read_text())
    description = request["description"]
    cycles = request["cycles"]
    if not isinstance(description, str) or not 1 <= len(description) <= 500:
        raise ValueError("Invalid breathing description")
    if type(cycles) is not int or not 1 <= cycles <= 4:
        raise ValueError("cycles must be an integer from 1 to 4")

    import torch
    from peft import PeftModel
    from transformers import AutoModel, BitsAndBytesConfig
    from transformers.dynamic_module_utils import get_class_from_dynamic_module

    threads = int(os.environ.get("CLARA_BREATHING_THREADS", "4"))
    if not 1 <= threads <= 16:
        raise ValueError("CLARA_BREATHING_THREADS must be between 1 and 16")
    torch.set_num_threads(threads)
    torch.set_num_interop_threads(1)
    torch.manual_seed(42)
    adapter = choose_adapter(description)
    print(f"Loading CPU NF4 breathing model with {adapter}", flush=True)
    # AutoProcessor forwards revision/internal kwargs which this pinned custom
    # processor passes into ProcessorMixin.__init__, where they are rejected.
    processor_class = get_class_from_dynamic_module(
        "processing_moss_tts.MossTTSLocalProcessor", str(root / "model")
    )
    processor = processor_class.from_pretrained(
        str(root / "model"),
        trust_remote_code=True,
        codec_path=str(root / "codec"),
        codec_weight_dtype="bf16",
    )
    processor.audio_tokenizer = processor.audio_tokenizer.to("cpu").eval()
    model = AutoModel.from_pretrained(
        str(root / "model"),
        trust_remote_code=True,
        local_files_only=True,
        dtype=torch.bfloat16,
        attn_implementation="sdpa",
        device_map={"": "cpu"},
        quantization_config=BitsAndBytesConfig(
            load_in_4bit=True,
            bnb_4bit_quant_type="nf4",
            bnb_4bit_use_double_quant=True,
            bnb_4bit_compute_dtype=torch.bfloat16,
            llm_int8_skip_modules=["text_lm_head", "audio_lm_heads", "local_transformer"],
        ),
    ).eval()
    model = PeftModel.from_pretrained(
        model, str(root / "adapters" / adapter), is_trainable=False
    ).eval()
    if any(parameter.device.type != "cpu" for parameter in model.parameters()):
        raise RuntimeError("Breathing inference must use CPU exclusively")
    seconds = target_seconds(description, 1)
    voice = os.environ.get(
        "CLARA_BREATHING_VOICE", "An adult woman's soft, warm, lightly airy voice"
    )
    instruction = (
        f"GENERAL: {voice}. Clean close-microphone recording, genuine and spontaneous. "
        "No speech, words, music, other people or background noise.\nSCRIPT:\n"
        f"({adapter.replace('_', ' ').title()}, {seconds} seconds long; {description}; "
        "one complete breathing cycle with a natural inhale, exhale and quiet pause; "
        "begin and end in the quiet pause between breaths)"
    )
    batch = processor(
        [
            [
                processor.build_user_message(
                    text=None,
                    instruction=instruction,
                    tokens=round(seconds * 12.5),
                    language="English",
                )
            ]
        ],
        mode="generation",
    )

    # The burst adapter may stop after one event regardless of a multi-cycle
    # instruction. Request additional distinct performances to meet the minimum.
    def generate_take():
        with torch.inference_mode():
            result = model.generate(
                input_ids=batch["input_ids"],
                attention_mask=batch["attention_mask"],
                max_new_frames=min(1500, round((seconds * 1.5 + 5) * 12.5)),
                do_sample=True,
                text_temperature=0.7,
                text_top_k=50,
                text_top_p=1.0,
                audio_temperature=1.0,
                audio_top_k=30,
                audio_top_p=0.95,
                audio_repetition_penalty=1.1,
            )
            messages = processor.decode(result)
        if not messages or not messages[0] or not messages[0].audio_codes_list:
            raise ValueError("Breathing model produced no audio")
        return messages[0].audio_codes_list[0].detach().cpu().float().numpy()

    pcm, takes = assemble_preset(generate_take, cycles)
    with wave.open(str(args.output), "wb") as output:
        output.setnchannels(1)
        output.setsampwidth(2)
        output.setframerate(48000)
        output.writeframes(pcm.tobytes())
    Path(str(args.output) + ".json").write_text(
        json.dumps(
            {
                "modelRevision": manifest["model"]["revision"],
                "prompt": instruction,
                "adapter": adapter,
                "durationSeconds": len(pcm) / 48000,
                "cyclesRequested": cycles,
                "takesGenerated": takes,
                "device": "cpu",
                "quantization": "nf4",
            }
        )
        + "\n"
    )
    print(f"Saved {len(pcm) / 48000:.2f}s breathing loop; worker exiting", flush=True)


if __name__ == "__main__":
    main()
