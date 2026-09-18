use crate::{
    ArticleAttempt, ArticleResponse, ArticleStatus, BatchReadRequest, CacheStatus, FetchMethod,
    ReadArticleRequest,
    config::Config,
    db::{CacheStats, Store},
    extract::{ExtractedArticle, extract_article},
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
            // Failures cached by the old HTML-only implementation must get one
            // chance through the PDF extractor after an upgrade.
            if !looks_like_pdf_url(&url) || cached.method == FetchMethod::Pdf {
                cached.cache_status = CacheStatus::Hit;
                cached.method = FetchMethod::Cache;
                if !request.include_content {
                    cached.content = None;
                }
                return Ok(cached);
            }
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
    let summary = summarize(
        &extracted.text,
        state.config.max_input_sentences,
        state.config.max_summary_sentences,
    );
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
            try_obscura = fetched.method != FetchMethod::Pdf;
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
