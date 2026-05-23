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

The app tries normal HTTP first. If that fetch extracts too little article
content, it falls back to Obscura-rendered HTML through the configured
`obscuraBinary` path, then runs the same extractor and summarizer. Responses
include `attempts` so the caller can see whether the result came from `http`,
`obscura`, or cache.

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
  "sources": [
    { "url": "https://example.com/a", "title": "Optional search title" }
  ],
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
