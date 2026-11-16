"""Reference-code extraction using the official Qwen SDK, exclusively on CPU.

Speech generation belongs to the optimized native CPU engine. This short-lived
helper retains Clara's safe JSON clone-prompt format, including ICL codes.
"""

import torch
from qwen_tts import Qwen3TTSModel

from .contract import MODEL_NAMES, ROOT, ClonePrompt, validate_input


def generate(data, cancelled, prompt_only=False):
    if not prompt_only or data.mode != "clone":
        raise ValueError("This worker only creates CPU voice clone prompts")
    reference = validate_input(data)
    torch.set_num_threads(6)
    current = Qwen3TTSModel.from_pretrained(
        str(ROOT / "models" / MODEL_NAMES["clone"]),
        device_map="cpu",
        dtype=torch.float32,
        attn_implementation="sdpa",
        local_files_only=True,
    )
    if (
        any(p.device.type != "cpu" for p in current.model.parameters())
        or current.model.speech_tokenizer.device.type != "cpu"
    ):
        raise RuntimeError("Clone prompt extraction must remain entirely on CPU")
    if cancelled.is_set():
        raise RuntimeError("Clone prompt extraction cancelled")
    with torch.inference_mode():
        item = current.create_voice_clone_prompt(
            ref_audio=reference,
            ref_text=data.reference_text,
            x_vector_only_mode=data.x_vector_only_mode,
        )[0]
    if cancelled.is_set():
        raise RuntimeError("Clone prompt extraction cancelled")
    prompt = ClonePrompt(
        format="clara-qwen3-tts-clone-v1",
        speaker_embedding=item.ref_spk_embedding.detach().float().tolist(),
        ref_code=item.ref_code.tolist() if item.ref_code is not None else None,
        x_vector_only_mode=item.x_vector_only_mode,
        ref_text=item.ref_text,
    )
    return {"prompt": prompt.model_dump(), "metadata": {"device": "cpu"}}
