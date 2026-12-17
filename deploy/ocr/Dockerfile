# Swaparang OCR sidecar. RapidOCR (PP-OCR models on ONNX Runtime; PaddlePaddle itself crashes on ARM
# servers) finds the lines and turns the picture upright; OCR_ENGINE=mirage (default) has Cactus Mirage
# read it as well, rapid uses RapidOCR alone. Both are installed, with their weights
# fetched at build time (into the service user's cache) so it needs no network when it runs.
FROM python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends fonts-dejavu-core libgl1 libglib2.0-0 libgomp1 \
    && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir "cactus-compute==4.*" "rapidocr==3.*" onnxruntime pillow numpy
RUN useradd -m -r -u 10001 ocr
USER ocr
ENV HF_HUB_DISABLE_TELEMETRY=1
RUN python -c "import cactus; cactus.Mirage()" && python -c "from rapidocr import RapidOCR; RapidOCR()"
ENV HF_HUB_OFFLINE=1
WORKDIR /app
COPY server.py .
EXPOSE 8090
HEALTHCHECK --interval=30s --timeout=5s CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8090/health')"
CMD ["python", "server.py"]
