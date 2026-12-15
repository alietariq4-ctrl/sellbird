FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    SELLBIRD_HOME=/app \
    PORT=5555 \
    LEADGEN_CLOUD=1 \
    SELLBIRD_CLOUD=1 \
    LEADGEN_CLOUD_DATA_STATE=1

# System deps (curl needed for the Claude CLI installer)
RUN apt-get update && apt-get install -y --no-install-recommends \
    curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Python deps first (cached layer — rebuilds only when requirements change),
# then Chromium + its system libraries in the same layer cleanup pass.
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt \
    && playwright install --with-deps chromium \
    && rm -rf /var/lib/apt/lists/* /root/.cache

# Match the checkout owner on Linux; remain non-root.
ARG SELLBIRD_UID=1000
ARG SELLBIRD_GID=1000
RUN test "$SELLBIRD_UID" -gt 0 && test "$SELLBIRD_GID" -gt 0 \
    && groupadd --gid "$SELLBIRD_GID" sellbird \
    && useradd --create-home --uid "$SELLBIRD_UID" --gid "$SELLBIRD_GID" sellbird \
    && mkdir -p /app/data \
    && chown -R sellbird:sellbird /app /ms-playwright

# Copy project (config/prompts are typically bind-mounted over these at runtime)
COPY --chown=sellbird:sellbird sellbird/ sellbird/
COPY --chown=sellbird:sellbird harvey_brain/ harvey_brain/
COPY --chown=sellbird:sellbird prompts/ prompts/
COPY --chown=sellbird:sellbird skills/ skills/
COPY --chown=sellbird:sellbird sellbird.yaml brain.yaml.example .env.example asgi.py pyproject.toml ./

USER sellbird
ENV PATH="/home/sellbird/.local/bin:${PATH}"

# Claude Code CLI, installed as the runtime user so ~/.local/bin is correct.
# Download separately so fetch failures cannot be hidden by a shell pipeline.
# Fail the build if installation or Sellbird's CLI isolation check fails.
RUN installer="$(mktemp)" \
    && curl -fsSL https://claude.ai/install.sh -o "$installer" \
    && bash "$installer" \
    && rm "$installer" \
    && python -c "from sellbird.claude_runtime import check_cli; print(check_cli())"

EXPOSE 5555

# Healthy = the cloud dashboard HTTP health endpoint responds 200 on PORT.
HEALTHCHECK --interval=1m --timeout=10s --start-period=1m --retries=3 \
  CMD python -c "import os, urllib.request; urllib.request.urlopen(f'http://127.0.0.1:{os.environ.get(\"PORT\", \"5555\")}/health', timeout=5).read()"

# Cloud SaaS default: serves LeadGen landing page on `/`, email/password auth,
# and honors $PORT + reverse-proxy HTTPS headers. Local docker-compose overrides CMD to ["dashboard"].
ENTRYPOINT ["python", "-m", "sellbird"]
CMD ["dashboard", "--cloud"]
