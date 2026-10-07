FROM docker.io/library/python:3.12-slim@sha256:cab2dbf575e971934a81e4622f5aba17aa7929719bd7e31033a3a83b97fd0464
RUN apt-get update && apt-get install -y --no-install-recommends libgomp1 libsndfile1 && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu torch==2.14.1+cpu
RUN pip install --no-cache-dir qwen-asr==0.0.6 transformers==4.57.6 numpy==2.5.3 soundfile==0.14.0 fastapi==0.142.2 'uvicorn[standard]==0.54.0'
RUN python -c 'import torch; from qwen_asr import Qwen3ASRModel; assert torch.version.cuda is None and not torch.xpu.is_available()'
ENV HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 PYTHONUNBUFFERED=1 OMP_NUM_THREADS=4 ASR_CPU_THREADS=4
ENTRYPOINT ["python", "/server.py"]
