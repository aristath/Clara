# Clara Embeddings

OpenAI-compatible embeddings satellite app for Clara.

The source lives in the Clara repo. Runtime model data, virtualenvs, and caches
belong to the app data directory:

```text
~/.clara-embeddings/
  venvs/ov/
  hf-openvino/
```

## Run

```bash
/home/aristath/.clara-embeddings/venvs/ov/bin/python -u apps/embeddings/server.py --host 0.0.0.0 --port 8091 --device GPU
```

## HTTP API

```http
GET /health
GET /v1/models
POST /v1/embeddings
POST /embeddings
```

`POST /v1/embeddings` follows the OpenAI embeddings response shape. It returns
JSON float arrays by default and when `encoding_format` is `"float"`. When
`encoding_format` is `"base64"`, it returns little-endian float32 bytes encoded
as base64, matching OpenAI SDK expectations.
