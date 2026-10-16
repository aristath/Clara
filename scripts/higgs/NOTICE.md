# Higgs PyTorch adapter provenance

Adapted from `multimodalart/higgs-audio-v3-tts-4b-transformers`, revision
`30f01593ee6a12efa586c92455afe4b76e45095d` (modeling and configuration Python files).
Source: https://huggingface.co/multimodalart/higgs-audio-v3-tts-4b-transformers

Clara downloads the **official Boson weights**, without conversions or retraining.
The original and port checkpoint both have SHA-256
`2f7965264c360b38180885006944aa16bd1de20f4e6cff79f6473bfcf8ae3d5a`.
The model's upstream license is retained in the downloaded snapshot:
https://huggingface.co/bosonai/higgs-tts-3-4b/blob/main/LICENSE

Changes: offline local codec loading; explicit Transformers 5.5 tied-weight mapping;
trained-context validation; per-step cancellation; and completion metadata reporting.
The eight-codebook delay pattern and native prompt/sampling semantics are retained.
The bundled chat template is a generic Qwen chat template; Higgs speech generation
uses the speech-specific `<|tts|>/<|ref_text|>/<|ref_audio|>/<|text|>/<|audio|>`
sequence, as in the upstream inference implementation. It is not a chat-LLM request.
