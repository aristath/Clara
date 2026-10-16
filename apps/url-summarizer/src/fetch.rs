use crate::FetchMethod;
use anyhow::{Context, Result};
use reqwest::{Client, Url};
use std::{path::Path, time::Duration};
use tokio::{process::Command, time::timeout};

#[derive(Debug, Clone)]
pub struct FetchedDocument {
    pub method: FetchMethod,
    pub url: String,
    pub final_url: String,
    pub body: DocumentBody,
    pub source_bytes: usize,
    pub truncated: bool,
}

#[derive(Debug, Clone)]
pub enum DocumentBody {
    Html(String),
    Text(String),
    Pdf(Vec<u8>),
}

impl FetchedDocument {
    pub fn source_chars(&self) -> usize {
        match &self.body {
            DocumentBody::Html(text) | DocumentBody::Text(text) => text.chars().count(),
            DocumentBody::Pdf(_) => 0,
        }
    }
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

pub fn looks_like_pdf_url(value: &str) -> bool {
    Url::parse(value).ok().is_some_and(|url| {
        let path = url.path().to_ascii_lowercase();
        path.ends_with(".pdf") || path.ends_with("/download") || path.contains("/bitstreams/")
    })
}

pub async fn fetch_document(
    url: &str,
    timeout_seconds: u64,
    html_cap_bytes: usize,
    pdf_cap_bytes: usize,
) -> Result<FetchedDocument> {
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
            "text/html,application/xhtml+xml,application/pdf,application/xml;q=0.9,*/*;q=0.8",
        )
        .send()
        .await
        .with_context(|| format!("fetch {normalized}"))?;
    let status = response.status();
    let final_url = response.url().to_string();
    if !status.is_success() {
        anyhow::bail!("HTTP {status}");
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let bytes = response.bytes().await.context("read response body")?;
    let source_bytes = bytes.len();
    let is_pdf = content_type.starts_with("application/pdf")
        || bytes.starts_with(b"%PDF-")
        || looks_like_pdf_url(&final_url);
    if is_pdf {
        if source_bytes > pdf_cap_bytes {
            anyhow::bail!("PDF exceeds configured size cap ({source_bytes} > {pdf_cap_bytes})");
        }
        return Ok(FetchedDocument {
            method: FetchMethod::Pdf,
            url: normalized,
            final_url,
            body: DocumentBody::Pdf(bytes.to_vec()),
            source_bytes,
            truncated: false,
        });
    }

    let truncated = source_bytes > html_cap_bytes;
    let kept = if truncated {
        &bytes[..html_cap_bytes]
    } else {
        bytes.as_ref()
    };
    let text = String::from_utf8_lossy(kept).into_owned();
    let media_type = content_type.split(';').next().unwrap_or_default().trim();
    let body = match media_type {
        "text/plain" | "text/markdown" | "text/x-markdown" => DocumentBody::Text(text),
        _ => DocumentBody::Html(text),
    };
    Ok(FetchedDocument {
        method: FetchMethod::Http,
        url: normalized,
        final_url,
        body,
        source_bytes,
        truncated,
    })
}

pub async fn fetch_html_with_obscura(
    url: &str,
    timeout_seconds: u64,
    cap_bytes: usize,
    binary: &Path,
    wait_until: &str,
) -> Result<FetchedDocument> {
    let normalized = normalize_url(url)?;
    let obscura_timeout = timeout_seconds.to_string();
    let mut command = Command::new(binary);
    command
        .args([
            "fetch",
            &normalized,
            "--dump",
            "html",
            "--wait-until",
            wait_until,
            "--timeout",
            &obscura_timeout,
            "--quiet",
        ])
        // Without kill_on_drop, the outer timeout below merely drops the future
        // and leaves obscura running orphaned — a headless browser stuck on a
        // page that never reaches its wait condition will pin a core forever.
        // kill_on_drop guarantees the child dies with the timed-out future.
        .kill_on_drop(true);
    let output = timeout(Duration::from_secs(timeout_seconds), command.output())
        .await
        .with_context(|| format!("obscura timed out after {timeout_seconds}s"))?
        .with_context(|| format!("run obscura {}", binary.display()))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        anyhow::bail!("obscura failed: {}", stderr.trim());
    }

    let source_bytes = output.stdout.len();
    let truncated = source_bytes > cap_bytes;
    let kept = if truncated {
        &output.stdout[..cap_bytes]
    } else {
        output.stdout.as_slice()
    };
    let html = String::from_utf8_lossy(kept).into_owned();
    Ok(FetchedDocument {
        method: FetchMethod::Obscura,
        url: normalized.clone(),
        final_url: normalized,
        body: DocumentBody::Html(html),
        source_bytes,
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

    #[test]
    fn recognizes_pdf_style_urls() {
        assert!(looks_like_pdf_url(
            "https://example.com/report.PDF?download=1"
        ));
        assert!(looks_like_pdf_url("https://example.com/files/download"));
        assert!(!looks_like_pdf_url("https://example.com/report"));
    }

    #[tokio::test]
    #[cfg(unix)]
    async fn fetches_html_with_obscura_command() {
        use std::{
            fs,
            os::unix::fs::PermissionsExt,
            path::PathBuf,
            time::{SystemTime, UNIX_EPOCH},
        };

        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("clara-obscura-test-{unique}"));
        fs::create_dir_all(&dir).unwrap();
        let binary: PathBuf = dir.join("obscura");
        fs::write(
            &binary,
            "#!/bin/sh\nprintf '<html><body><article><h1>Rendered</h1><p>Rendered body.</p></article></body></html>'\n",
        )
        .unwrap();
        let mut permissions = fs::metadata(&binary).unwrap().permissions();
        permissions.set_mode(0o755);
        fs::set_permissions(&binary, permissions).unwrap();

        let fetched = fetch_html_with_obscura(
            "https://example.com/page#fragment",
            5,
            1_000,
            &binary,
            "networkidle0",
        )
        .await
        .unwrap();
        assert_eq!(fetched.method, FetchMethod::Obscura);
        assert_eq!(fetched.url, "https://example.com/page");
        assert!(matches!(fetched.body, DocumentBody::Html(ref html) if html.contains("Rendered")));

        fs::remove_dir_all(&dir).unwrap();
    }
}
