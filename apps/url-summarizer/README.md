# Clara URL Summarizer

Rust satellite app for fetching article URLs, extracting readable markdown, summarizing the article, and caching the result.

The source lives in the Clara repo, but runtime data belongs to this app only.

```text
~/.clara-url-summarizer/
  config.json
  content.sqlite
  bin/
    clara-url-summarizer
    obscura
```

No Clara Core working directory is used.

## Run

```bash
cargo run --manifest-path apps/url-summarizer/Cargo.toml -- serve
```

On first boot the app creates `~/.clara-url-summarizer/config.json` from `apps/url-summarizer/config.default.json`.

## HTTP API

```http
GET /health
GET /v1/cache/stats
POST /v1/articles/read
POST /v1/articles/batch-read
```

The app tries normal HTTP first. HTML that extracts too little article content
falls back to Obscura-rendered HTML through the configured `obscuraBinary`
path. PDF responses are passed to Poppler's `pdftotext` binary and do not use an
OCR fallback. The toolbox running the service must therefore provide
`poppler-utils`. Responses include `attempts` so the caller can see whether the
result came from `http`, `pdf`, `obscura`, or cache.

Responses with a `text/plain`, `text/markdown`, or `text/x-markdown` media type
are read directly over HTTP. Their content is preserved, including code fences
and whitespace, without HTML article-length requirements or a browser fallback.
Short text documents that have no summarizable sentences use their text as the
summary. Failed reads from older extractor versions are retried once after an
upgrade; subsequent failures keep the configured cooldown.

Read one URL:

```json
{
  "url": "https://example.com/article",
  "refresh": false,
  "includeContent": false
}
```

Batch read:

```json
{
  "sources": [{ "url": "https://example.com/a", "title": "Optional search title" }],
  "refresh": false,
  "includeContent": false
}
```

## MCP

The MCP adapter expects the HTTP service to already be running locally:

```bash
cargo run --manifest-path apps/url-summarizer/Cargo.toml -- mcp
```

It exposes:

```text
article_read
article_batch_read
article_cache_stats
```

## Development and operation

```sh
cargo test --manifest-path apps/url-summarizer/Cargo.toml
cargo build --release --manifest-path apps/url-summarizer/Cargo.toml
```

Defaults live in [config.default.json](config.default.json); the service reads
its independent user config rather than Clara Core's device settings. Run the
HTTP service before the MCP adapter. Clara's `read_url` tool calls this service;
its cache and article data are separate from Core semantic memory.

The [systemd template](../../systemd/clara-url-summarizer.service) describes
the host/toolbox launch arrangement. Check the effective unit and `/health`
before assuming the installed binary is the one just built.
See [operations](../../docs/operations.md), [storage](../../docs/storage.md),
and the [documentation index](../../docs/README.md).
