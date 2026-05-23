use crate::{
    ArticleResponse, ArticleStatus, BatchReadRequest, CacheStatus, FetchMethod, ReadArticleRequest,
    config::Config,
    db::{CacheStats, Store},
    extract::extract_article,
    fetch::{fetch_html, normalize_url},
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
    }

    let _permit = state.fetches.acquire().await?;
    let fetched = match fetch_html(
        &url,
        state.config.fetch_timeout_seconds,
        state.config.raw_html_cap_bytes,
    )
    .await
    {
        Ok(fetched) => fetched,
        Err(error) => {
            let response = ArticleResponse {
                ok: false,
                url,
                final_url: String::new(),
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
                status: ArticleStatus::FetchFailed,
                method: FetchMethod::Http,
                error: Some(error.to_string()),
                metrics: Default::default(),
            };
            state.store.upsert(&response)?;
            return Ok(response);
        }
    };

    let extracted = match extract_article(&fetched.html) {
        Ok(extracted) => extracted,
        Err(error) => {
            let response = ArticleResponse {
                ok: false,
                url: fetched.url,
                final_url: fetched.final_url,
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
                status: ArticleStatus::ExtractionFailed,
                method: FetchMethod::Http,
                error: Some(error),
                metrics: Default::default(),
            };
            state.store.upsert(&response)?;
            return Ok(response);
        }
    };

    let mut metrics = extracted.metrics.clone();
    metrics.html_bytes = fetched.html_bytes;
    metrics.html_chars = fetched.html.chars().count();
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
        method: FetchMethod::Http,
        error: (status == ArticleStatus::SummaryFailed).then(|| "empty summary".to_string()),
        metrics,
    };

    let mut stored = response.clone();
    stored.content = Some(extracted.markdown);
    state.store.upsert(&stored)?;
    Ok(response)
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
