FROM python:3.11-slim
RUN apt-get update && apt-get install -y --no-install-recommends libsndfile1 gcc libc6-dev && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir torch==2.3.1 --index-url https://download.pytorch.org/whl/cpu
RUN pip install --no-cache-dir resemblyzer soundfile "numpy<2" "setuptools<70"
COPY sim.py /sim.py
ENTRYPOINT ["python", "/sim.py"]
