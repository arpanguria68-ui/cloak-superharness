# Swaparang OCR sidecar. RapidOCR (PP-OCR models on ONNX Runtime; PaddlePaddle itself crashes on ARM
# servers) finds the lines and turns the picture upright; OCR_ENGINE=mirage (default) has Cactus Mirage
# read it as well, rapid uses RapidOCR alone. Both are installed, with their weights
# fetched at build time (into the service user's cache) so it needs no network when it runs.
FROM python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends fonts-dejavu-core fonts-lohit-deva libfribidi0 libgl1 libglib2.0-0 libgomp1 \
    && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir "cactus-compute==4.*" "rapidocr==3.*" onnxruntime pillow numpy
# The Hindi reader (PP-OCRv5 Devanagari, Apache 2.0) and the face finder (YuNet, MIT), each checked
RUN mkdir /models && cd /models && python -c "import urllib.request as u; \
u.urlretrieve('https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/onnx/PP-OCRv5/rec/devanagari_PP-OCRv5_rec_mobile.onnx', 'hindi.onnx'); \
u.urlretrieve('https://media.githubusercontent.com/media/opencv/opencv_zoo/eb9f4f2d4b79b58e5513b5d25d5f0243a8357bf4/models/face_detection_yunet/face_detection_yunet_2026may.onnx', 'face.onnx')" \
    && echo "d6f0a906580e3fa6b324a318718f1f31f268b6ea8ef985f91c2012a37f52c91e  hindi.onnx" | sha256sum -c - \
    && echo "ebafce4e3c118d6554634be5c27ab333b4c047a9a8c3faf1d7cf93101c22f0f0  face.onnx" | sha256sum -c -
RUN useradd -m -r -u 10001 ocr
USER ocr
ENV HF_HUB_DISABLE_TELEMETRY=1
RUN python -c "import cactus; cactus.Mirage()" && python -c "from rapidocr import RapidOCR; RapidOCR()"
# fewer heaps: each request runs on its own thread
ENV HF_HUB_OFFLINE=1 MALLOC_ARENA_MAX=2
# MarkItDown (Microsoft, MIT) reads the text of PDFs, with packages of its own so the readers' stay as they are
USER root
RUN python -m venv /opt/pdf && /opt/pdf/bin/pip install --no-cache-dir "markitdown[pdf]==0.1.10" pillow \
    && /opt/pdf/bin/python -c "import pypdfium2; from markitdown.converters import PdfConverter"
USER ocr
WORKDIR /app
COPY server.py pdf_pages.py ./
EXPOSE 8090
HEALTHCHECK --interval=30s --timeout=5s CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8090/health')"
CMD ["python", "server.py"]
