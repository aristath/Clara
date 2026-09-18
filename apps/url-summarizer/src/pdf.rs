use crate::{ArticleMetrics, extract::ExtractedArticle};
use anyhow::{Context, Result};
use regex::Regex;
use std::{collections::HashSet, io::Write, path::Path, time::Duration};
use tempfile::NamedTempFile;
use tokio::{process::Command, time::timeout};

pub async fn extract_pdf(
    bytes: &[u8],
    binary: &Path,
    timeout_seconds: u64,
    text_cap_bytes: usize,
) -> Result<(ExtractedArticle, bool)> {
    let mut input = NamedTempFile::new().context("create temporary PDF")?;
    input.write_all(bytes).context("write temporary PDF")?;
    input.flush().context("flush temporary PDF")?;

    let mut command = Command::new(binary);
    command
        .args(["-enc", "UTF-8", "-nopgbrk"])
        .arg(input.path())
        .arg("-")
        .kill_on_drop(true);
    let output = timeout(Duration::from_secs(timeout_seconds), command.output())
        .await
        .with_context(|| format!("pdftotext timed out after {timeout_seconds}s"))?
        .with_context(|| format!("run pdftotext {}", binary.display()))?;
    if !output.status.success() {
        anyhow::bail!(
            "pdftotext failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }

    let truncated = output.stdout.len() > text_cap_bytes;
    let kept = if truncated {
        &output.stdout[..text_cap_bytes]
    } else {
        output.stdout.as_slice()
    };
    let text = String::from_utf8_lossy(kept);
    Ok((extract_pdf_text(&text)?, truncated))
}

fn extract_pdf_text(value: &str) -> Result<ExtractedArticle, anyhow::Error> {
    let whitespace = Regex::new(r"[\t\r ]+").expect("valid whitespace regex");
    let blank_lines = Regex::new(r"\n{3,}").expect("valid blank-line regex");
    let markdown = blank_lines
        .replace_all(
            &value
                .lines()
                .map(|line| whitespace.replace_all(line.trim_end(), " ").to_string())
                .collect::<Vec<_>>()
                .join("\n"),
            "\n\n",
        )
        .trim()
        .to_string();
    let text = Regex::new(r"\s+")
        .expect("valid text regex")
        .replace_all(&markdown, " ")
        .trim()
        .to_string();
    let unique_word_count = Regex::new(r"(?u)[\p{L}\p{N}][\p{L}\p{N}'-]{2,}")
        .expect("valid word regex")
        .find_iter(&text.to_lowercase())
        .map(|word| word.as_str().to_string())
        .collect::<HashSet<_>>()
        .len();
    if text.chars().count() < 800 {
        anyhow::bail!("insufficient PDF text");
    }
    if unique_word_count < 120 {
        anyhow::bail!("insufficient unique PDF words");
    }

    let paragraph_count = markdown
        .split("\n\n")
        .filter(|paragraph| paragraph.chars().count() >= 80)
        .count();
    let text_chars = text.chars().count();
    Ok(ExtractedArticle {
        title: String::new(),
        markdown: markdown.clone(),
        text,
        metrics: ArticleMetrics {
            html_bytes: 0,
            html_chars: 0,
            text_chars,
            markdown_chars: markdown.chars().count(),
            paragraph_count,
            unique_word_count,
            link_text_chars: 0,
            total_text_chars: text_chars,
            link_text_ratio: 0.0,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn accepts_substantial_extracted_pdf_text() {
        let text = (0..140)
            .map(|index| {
                format!(
                    "Term{index} describes strategy, demand, investment, competition, regulation, and long-term operating conditions."
                )
            })
            .collect::<Vec<_>>()
            .join("\n\n");
        let article = extract_pdf_text(&text).unwrap();
        assert!(article.text.chars().count() > 800);
        assert!(article.metrics.unique_word_count >= 120);
    }

    #[test]
    fn rejects_empty_pdf_text() {
        assert!(extract_pdf_text("scanned image only").is_err());
    }

    #[tokio::test]
    #[cfg(unix)]
    async fn invokes_pdftotext_and_extracts_its_output() {
        let dir = tempfile::tempdir().unwrap();
        let binary = dir.path().join("pdftotext");
        let text = (0..140)
            .map(|index| {
                format!(
                    "Term{index} explains markets, strategy, investment, demand, regulation, and competition."
                )
            })
            .collect::<Vec<_>>()
            .join(" ");
        std::fs::write(&binary, format!("#!/bin/sh\nprintf '%s' '{text}'\n")).unwrap();
        let mut permissions = std::fs::metadata(&binary).unwrap().permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&binary, permissions).unwrap();

        let (article, truncated) = extract_pdf(b"%PDF-1.7 fake", &binary, 5, 100_000)
            .await
            .unwrap();
        assert!(!truncated);
        assert!(article.text.contains("Term139"));
    }
}
