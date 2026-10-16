use crate::{
    ArticleAttempt, ArticleResponse, ArticleStatus, BatchReadRequest, CacheStatus, FetchMethod,
    ReadArticleRequest,
    config::Config,
    db::{CacheStats, Store},
    extract::{ExtractedArticle, extract_article, extract_text},
    fetch::{
        DocumentBody, FetchedDocument, fetch_document, fetch_html_with_obscura, looks_like_pdf_url,
        normalize_url,
    },
    pdf::extract_pdf,
    summarize::summarize,
};
use anyhow::{Context, Result};
use axum::{
    Json, Router,
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::Serialize;
use std::{net::SocketAddr, sync::Arc};
use tokio::sync::Semaphore;

#[derive(Clone)]
pub struct AppState {
    config: Arc<Config>,
    store: Store,
    fetches: Arc<Semaphore>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct HealthResponse {
    ok: bool,
    service: &'static str,
    data_dir: String,
    database: String,
    max_concurrent_fetches: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BatchResponse {
    ok: bool,
    results: Vec<ArticleResponse>,
}

#[derive(Debug, Serialize)]
struct ErrorResponse {
    ok: bool,
    error: String,
}

pub async fn serve(config: Config) -> Result<()> {
    let data_dir = config.data_dir_path();
    let database_path = config.database_path();
    let store = Store::open(&database_path)?;
    let state = AppState {
        fetches: Arc::new(Semaphore::new(config.max_concurrent_fetches)),
        config: Arc::new(config.clone()),
        store,
    };
    let app = Router::new()
        .route("/health", get(health))
        .route("/v1/cache/stats", get(cache_stats))
        .route("/v1/articles/read", post(read_article))
        .route("/v1/articles/batch-read", post(batch_read))
        .with_state(state);

    let addr: SocketAddr = format!("{}:{}", config.host, config.port)
        .parse()
        .context("parse listen address")?;
    tracing::info!(
        "clara-url-summarizer listening on http://{} using {}",
        addr,
        data_dir.display()
    );
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await?;
    Ok(())
}

async fn health(State(state): State<AppState>) -> Json<HealthResponse> {
    Json(HealthResponse {
        ok: true,
        service: "clara-url-summarizer",
        data_dir: state.config.data_dir_path().display().to_string(),
        database: state.config.database_path().display().to_string(),
        max_concurrent_fetches: state.config.max_concurrent_fetches,
    })
}

async fn cache_stats(State(state): State<AppState>) -> Result<Json<CacheStats>, AppError> {
    Ok(Json(state.store.stats()?))
}

async fn read_article(
    State(state): State<AppState>,
    Json(request): Json<ReadArticleRequest>,
) -> Result<Json<ArticleResponse>, AppError> {
    Ok(Json(read_article_inner(&state, request).await?))
}

async fn batch_read(
    State(state): State<AppState>,
    Json(request): Json<BatchReadRequest>,
) -> Result<Json<BatchResponse>, AppError> {
    let mut results = Vec::with_capacity(request.sources.len());
    for source in request.sources {
        results.push(
            read_article_inner(
                &state,
                ReadArticleRequest {
                    url: source.url,
                    title: source.title,
                    refresh: request.refresh,
                    include_content: request.include_content,
                },
            )
            .await?,
        );
    }
    Ok(Json(BatchResponse { ok: true, results }))
}

async fn read_article_inner(
    state: &AppState,
    request: ReadArticleRequest,
) -> Result<ArticleResponse> {
    let url = normalize_url(&request.url)?;
    if !request.refresh {
        if let Some(mut cached) = state.store.get_ok(&url)? {
            cached.cache_status = CacheStatus::Hit;
            cached.method = FetchMethod::Cache;
            if !request.include_content {
                cached.content = None;
            }
            return Ok(cached);
        }
        // A URL that failed recently returns its stored failure instead of
        // being re-fetched, so a poison URL can't drive a fetch-fail-refetch
        // loop that pins obscura and OOMs the box.
        if let Some(mut cached) = state
            .store
            .get_recent_failure(&url, state.config.failure_cooldown_ms())?
        {
            cached.cache_status = CacheStatus::Hit;
            cached.method = FetchMethod::Cache;
            if !request.include_content {
                cached.content = None;
            }
            return Ok(cached);
        }
    }

    let _permit = state.fetches.acquire().await?;
    let FetchExtraction {
        fetched,
        extracted,
        attempts,
    } = match fetch_and_extract(state, &url).await {
        Ok(success) => success,
        Err(failure) => {
            let response = ArticleResponse {
                ok: false,
                url,
                final_url: failure.final_url,
                title: request.title.unwrap_or_default(),
                summary: String::new(),
                content: None,
                content_chars: 0,
                summary_chars: 0,
                cache_status: if request.refresh {
                    CacheStatus::Refreshed
                } else {
                    CacheStatus::Miss
                },
                status: failure.status,
                method: failure.method,
                error: Some(failure.error),
                metrics: Default::default(),
                attempts: failure.attempts,
            };
            state.store.upsert(&response)?;
            return Ok(response);
        }
    };

    let mut metrics = extracted.metrics.clone();
    metrics.html_bytes = fetched.source_bytes;
    metrics.html_chars = fetched.source_chars();
    let mut summary = summarize(
        &extracted.text,
        state.config.max_input_sentences,
        state.config.max_summary_sentences,
    );
    // Short text and code-only documents are still valid readable content even
    // when the sentence-based summarizer has nothing to select.
    if summary.trim().is_empty() && matches!(&fetched.body, DocumentBody::Text(_)) {
        summary = extracted.text.trim().to_string();
    }
    let status = if summary.trim().is_empty() {
        ArticleStatus::SummaryFailed
    } else {
        ArticleStatus::Ok
    };
    let content_chars = extracted.markdown.chars().count();
    let summary_chars = summary.chars().count();
    let response = ArticleResponse {
        ok: status == ArticleStatus::Ok,
        url: fetched.url,
        final_url: fetched.final_url,
        title: if extracted.title.trim().is_empty() {
            request.title.unwrap_or_default()
        } else {
            extracted.title
        },
        summary,
        content: if request.include_content {
            Some(extracted.markdown.clone())
        } else {
            None
        },
        content_chars,
        summary_chars,
        cache_status: if request.refresh {
            CacheStatus::Refreshed
        } else {
            CacheStatus::Miss
        },
        status,
        method: fetched.method,
        error: (status == ArticleStatus::SummaryFailed).then(|| "empty summary".to_string()),
        metrics,
        attempts,
    };

    let mut stored = response.clone();
    stored.content = Some(extracted.markdown);
    state.store.upsert(&stored)?;
    Ok(response)
}

struct FetchExtraction {
    fetched: FetchedDocument,
    extracted: ExtractedArticle,
    attempts: Vec<ArticleAttempt>,
}

struct FetchExtractionFailure {
    status: ArticleStatus,
    method: FetchMethod,
    final_url: String,
    error: String,
    attempts: Vec<ArticleAttempt>,
}

async fn fetch_and_extract(
    state: &AppState,
    url: &str,
) -> Result<FetchExtraction, FetchExtractionFailure> {
    let mut attempts = Vec::new();
    let mut last_final_url = String::new();
    let mut try_obscura = !looks_like_pdf_url(url);

    match fetch_document(
        url,
        state.config.fetch_timeout_seconds,
        state.config.raw_html_cap_bytes,
        state.config.raw_pdf_cap_bytes,
    )
    .await
    {
        Ok(fetched) => {
            try_obscura = matches!(&fetched.body, DocumentBody::Html(_));
            match extracted_attempt(state, fetched).await {
                Ok(success) => {
                    attempts.push(success_attempt(&success.fetched, &success.extracted));
                    return Ok(FetchExtraction {
                        attempts,
                        ..success
                    });
                }
                Err((fetched, error)) => {
                    last_final_url = fetched.final_url.clone();
                    attempts.push(failed_attempt(
                        fetched.method,
                        "extraction_failed",
                        Some(fetched.final_url),
                        Some(fetched.source_bytes),
                        Some(fetched.truncated),
                        Some(error),
                    ));
                }
            }
        }
        Err(error) => attempts.push(failed_attempt(
            FetchMethod::Http,
            "fetch_error",
            None,
            None,
            None,
            Some(error.to_string()),
        )),
    }

    if try_obscura {
        let obscura_binary = state.config.obscura_binary_path();
        match fetch_html_with_obscura(
            url,
            state.config.fetch_timeout_seconds,
            state.config.raw_html_cap_bytes,
            &obscura_binary,
            &state.config.obscura_wait_until,
        )
        .await
        {
            Ok(fetched) => match extracted_attempt(state, fetched).await {
                Ok(success) => {
                    attempts.push(success_attempt(&success.fetched, &success.extracted));
                    return Ok(FetchExtraction {
                        attempts,
                        ..success
                    });
                }
                Err((fetched, error)) => {
                    last_final_url = fetched.final_url.clone();
                    attempts.push(failed_attempt(
                        fetched.method,
                        "extraction_failed",
                        Some(fetched.final_url),
                        Some(fetched.source_bytes),
                        Some(fetched.truncated),
                        Some(error),
                    ));
                }
            },
            Err(error) => attempts.push(failed_attempt(
                FetchMethod::Obscura,
                "fetch_error",
                None,
                None,
                None,
                Some(error.to_string()),
            )),
        }
    }

    let has_extraction_failure = attempts
        .iter()
        .any(|attempt| attempt.reason == "extraction_failed");
    let status = if has_extraction_failure {
        ArticleStatus::ExtractionFailed
    } else {
        ArticleStatus::FetchFailed
    };
    let method = attempts
        .last()
        .map(|attempt| attempt.method)
        .unwrap_or(FetchMethod::Http);
    let error = attempts
        .iter()
        .map(|attempt| {
            let error = attempt.error.as_deref().unwrap_or(attempt.reason.as_str());
            format!("{}: {error}", attempt.method.as_str())
        })
        .collect::<Vec<_>>()
        .join("; ");
    Err(FetchExtractionFailure {
        status,
        method,
        final_url: last_final_url,
        error,
        attempts,
    })
}

async fn extracted_attempt(
    state: &AppState,
    mut fetched: FetchedDocument,
) -> Result<FetchExtraction, (FetchedDocument, String)> {
    let extracted = match &fetched.body {
        DocumentBody::Html(html) => extract_article(html),
        DocumentBody::Text(text) => extract_text(text),
        DocumentBody::Pdf(bytes) => extract_pdf(
            bytes,
            &state.config.pdftotext_binary_path(),
            state.config.fetch_timeout_seconds,
            state.config.raw_html_cap_bytes,
        )
        .await
        .map(|(article, truncated)| {
            fetched.truncated |= truncated;
            article
        })
        .map_err(|error| error.to_string()),
    };
    match extracted {
        Ok(extracted) => Ok(FetchExtraction {
            fetched,
            extracted,
            attempts: Vec::new(),
        }),
        Err(error) => Err((fetched, error)),
    }
}

fn success_attempt(fetched: &FetchedDocument, extracted: &ExtractedArticle) -> ArticleAttempt {
    ArticleAttempt {
        method: fetched.method,
        ok: true,
        reason: "ok".into(),
        final_url: Some(fetched.final_url.clone()),
        html_bytes: Some(fetched.source_bytes),
        truncated: Some(fetched.truncated),
        error: None,
        metrics: Some(extracted.metrics.clone()),
    }
}

fn failed_attempt(
    method: FetchMethod,
    reason: &str,
    final_url: Option<String>,
    html_bytes: Option<usize>,
    truncated: Option<bool>,
    error: Option<String>,
) -> ArticleAttempt {
    ArticleAttempt {
        method,
        ok: false,
        reason: reason.into(),
        final_url,
        html_bytes,
        truncated,
        error,
        metrics: None,
    }
}

async fn shutdown_signal() {
    let _ = tokio::signal::ctrl_c().await;
}

#[derive(Debug)]
struct AppError(anyhow::Error);

impl<E> From<E> for AppError
where
    E: Into<anyhow::Error>,
{
    fn from(error: E) -> Self {
        Self(error.into())
    }
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        let status = StatusCode::BAD_REQUEST;
        let body = Json(ErrorResponse {
            ok: false,
            error: self.0.to_string(),
        });
        (status, body).into_response()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn fixture(
        media_type: &'static str,
        body: &'static str,
        cap: usize,
    ) -> (
        AppState,
        String,
        tempfile::TempDir,
        tokio::task::JoinHandle<()>,
    ) {
        let dir = tempfile::tempdir().unwrap();
        let mut config: Config =
            serde_json::from_str(include_str!("../config.default.json")).unwrap();
        config.raw_html_cap_bytes = cap;
        // Any attempted browser fallback would fail, so a successful read also
        // proves that plain text never depends on the browser.
        config.obscura_binary = dir.path().join("no-browser").to_string_lossy().into_owned();
        let state = AppState {
            config: Arc::new(config),
            store: Store::open(&dir.path().join("cache.sqlite")).unwrap(),
            fetches: Arc::new(Semaphore::new(1)),
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/README.md", listener.local_addr().unwrap());
        let app = Router::new().route(
            "/README.md",
            get(move || async move { ([(axum::http::header::CONTENT_TYPE, media_type)], body) }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (state, url, dir, server)
    }

    fn request(url: &str, include_content: bool) -> ReadArticleRequest {
        ReadArticleRequest {
            url: url.into(),
            title: None,
            refresh: false,
            include_content,
        }
    }

    #[tokio::test]
    async fn reads_raw_markdown_and_plain_text_and_preserves_cached_content() {
        let body = "# Memory engine\r\n\r\nA standalone library for memories stored in Markdown.\r\n\r\n```go\r\n  fmt.Println(\"Αυτό <value> & data\")\r\n```\r\n";
        for media_type in [
            "text/plain; charset=utf-8",
            "Text/Markdown; charset=UTF-8",
            "text/x-markdown",
        ] {
            let (state, url, _dir, server) = fixture(media_type, body, 2_000_000).await;
            let result = read_article_inner(&state, request(&url, true))
                .await
                .unwrap();
            server.abort();
            assert!(result.ok, "{:?}", result.error);
            assert_eq!(result.content.as_deref(), Some(body));
            assert_eq!(result.title, "Memory engine");
            assert_eq!(result.method, FetchMethod::Http);
            assert_eq!(result.attempts.len(), 1);
            assert!(result.attempts[0].ok);
            assert_eq!(result.metrics.html_bytes, body.len());
            assert_eq!(result.content_chars, body.chars().count());

            let hidden = read_article_inner(&state, request(&url, false))
                .await
                .unwrap();
            assert!(hidden.ok);
            assert!(hidden.content.is_none());
            assert_eq!(hidden.cache_status, CacheStatus::Hit);
            let cached = read_article_inner(&state, request(&url, true))
                .await
                .unwrap();
            assert_eq!(cached.content.as_deref(), Some(body));
        }
    }

    #[tokio::test]
    async fn reads_short_text_without_sentence_summary_and_honors_size_cap() {
        let (state, url, _dir, server) = fixture("text/plain", "Hello world\nmore text", 11).await;
        let result = read_article_inner(&state, request(&url, true))
            .await
            .unwrap();
        server.abort();
        assert!(result.ok, "{:?}", result.error);
        assert_eq!(result.content.as_deref(), Some("Hello world"));
        assert_eq!(result.summary, "Hello world");
        assert_eq!(result.attempts.len(), 1);
        assert_eq!(result.attempts[0].truncated, Some(true));
    }

    #[tokio::test]
    async fn empty_text_fails_without_browser_and_retains_failure_cooldown() {
        let (state, url, _dir, server) = fixture("text/plain", " \n\t", 1000).await;
        let result = read_article_inner(&state, request(&url, true))
            .await
            .unwrap();
        server.abort();
        assert!(!result.ok);
        assert_eq!(result.error.as_deref(), Some("http: empty text document"));
        assert_eq!(result.attempts.len(), 1);
        let cached = read_article_inner(&state, request(&url, true))
            .await
            .unwrap();
        assert_eq!(cached.cache_status, CacheStatus::Hit);
        assert_eq!(cached.error, result.error);
    }

    #[tokio::test]
    async fn html_at_markdown_url_still_uses_article_validation_and_browser_fallback() {
        let (state, url, _dir, server) = fixture(
            "text/html",
            "<html><body>Login required</body></html>",
            1000,
        )
        .await;
        let result = read_article_inner(&state, request(&url, true))
            .await
            .unwrap();
        server.abort();
        assert!(!result.ok);
        assert_eq!(result.attempts.len(), 2);
        assert_eq!(
            result.attempts[0].error.as_deref(),
            Some("no article-like content found")
        );
        assert_eq!(result.attempts[1].method, FetchMethod::Obscura);
    }
}
