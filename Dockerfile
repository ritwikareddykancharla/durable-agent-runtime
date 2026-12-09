FROM python:3.12-slim

WORKDIR /app

RUN pip install --no-cache-dir uv

COPY pyproject.toml README.md LICENSE ./
COPY src ./src
COPY ui ./ui
COPY doc ./doc
COPY bench ./bench

RUN uv sync --no-dev

EXPOSE 8000

CMD ["uv", "run", "uvicorn", "durable_agent.api:app", "--host", "0.0.0.0", "--port", "8000"]
