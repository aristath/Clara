---
name: fetch-docs
description: Crawl a documentation site and save each page as clean markdown. Use this when the user wants to fetch, archive, or index documentation from a URL for offline reference or further processing.
---

# Fetch Docs

Crawl a documentation site starting from a root URL and save each page as a clean markdown file.

## Where to save

Default: `/home/aristath/assistant/data/raw/<topic>/`

Use a short, lowercase topic name derived from the site (e.g. `svelte`, `openai-api`). Create the directory first:

```
run_shell command="mkdir -p /home/aristath/assistant/data/raw/<topic>"
```

## Step 1 — Discover pages

Use `curl` to get raw HTML (preserves links), extract internal hrefs, and resolve them to absolute URLs:

```
run_shell command="curl -s '<root-url>' | grep -oP '(?<=href=\")[^\"]+' | grep -v '^#' | sort -u"
```

Filter to only links within the same docs section — drop external domains, blog posts, changelogs, anchors. If the root URL is `https://example.com/docs/`, keep only paths starting with `/docs/`.

For relative paths, prepend the base origin (`https://example.com`).

## Step 2 — Fetch and save each page

For each discovered URL:

1. Fetch with `fetch_url` — it strips HTML and returns clean text
2. Derive a filename from the URL path: `/docs/plugins/overview/` → `plugins-overview.md`, `/docs/` → `index.md`
3. Save the content in full — do not summarise

```
fetch_url url="<page-url>"
write_file path="/home/aristath/assistant/data/raw/<topic>/<filename>.md" content="<fetched content>"
```

## Step 3 — Handle failures

If a page fails to fetch, note it and continue. Do not stop the crawl.

## Step 4 — Report

When done: how many pages were saved, which (if any) failed.

## Constraints

- Stay within the docs section — do not follow links to external sites, marketing pages, or blog posts
- Save content in full — `data/raw/` is a source of truth, not a summary
- If the site has a sitemap (`/sitemap.xml`), prefer it over link scraping for completeness
