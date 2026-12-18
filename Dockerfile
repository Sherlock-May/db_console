FROM python:3.11-slim-bookworm
WORKDIR /app
RUN pip install --no-cache-dir paramiko==4.0.0 PyMySQL==1.1.2
RUN python -c "from cryptography.hazmat.primitives.kdf.argon2 import Argon2id; assert hasattr(Argon2id, 'derive_phc_encoded')"
COPY server/ ./server/
COPY web/ ./web/
ENV PYTHONUNBUFFERED=1
CMD ["python", "server/server.py"]
