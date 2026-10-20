"""Validated Qwen controls shared by the model-free gateway and CUDA worker."""

import base64
import io
import json
import os
import re
from pathlib import Path
from typing import Annotated, Literal

import numpy as np
import soundfile as sf
from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, model_validator

ROOT = Path(os.environ.get("QWEN_TTS_ROOT", str(Path.home() / "qwen3-tts-cuda")))
MODEL_NAMES = {"custom": "CustomVoice", "design": "VoiceDesign", "clone": "Base"}
LANGUAGES = [
    "Auto",
    "Chinese",
    "English",
    "Japanese",
    "Korean",
    "German",
    "French",
    "Russian",
    "Portuguese",
    "Spanish",
    "Italian",
]
VOICES = ["Vivian", "Serena", "Uncle_Fu", "Dylan", "Eric", "Ryan", "Aiden", "Ono_Anna", "Sohee"]
DEFAULT_VOICE = os.environ.get("QWEN_TTS_VOICE", "Vivian")
DEFAULT_MODE = "custom"
DEFAULT_DESCRIPTION = (
    "An adult woman with a warm, clear, slightly husky voice and a native British English accent."
)


def effective_instruction(data):
    if data.mode == "design":
        description = (
            DEFAULT_DESCRIPTION
            if data.voice_description is None
            else data.voice_description.strip()
        )
        return "\n".join(part for part in [description, data.instructions.strip()] if part)
    return data.instructions.strip()


def model_manifest():
    return json.loads((ROOT / "model-manifest.json").read_text())


class ClonePrompt(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)
    format: Literal["clara-qwen3-tts-clone-v1"]
    speaker_embedding: list[float] = Field(min_length=2048, max_length=2048)
    ref_code: list[list[Annotated[int, Field(ge=0, le=2047)]]] | None = Field(
        default=None, min_length=1, max_length=512
    )
    x_vector_only_mode: bool
    ref_text: str | None = Field(default=None, max_length=2000)

    @model_validator(mode="after")
    def compatible(self):
        if self.x_vector_only_mode:
            if self.ref_code is not None:
                raise ValueError("Speaker-only prompts must not contain reference codes")
        elif not self.ref_text or not self.ref_text.strip() or not self.ref_code:
            raise ValueError("ICL prompts require reference codes and transcript")
        if self.ref_code and any(len(frame) != 16 for frame in self.ref_code):
            raise ValueError("Each reference code frame must contain 16 codes")
        return self

    def item(self):
        import torch
        from qwen_tts import VoiceClonePromptItem

        return VoiceClonePromptItem(
            ref_code=torch.tensor(self.ref_code, dtype=torch.long, device="cuda:0")
            if self.ref_code
            else None,
            ref_spk_embedding=torch.tensor(
                self.speaker_embedding, dtype=torch.float32, device="cuda:0"
            ),
            x_vector_only_mode=self.x_vector_only_mode,
            icl_mode=not self.x_vector_only_mode,
            ref_text=self.ref_text,
        )


class SpeechInput(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)
    input: str = Field(min_length=1, max_length=2000)
    mode: Literal["custom", "design", "clone"] = DEFAULT_MODE
    language: str = "English"
    voice: str = DEFAULT_VOICE
    instructions: str = Field(default="", max_length=1000)
    voice_description: str | None = Field(default=None, max_length=1000)
    seed: int | None = Field(default=None, ge=0, le=4294967295)
    reference_audio: str | None = Field(default=None, max_length=14_000_000)
    reference_text: str | None = Field(default=None, max_length=2000)
    voice_clone_prompt: ClonePrompt | None = None
    x_vector_only_mode: bool = False
    non_streaming_mode: bool = True
    do_sample: bool | None = None
    top_k: int | None = Field(default=None, ge=0)
    top_p: float | None = Field(default=None, gt=0, le=1)
    temperature: float | None = Field(default=None, gt=0)
    repetition_penalty: float | None = Field(default=None, gt=0)
    subtalker_dosample: bool | None = None
    subtalker_top_k: int | None = Field(default=None, ge=0)
    subtalker_top_p: float | None = Field(default=None, gt=0, le=1)
    subtalker_temperature: float | None = Field(default=None, gt=0)
    max_new_tokens: int = Field(default=2048, ge=2, le=8192)
    eos_token_id: int | None = Field(default=None, ge=0, le=3071)


def validate_input(data):
    if not data.input.strip():
        raise HTTPException(422, "input must contain text")
    if data.language.lower() not in {v.lower() for v in LANGUAGES}:
        raise HTTPException(422, f"Supported languages: {', '.join(LANGUAGES)}")
    if data.mode == "custom" and data.voice.lower() not in {v.lower() for v in VOICES}:
        raise HTTPException(422, f"Supported voices: {', '.join(VOICES)}")
    if data.mode != "custom" and "voice" in data.model_fields_set:
        raise HTTPException(422, "voice selects a preset only in custom mode")
    if data.mode != "design" and data.voice_description is not None:
        raise HTTPException(422, "voice_description is supported only in design mode")
    if data.mode == "design" and not effective_instruction(data):
        raise HTTPException(422, "Voice design needs a voice description or instructions")
    if re.search(r"<\|(?:sfx|prosody|emotion|style):", data.input):
        raise HTTPException(
            422,
            (
                "Use plain speech text and Qwen delivery instructions; unsupported"
                " model tags cannot be spoken"
            ),
        )
    reference = None
    if data.mode == "clone":
        if data.voice_clone_prompt is not None:
            if (
                data.reference_audio is not None
                or data.reference_text is not None
                or "x_vector_only_mode" in data.model_fields_set
            ):
                raise HTTPException(
                    422, "voice_clone_prompt replaces reference audio, text and x_vector_only_mode"
                )
            if data.instructions:
                raise HTTPException(422, "Clone mode does not support instructions")
            return None
        if not data.reference_audio or (
            not data.x_vector_only_mode
            and (not data.reference_text or not data.reference_text.strip())
        ):
            raise HTTPException(
                422,
                "Voice cloning requires reference_audio; reference_text is required "
                "unless x_vector_only_mode=true",
            )
        if data.instructions:
            raise HTTPException(422, "Clone mode does not support instructions")
        try:
            raw = base64.b64decode(data.reference_audio, validate=True)
            if len(raw) > 10 * 1024 * 1024:
                raise ValueError("Reference audio must be at most 10 MiB")
            with sf.SoundFile(io.BytesIO(raw)) as source:
                duration = len(source) / source.samplerate
                if not 1 <= duration <= 30 or source.channels > 2 or source.samplerate > 192000:
                    raise ValueError("Reference must be 1-30 seconds of mono/stereo audio")
                samples = source.read(dtype="float32", always_2d=True).mean(axis=1)
                if not np.isfinite(samples).all():
                    raise ValueError("Reference audio contains non-finite samples")
                reference = (samples, source.samplerate)
        except Exception as error:
            raise HTTPException(422, f"Invalid reference audio: {error}") from error
    elif (
        data.reference_audio is not None
        or data.reference_text is not None
        or data.voice_clone_prompt is not None
        or "x_vector_only_mode" in data.model_fields_set
    ):
        raise HTTPException(
            422,
            "Reference audio/text, voice_clone_prompt and x_vector_only_mode require clone mode",
        )
    return reference
