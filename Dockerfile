FROM python:3.11-slim-bookworm
WORKDIR /app
RUN pip install --no-cache-dir paramiko==4.0.0 PyMySQL==1.1.2 sqlglot==27.29.0
COPY server/ ./server/
COPY web/ ./web/
ENV PYTHONUNBUFFERED=1
CMD ["python", "server/server.py"]
