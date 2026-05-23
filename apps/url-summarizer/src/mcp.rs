use crate::{BatchReadRequest, ReadArticleRequest, config::Config};
use anyhow::{Context, Result};
use serde_json::{Value, json};
use std::io::{self, BufRead, Write};

pub async fn run(config: Config) -> Result<()> {
    let base_url = config.service_url();
    let client = reqwest::Client::new();
    let stdin = io::stdin();
    let mut stdout = io::stdout();

    for line in stdin.lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let message: Value = serde_json::from_str(&line).context("parse MCP message")?;
        if message.get("id").is_none() {
            continue;
        }
        let id = message.get("id").cloned().unwrap_or(Value::Null);
        let method = message
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let response = match method {
            "initialize" => json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": "2025-06-18",
                    "capabilities": { "tools": {} },
                    "serverInfo": {
                        "name": "clara-url-summarizer",
                        "version": env!("CARGO_PKG_VERSION")
                    }
                }
            }),
            "tools/list" => json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "tools": tools() }
            }),
            "tools/call" => {
                let result = call_tool(
                    &client,
                    &base_url,
                    message.get("params").cloned().unwrap_or_default(),
                )
                .await;
                match result {
                    Ok(text) => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{ "type": "text", "text": text }]
                        }
                    }),
                    Err(error) => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": {
                            "code": -32000,
                            "message": error.to_string()
                        }
                    }),
                }
            }
            _ => json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": {
                    "code": -32601,
                    "message": format!("unknown method {method}")
                }
            }),
        };
        writeln!(stdout, "{}", serde_json::to_string(&response)?)?;
        stdout.flush()?;
    }
    Ok(())
}

async fn call_tool(client: &reqwest::Client, base_url: &str, params: Value) -> Result<String> {
    let name = params
        .get("name")
        .and_then(Value::as_str)
        .context("tool name is required")?;
    let arguments = params
        .get("arguments")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let value = match name {
        "article_read" => {
            let request: ReadArticleRequest = serde_json::from_value(arguments)?;
            post_json(client, &format!("{base_url}/v1/articles/read"), &request).await?
        }
        "article_batch_read" => {
            let request: BatchReadRequest = serde_json::from_value(arguments)?;
            post_json(
                client,
                &format!("{base_url}/v1/articles/batch-read"),
                &request,
            )
            .await?
        }
        "article_cache_stats" => {
            client
                .get(format!("{base_url}/v1/cache/stats"))
                .send()
                .await?
                .error_for_status()?
                .json::<Value>()
                .await?
        }
        _ => anyhow::bail!("unknown tool {name}"),
    };
    Ok(serde_json::to_string_pretty(&value)?)
}

async fn post_json<T: serde::Serialize>(
    client: &reqwest::Client,
    url: &str,
    payload: &T,
) -> Result<Value> {
    Ok(client
        .post(url)
        .json(payload)
        .send()
        .await?
        .error_for_status()?
        .json::<Value>()
        .await?)
}

fn tools() -> Value {
    json!([
        {
            "name": "article_read",
            "description": "Fetch, extract, summarize, and cache one article URL.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "url": { "type": "string" },
                    "title": { "type": "string" },
                    "refresh": { "type": "boolean" },
                    "includeContent": { "type": "boolean" }
                },
                "required": ["url"]
            }
        },
        {
            "name": "article_batch_read",
            "description": "Fetch, extract, summarize, and cache multiple article URLs.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sources": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "url": { "type": "string" },
                                "title": { "type": "string" }
                            },
                            "required": ["url"]
                        }
                    },
                    "refresh": { "type": "boolean" },
                    "includeContent": { "type": "boolean" }
                },
                "required": ["sources"]
            }
        },
        {
            "name": "article_cache_stats",
            "description": "Return URL summarizer cache statistics.",
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        }
    ])
}
