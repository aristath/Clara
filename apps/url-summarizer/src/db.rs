use crate::{
    ArticleAttempt, ArticleMetrics, ArticleResponse, ArticleStatus, CacheStatus, FetchMethod,
};
use anyhow::{Context, Result};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use std::{
    fs,
    path::Path,
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

// Bump when extraction changes so old failures get one attempt with the new
// extractor. Newly recorded failures retain the normal retry cooldown.
const EXTRACTION_VERSION: i64 = 1;

#[derive(Clone)]
pub struct Store {
    connection: Arc<Mutex<Connection>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheStats {
    pub rows: i64,
    pub ok_rows: i64,
    pub fetch_failed_rows: i64,
    pub extraction_failed_rows: i64,
    pub summary_failed_rows: i64,
    pub content_rows: i64,
    pub summary_rows: i64,
    pub avg_content_chars: f64,
    pub avg_summary_chars: f64,
}

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .with_context(|| format!("create database directory {}", parent.display()))?;
        }
        let connection =
            Connection::open(path).with_context(|| format!("open database {}", path.display()))?;
        initialize(&connection)?;
        Ok(Self {
            connection: Arc::new(Mutex::new(connection)),
        })
    }

    pub fn get_ok(&self, url: &str) -> Result<Option<ArticleResponse>> {
        let connection = self.connection.lock().expect("database lock poisoned");
        let row = connection
            .query_row(
                r#"
                SELECT url, final_url, title, summary, content, status, method, error, metrics_json, attempts_json
                FROM article_cache
                WHERE url = ?1 AND status = 'ok' AND length(content) > 0
                "#,
                [url],
                response_from_row,
            )
            .optional()?;
        if row.is_some() {
            connection.execute(
                "UPDATE article_cache SET last_accessed = ?1 WHERE url = ?2",
                params![now_ms(), url],
            )?;
        }
        Ok(row)
    }

    /// Return a cached non-ok result for `url` if it was last updated within
    /// `cooldown_ms`. Lets the caller skip re-fetching a URL that just failed,
    /// so a poison URL can't drive a tight fetch-fail-refetch loop.
    pub fn get_recent_failure(
        &self,
        url: &str,
        cooldown_ms: i64,
    ) -> Result<Option<ArticleResponse>> {
        if cooldown_ms <= 0 {
            return Ok(None);
        }
        let connection = self.connection.lock().expect("database lock poisoned");
        let cutoff = now_ms().saturating_sub(cooldown_ms);
        let row = connection
            .query_row(
                r#"
                SELECT url, final_url, title, summary, content, status, method, error, metrics_json, attempts_json
                FROM article_cache
                WHERE url = ?1 AND status != 'ok' AND updated_at >= ?2 AND extraction_version = ?3
                "#,
                params![url, cutoff, EXTRACTION_VERSION],
                response_from_row,
            )
            .optional()?;
        Ok(row)
    }

    pub fn upsert(&self, response: &ArticleResponse) -> Result<()> {
        let connection = self.connection.lock().expect("database lock poisoned");
        let now = now_ms();
        let metrics_json = serde_json::to_string(&response.metrics)?;
        let attempts_json = serde_json::to_string(&response.attempts)?;
        connection.execute(
            r#"
            INSERT INTO article_cache (
                url, final_url, title, summary, content, status, method, error,
                attempts_json, metrics_json, created_at, updated_at, last_accessed, extraction_version
            )
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11, ?11, ?12)
            ON CONFLICT(url) DO UPDATE SET
                final_url = excluded.final_url,
                title = excluded.title,
                summary = excluded.summary,
                content = excluded.content,
                status = excluded.status,
                method = excluded.method,
                error = excluded.error,
                attempts_json = excluded.attempts_json,
                metrics_json = excluded.metrics_json,
                extraction_version = excluded.extraction_version,
                updated_at = excluded.updated_at,
                last_accessed = excluded.last_accessed
            "#,
            params![
                response.url,
                response.final_url,
                response.title,
                response.summary,
                response.content.clone().unwrap_or_default(),
                response.status.as_str(),
                response.method.as_str(),
                response.error,
                attempts_json,
                metrics_json,
                now,
                EXTRACTION_VERSION,
            ],
        )?;
        Ok(())
    }

    pub fn stats(&self) -> Result<CacheStats> {
        let connection = self.connection.lock().expect("database lock poisoned");
        connection
            .query_row(
                r#"
                SELECT
                    COUNT(*),
					COALESCE(SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END), 0),
					COALESCE(SUM(CASE WHEN status = 'fetch_failed' THEN 1 ELSE 0 END), 0),
					COALESCE(SUM(CASE WHEN status = 'extraction_failed' THEN 1 ELSE 0 END), 0),
					COALESCE(SUM(CASE WHEN status = 'summary_failed' THEN 1 ELSE 0 END), 0),
					COALESCE(SUM(CASE WHEN length(content) > 0 THEN 1 ELSE 0 END), 0),
					COALESCE(SUM(CASE WHEN length(summary) > 0 THEN 1 ELSE 0 END), 0),
                    COALESCE(AVG(NULLIF(length(content), 0)), 0),
                    COALESCE(AVG(NULLIF(length(summary), 0)), 0)
                FROM article_cache
                "#,
                [],
                |row| {
                    Ok(CacheStats {
                        rows: row.get(0)?,
                        ok_rows: row.get(1)?,
                        fetch_failed_rows: row.get(2)?,
                        extraction_failed_rows: row.get(3)?,
                        summary_failed_rows: row.get(4)?,
                        content_rows: row.get(5)?,
                        summary_rows: row.get(6)?,
                        avg_content_chars: row.get(7)?,
                        avg_summary_chars: row.get(8)?,
                    })
                },
            )
            .context("read cache stats")
    }
}

