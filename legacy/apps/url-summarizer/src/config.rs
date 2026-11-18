use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub host: String,
    pub port: u16,
    pub data_dir: String,
    pub database: String,
    pub max_concurrent_fetches: usize,
    pub fetch_timeout_seconds: u64,
    pub raw_html_cap_bytes: usize,
    #[serde(default = "default_raw_pdf_cap_bytes")]
    pub raw_pdf_cap_bytes: usize,
    #[serde(default = "default_obscura_binary_string")]
    pub obscura_binary: String,
    #[serde(default = "default_obscura_wait_until")]
    pub obscura_wait_until: String,
    #[serde(default = "default_pdftotext_binary_string")]
    pub pdftotext_binary: String,
    #[serde(default = "default_failure_cooldown_seconds")]
    pub failure_cooldown_seconds: u64,
    pub max_input_sentences: usize,
    pub max_summary_sentences: usize,
}

impl Config {
    pub fn load(config_path: Option<PathBuf>) -> Result<Self> {
        let path = config_path.unwrap_or_else(default_config_path);
        if !path.exists() {
            let parent = path
                .parent()
                .context("config path must have a parent directory")?;
            fs::create_dir_all(parent)
                .with_context(|| format!("create config directory {}", parent.display()))?;
            fs::write(&path, default_config_json())
                .with_context(|| format!("write default config {}", path.display()))?;
        }
        let raw =
            fs::read_to_string(&path).with_context(|| format!("read config {}", path.display()))?;
        let mut config: Self = serde_json::from_str(&raw)
            .with_context(|| format!("parse config {}", path.display()))?;
        config.normalize()?;
        Ok(config)
    }

    pub fn data_dir_path(&self) -> PathBuf {
        expand_home(&self.data_dir)
    }

    pub fn database_path(&self) -> PathBuf {
        let database = PathBuf::from(&self.database);
        if database.is_absolute() {
            database
        } else {
            self.data_dir_path().join(database)
        }
    }

    pub fn obscura_binary_path(&self) -> PathBuf {
        expand_home(&self.obscura_binary)
    }

    pub fn pdftotext_binary_path(&self) -> PathBuf {
        expand_home(&self.pdftotext_binary)
    }

    pub fn failure_cooldown_ms(&self) -> i64 {
        self.failure_cooldown_seconds
            .saturating_mul(1000)
            .try_into()
            .unwrap_or(i64::MAX)
    }

    pub fn service_url(&self) -> String {
        let host = match self.host.as_str() {
            "0.0.0.0" | "::" => "127.0.0.1",
            other => other,
        };
        format!("http://{}:{}", host, self.port)
    }

    fn normalize(&mut self) -> Result<()> {
        if self.host.trim().is_empty() {
            anyhow::bail!("host must not be empty");
        }
        if self.data_dir.trim().is_empty() {
            anyhow::bail!("dataDir must not be empty");
        }
        if self.database.trim().is_empty() {
            anyhow::bail!("database must not be empty");
        }
        if self.max_concurrent_fetches == 0 {
            anyhow::bail!("maxConcurrentFetches must be greater than zero");
        }
        if self.fetch_timeout_seconds == 0 {
            anyhow::bail!("fetchTimeoutSeconds must be greater than zero");
        }
        if self.raw_html_cap_bytes == 0 {
            anyhow::bail!("rawHtmlCapBytes must be greater than zero");
        }
        if self.raw_pdf_cap_bytes == 0 {
            anyhow::bail!("rawPdfCapBytes must be greater than zero");
        }
        if self.obscura_binary.trim().is_empty() {
            anyhow::bail!("obscuraBinary must not be empty");
        }
        if self.obscura_wait_until.trim().is_empty() {
            anyhow::bail!("obscuraWaitUntil must not be empty");
        }
        if self.pdftotext_binary.trim().is_empty() {
            anyhow::bail!("pdftotextBinary must not be empty");
        }
        if self.max_input_sentences == 0 {
            anyhow::bail!("maxInputSentences must be greater than zero");
        }
        if self.max_summary_sentences == 0 {
            anyhow::bail!("maxSummarySentences must be greater than zero");
        }
        Ok(())
    }
}

pub fn default_data_dir() -> PathBuf {
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".clara-url-summarizer")
}

pub fn default_config_path() -> PathBuf {
    default_data_dir().join("config.json")
}

fn default_config_json() -> &'static str {
    include_str!("../config.default.json")
}

fn default_obscura_binary_string() -> String {
    "~/.clara-url-summarizer/bin/obscura".into()
}

fn default_obscura_wait_until() -> String {
    "load".into()
}

fn default_pdftotext_binary_string() -> String {
    "pdftotext".into()
}

fn default_raw_pdf_cap_bytes() -> usize {
    100_000_000
}

fn default_failure_cooldown_seconds() -> u64 {
    21_600 // 6 hours — a URL that just failed isn't re-fetched until this elapses
}

fn expand_home(value: &str) -> PathBuf {
    if let Some(rest) = value.strip_prefix("~/") {
        return dirs::home_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join(rest);
    }
    if value == "~" {
        return dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
    }
    Path::new(value).to_path_buf()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expands_home_paths() {
        let path = expand_home("~/.clara-url-summarizer");
        assert!(path.ends_with(".clara-url-summarizer"));
    }

    #[test]
    fn resolves_relative_database_under_data_dir() {
        let config = Config {
            host: "127.0.0.1".into(),
            port: 8890,
            data_dir: "/tmp/example-url-summarizer".into(),
            database: "content.sqlite".into(),
            max_concurrent_fetches: 3,
            fetch_timeout_seconds: 30,
            raw_html_cap_bytes: 2_000_000,
            raw_pdf_cap_bytes: 100_000_000,
            obscura_binary: "~/.clara-url-summarizer/bin/obscura".into(),
            obscura_wait_until: "networkidle0".into(),
            pdftotext_binary: "pdftotext".into(),
            failure_cooldown_seconds: 21_600,
            max_input_sentences: 96,
            max_summary_sentences: 6,
        };
        assert_eq!(
            config.database_path(),
            PathBuf::from("/tmp/example-url-summarizer/content.sqlite")
        );
    }

    #[test]
    fn resolves_obscura_binary_home_path() {
        let config = Config {
            host: "127.0.0.1".into(),
            port: 8890,
            data_dir: "/tmp/example-url-summarizer".into(),
            database: "content.sqlite".into(),
            max_concurrent_fetches: 3,
            fetch_timeout_seconds: 30,
            raw_html_cap_bytes: 2_000_000,
            raw_pdf_cap_bytes: 100_000_000,
            obscura_binary: "~/.clara-url-summarizer/bin/obscura".into(),
            obscura_wait_until: "networkidle0".into(),
            pdftotext_binary: "pdftotext".into(),
            failure_cooldown_seconds: 21_600,
            max_input_sentences: 96,
            max_summary_sentences: 6,
        };
        assert!(config.obscura_binary_path().ends_with("bin/obscura"));
    }
}
