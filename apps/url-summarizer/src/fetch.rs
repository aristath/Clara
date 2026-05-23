use anyhow::{Context, Result};
use reqwest::{Client, Url};
use std::time::Duration;

#[derive(Debug, Clone)]
pub struct FetchedHtml {
    pub url: String,
    pub final_url: String,
    pub html: String,
    pub html_bytes: usize,
    pub truncated: bool,
}

pub fn normalize_url(value: &str) -> Result<String> {
    let mut url = Url::parse(value.trim()).context("url must be absolute")?;
    match url.scheme() {
        "http" | "https" => {}
        _ => anyhow::bail!("url must be http(s)"),
    }
    url.set_fragment(None);
    Ok(url.to_string())
}

pub async fn fetch_html(url: &str, timeout_seconds: u64, cap_bytes: usize) -> Result<FetchedHtml> {
    let normalized = normalize_url(url)?;
    let client = Client::builder()
        .timeout(Duration::from_secs(timeout_seconds))
        .user_agent("Mozilla/5.0 (compatible; clara-url-summarizer/0.1)")
        .build()
        .context("build HTTP client")?;
    let response = client
        .get(&normalized)
        .header(
            reqwest::header::ACCEPT,
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        )
        .send()
        .await
        .with_context(|| format!("fetch {normalized}"))?;
    let status = response.status();
    let final_url = response.url().to_string();
    if !status.is_success() {
        anyhow::bail!("HTTP {status}");
    }
    let bytes = response.bytes().await.context("read response body")?;
    let html_bytes = bytes.len();
    let truncated = html_bytes > cap_bytes;
    let kept = if truncated {
        &bytes[..cap_bytes]
    } else {
        bytes.as_ref()
    };
    let html = String::from_utf8_lossy(kept).into_owned();
    Ok(FetchedHtml {
        url: normalized,
        final_url,
        html,
        html_bytes,
        truncated,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_url_fragments() {
        assert_eq!(
            normalize_url("https://example.com/a#section").unwrap(),
            "https://example.com/a"
        );
    }

    #[test]
    fn rejects_non_http_urls() {
        assert!(normalize_url("file:///tmp/a").is_err());
    }
}
