FROM python:3.11-slim-bookworm
WORKDIR /app
RUN pip install --no-cache-dir paramiko==4.0.0 PyMySQL==1.1.2 sqlglot==27.29.0
COPY terminal.py auth.py sqlpolicy.py terminal.js terminal.css editor.js evidence.py assets.py workspace.js server.py deploy.py slow.py index.html ui.css ui.js monitor.js monitor.css enroll.js slow.js slow.css ./
ENV PYTHONUNBUFFERED=1
CMD ["python", "server.py"]