fn initialize(connection: &Connection) -> Result<()> {
    connection.pragma_update(None, "journal_mode", "WAL")?;
    connection.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS article_cache (
            url           TEXT PRIMARY KEY,
            final_url     TEXT NOT NULL DEFAULT '',
            title         TEXT NOT NULL DEFAULT '',
            summary       TEXT NOT NULL DEFAULT '',
            content       TEXT NOT NULL DEFAULT '',
            status        TEXT NOT NULL,
            method        TEXT NOT NULL,
            error         TEXT,
            extraction_version INTEGER NOT NULL DEFAULT 0,
            attempts_json TEXT NOT NULL DEFAULT '[]',
            metrics_json  TEXT NOT NULL DEFAULT '{}',
            created_at    INTEGER NOT NULL,
            updated_at    INTEGER NOT NULL,
            last_accessed INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_article_cache_status ON article_cache(status);
        CREATE INDEX IF NOT EXISTS idx_article_cache_last_accessed ON article_cache(last_accessed);
        "#,
    )?;
    let has_version = connection
        .prepare("PRAGMA table_info(article_cache)")?
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?
        .iter()
        .any(|column| column == "extraction_version");
    if !has_version {
        connection.execute_batch(
            "ALTER TABLE article_cache ADD COLUMN extraction_version INTEGER NOT NULL DEFAULT 0",
        )?;
    }
    Ok(())
}

fn response_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ArticleResponse> {
    let url: String = row.get(0)?;
    let final_url: String = row.get(1)?;
    let title: String = row.get(2)?;
    let summary: String = row.get(3)?;
    let content: String = row.get(4)?;
    let status: String = row.get(5)?;
    let method: String = row.get(6)?;
    let error: Option<String> = row.get(7)?;
    let metrics_json: String = row.get(8)?;
    let attempts_json: String = row.get(9)?;
    let metrics = serde_json::from_str(&metrics_json).unwrap_or_else(|_| ArticleMetrics::default());
    let attempts =
        serde_json::from_str(&attempts_json).unwrap_or_else(|_| Vec::<ArticleAttempt>::new());
    let status = ArticleStatus::from_db_value(&status);
    Ok(ArticleResponse {
        ok: status == ArticleStatus::Ok,
        url,
        final_url,
        title,
        summary_chars: summary.chars().count(),
        summary,
        content_chars: content.chars().count(),
        content: Some(content),
        cache_status: CacheStatus::Hit,
        status,
        method: FetchMethod::from_db_value(&method),
        error,
        metrics,
        attempts,
    })
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(i64::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn failed_response(url: &str) -> ArticleResponse {
        ArticleResponse {
            ok: false,
            url: url.into(),
            final_url: url.into(),
            title: String::new(),
            summary: String::new(),
            content: Some(String::new()),
            content_chars: 0,
            summary_chars: 0,
            cache_status: CacheStatus::Miss,
            status: ArticleStatus::FetchFailed,
            method: FetchMethod::Obscura,
            error: Some("obscura timed out".into()),
            metrics: ArticleMetrics::default(),
            attempts: Vec::new(),
        }
    }

    fn temp_store() -> Store {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!("clara-urlsum-test-{unique}.sqlite"));
        Store::open(&path).unwrap()
    }

    #[test]
    fn recent_failure_returned_within_cooldown() {
        let store = temp_store();
        let url = "https://example.com/poison";
        store.upsert(&failed_response(url)).unwrap();

        let hit = store.get_recent_failure(url, 60_000).unwrap();
        assert!(hit.is_some());
        let hit = hit.unwrap();
        assert!(!hit.ok);
        assert_eq!(hit.status, ArticleStatus::FetchFailed);

        // ok-cache must not surface a failed row
        assert!(store.get_ok(url).unwrap().is_none());
    }

    #[test]
    fn recent_failure_skipped_when_cooldown_disabled() {
        let store = temp_store();
        let url = "https://example.com/poison";
        store.upsert(&failed_response(url)).unwrap();
        assert!(store.get_recent_failure(url, 0).unwrap().is_none());
    }

    #[test]
    fn migrates_legacy_cache_and_retries_old_failures_once() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cache.sqlite");
        let url = "https://example.com/README.md";
        {
            let store = Store::open(&path).unwrap();
            store.upsert(&failed_response(url)).unwrap();
            store
                .connection
                .lock()
                .unwrap()
                .execute_batch("ALTER TABLE article_cache DROP COLUMN extraction_version")
                .unwrap();
        }
        let store = Store::open(&path).unwrap();
        assert!(store.get_recent_failure(url, 60_000).unwrap().is_none());
        store.upsert(&failed_response(url)).unwrap();
        assert!(store.get_recent_failure(url, 60_000).unwrap().is_some());
    }
}
