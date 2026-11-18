pub mod config;
pub mod db;
pub mod extract;
pub mod fetch;
pub mod mcp;
pub mod pdf;
pub mod service;
pub mod summarize;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArticleSource {
    pub url: String,
    #[serde(default)]
    pub title: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadArticleRequest {
    pub url: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub refresh: bool,
    #[serde(default)]
    pub include_content: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchReadRequest {
    pub sources: Vec<ArticleSource>,
    #[serde(default)]
    pub refresh: bool,
    #[serde(default)]
    pub include_content: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArticleResponse {
    pub ok: bool,
    pub url: String,
    pub final_url: String,
    pub title: String,
    pub summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    pub content_chars: usize,
    pub summary_chars: usize,
    pub cache_status: CacheStatus,
    pub status: ArticleStatus,
    pub method: FetchMethod,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub metrics: ArticleMetrics,
    pub attempts: Vec<ArticleAttempt>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArticleAttempt {
    pub method: FetchMethod,
    pub ok: bool,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub final_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub html_bytes: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metrics: Option<ArticleMetrics>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CacheStatus {
    Hit,
    Miss,
    Refreshed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ArticleStatus {
    Ok,
    FetchFailed,
    ExtractionFailed,
    SummaryFailed,
}

impl ArticleStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::FetchFailed => "fetch_failed",
            Self::ExtractionFailed => "extraction_failed",
            Self::SummaryFailed => "summary_failed",
        }
    }

    pub fn from_db_value(value: &str) -> Self {
        match value {
            "ok" => Self::Ok,
            "fetch_failed" => Self::FetchFailed,
            "summary_failed" => Self::SummaryFailed,
            _ => Self::ExtractionFailed,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FetchMethod {
    Http,
    Pdf,
    Obscura,
    Cache,
}

impl FetchMethod {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Http => "http",
            Self::Pdf => "pdf",
            Self::Obscura => "obscura",
            Self::Cache => "cache",
        }
    }

    pub fn from_db_value(value: &str) -> Self {
        match value {
            "pdf" => Self::Pdf,
            "obscura" => Self::Obscura,
            "cache" => Self::Cache,
            _ => Self::Http,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArticleMetrics {
    pub html_bytes: usize,
    pub html_chars: usize,
    pub text_chars: usize,
    pub markdown_chars: usize,
    pub paragraph_count: usize,
    pub unique_word_count: usize,
    pub link_text_chars: usize,
    pub total_text_chars: usize,
    pub link_text_ratio: f64,
}
