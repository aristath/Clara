use anyhow::{Context, Result, anyhow, bail};
use axum::{
    Json, Router,
    extract::State,
    http::{StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{net::SocketAddr, path::PathBuf, process::Stdio, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
    sync::Mutex,
};

const DEFAULT_CONFIG_PATH: &str = "apps/browser-search/config.json";
const MAX_RESULTS: usize = 20;

const BRAVE_SEARCH_URL: &str = "https://search.brave.com/search?q=";
const DUCKDUCKGO_SEARCH_URL: &str = "https://duckduckgo.com/?q=";

const EXTRACTOR: &str = r#"() => {
    const clean = (value) => String(value || "").replace(/\s+/g, " ").trim()
    const lines = (value) => String(value || "").split(/\n+/).map(clean).filter(Boolean)
    const skip = new Set(["ask", "all", "images", "news", "videos", "goggles", "maps", "shopping", "settings", "learn more", "view all"])
    const engineHosts = new Set(["search.brave.com", "duckduckgo.com", "www.duckduckgo.com"])

    function normalized(href) {
        try {
            const url = new URL(href, location.href)
            if (url.hostname.endsWith("duckduckgo.com") && url.pathname === "/l/") {
                const target = url.searchParams.get("uddg")
                if (target) return target
            }
            return url.href
        } catch {
            return ""
        }
    }

    function usable(urlText) {
        try {
            const url = new URL(urlText)
            if (!["http:", "https:"].includes(url.protocol)) return false
            if (engineHosts.has(url.hostname) && !url.searchParams.has("uddg")) return false
            return true
        } catch {
            return false
        }
    }

    function title(anchor, container) {
        const heading = container.querySelector("h1,h2,h3,[role='heading'],.result-title,.result__title")
        const headingText = clean(heading?.innerText || heading?.textContent)
        if (headingText) return headingText
        const useful = lines(anchor.innerText || anchor.textContent).filter((line) => !skip.has(line.toLowerCase()))
        if (useful.length >= 3 && /[.›/]/.test(useful[1])) return useful[useful.length - 1]
        return useful[0] || clean(anchor.getAttribute("aria-label")) || clean(anchor.textContent)
    }

    function description(container, titleText) {
        const direct = container.querySelector("[data-testid='result-snippet'],.result__snippet,.snippet-description,.description,.body,.result__body")
        const directText = clean(direct?.innerText || direct?.textContent)
        if (directText && directText !== titleText) return directText
        const titleLower = titleText.toLowerCase()
        const useful = lines(container.innerText || container.textContent).filter((line) => {
            const lower = line.toLowerCase()
            if (lower === titleLower || skip.has(lower)) return false
            if (/^https?:\/\//.test(lower)) return false
            if (/^[\w.-]+\.[a-z]{2,}(\s|$)/i.test(line)) return false
            if (line.includes("›")) return false
            return line.length > 20
        })
        return useful.find((line) => line.length > 45) || useful.join(" ").slice(0, 280)
    }

    function fromContainer(container) {
        const anchor = Array.from(container.querySelectorAll("a[href]")).find((item) => usable(normalized(item.href)))
        if (!anchor) return null
        const url = normalized(anchor.href)
        const titleText = title(anchor, container)
        if (!titleText || skip.has(titleText.toLowerCase())) return null
        return { title: titleText, description: description(container, titleText), url }
    }

    const containers = Array.from(document.querySelectorAll("[data-type='web'],article,[data-testid='result'],.result,.web-result,.snippet"))
    const results = []
    const seen = new Set()
    for (const container of containers) {
        const result = fromContainer(container)
        if (!result || seen.has(result.url)) continue
        seen.add(result.url)
        results.push(result)
    }
    if (results.length === 0) {
        for (const anchor of Array.from(document.querySelectorAll("a[href]"))) {
            const url = normalized(anchor.href)
            if (!usable(url) || seen.has(url)) continue
            const container = anchor.closest("article,.result,.snippet,li,div") || anchor.parentElement || document.body
            const titleText = title(anchor, container)
            if (!titleText || skip.has(titleText.toLowerCase())) continue
            seen.add(url)
            results.push({ title: titleText, description: description(container, titleText), url })
        }
    }
    return results.slice(0, 10)
}"#;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Config {
    host: String,
    port: u16,
    mcp_command: String,
    timeout_ms: u64,
}

#[derive(Clone)]
struct AppState {
    config: Arc<Config>,
    browser: Arc<Mutex<BrowserSession>>,
}

#[derive(Deserialize)]
struct SearchRequest {
    query: String,
    limit: Option<usize>,
}

#[derive(Serialize)]
struct HealthResponse {
    ok: bool,
    service: &'static str,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
struct SearchResult {
    title: String,
    description: String,
    url: String,
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_max_level(tracing::Level::INFO)
        .with_writer(std::io::stderr)
        .init();

    let config = Config::load(config_path())?;
    let addr: SocketAddr = format!("{}:{}", config.host, config.port)
        .parse()
        .context("parse listen address")?;
    let state = AppState {
        config: Arc::new(config),
        browser: Arc::new(Mutex::new(BrowserSession::default())),
    };
    let app = Router::new()
        .route("/health", get(health))
        .route("/search", post(search))
        .with_state(state);

    tracing::info!("clara-browser-search listening on http://{}", addr);
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await?;
    Ok(())
}

impl Config {
    fn load(path: PathBuf) -> Result<Self> {
        let text = std::fs::read_to_string(&path)
            .with_context(|| format!("read config {}", path.display()))?;
        serde_json::from_str(&text).with_context(|| format!("parse config {}", path.display()))
    }

    fn timeout(&self) -> Duration {
        Duration::from_millis(self.timeout_ms)
    }
}

fn config_path() -> PathBuf {
    std::env::args()
        .nth(1)
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(DEFAULT_CONFIG_PATH))
}

async fn health() -> Json<HealthResponse> {
    Json(HealthResponse {
        ok: true,
        service: "clara-browser-search",
    })
}

async fn search(State(state): State<AppState>, Json(request): Json<SearchRequest>) -> Response {
    match search_inner(&state, request).await {
        Ok(body) => ([(header::CONTENT_TYPE, "text/plain; charset=utf-8")], body).into_response(),
        Err(err) => {
            tracing::warn!("search failed: {err:#}");
            (StatusCode::BAD_GATEWAY, err.to_string()).into_response()
        }
    }
}

async fn search_inner(state: &AppState, request: SearchRequest) -> Result<String> {
    let query = request.query.trim();
    if query.is_empty() {
        bail!("query is required");
    }
    let limit = request.limit.unwrap_or(10).clamp(1, MAX_RESULTS);
    state
        .browser
        .lock()
        .await
        .search(&state.config, query, limit)
        .await
}

async fn search_engine(
    client: &mut McpClient,
    config: &Config,
    query: &str,
    source: &str,
    prefix: &str,
) -> Result<Vec<SearchResult>> {
    let page = client
        .call_tool(
            "new_page",
            json!({ "url": format!("{prefix}{}", encode_query(query)) }),
            config.timeout(),
        )
        .await?;
    let page_idx = parse_page_idx(&page);
    let result = async {
        let raw = client
            .call_tool(
                "evaluate_script",
                json!({ "function": EXTRACTOR }),
                config.timeout(),
            )
            .await?;
        parse_results(&raw).with_context(|| format!("parse {source} results"))
    }
    .await;
    if let Some(page_idx) = page_idx {
        let _ = client
            .call_tool(
                "close_page",
                json!({ "pageIdx": page_idx }),
                config.timeout(),
            )
            .await;
    }
    result
}

fn encode_query(query: &str) -> String {
    let mut out = String::new();
    for byte in query.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

fn parse_results(raw: &str) -> Result<Vec<SearchResult>> {
    let json_text = extract_json_payload(raw);
    let results: Vec<SearchResult> = serde_json::from_str(json_text)?;
    Ok(results
        .into_iter()
        .filter(|result| !result.title.is_empty() && result.url.starts_with("http"))
        .collect())
}

fn extract_json_payload(raw: &str) -> &str {
    if let Some(start) = raw.find("```") {
        let after_start = &raw[start + 3..];
        let after_lang = after_start.strip_prefix("json").unwrap_or(after_start);
        if let Some(end) = after_lang.find("```") {
            return after_lang[..end].trim();
        }
    }
    raw.trim()
}

fn format_results(results: &[SearchResult]) -> String {
    results
        .iter()
        .enumerate()
        .map(|(index, result)| {
            format!(
                "Title: {}\nDescription: {}\nURL: {}\nRelevance Score: {:.3}",
                result.title,
                if result.description.is_empty() {
                    "Browser search result."
                } else {
                    &result.description
                },
                result.url,
                1.0 - (index as f64 * 0.03)
            )
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}

#[derive(Default)]
struct BrowserSession {
    client: Option<McpClient>,
}

impl BrowserSession {
    async fn search(&mut self, config: &Config, query: &str, limit: usize) -> Result<String> {
        let brave = {
            let client = self.client(config).await?;
            search_engine(client, config, query, "Brave", BRAVE_SEARCH_URL).await
        };

        let mut results = match brave {
            Ok(results) if !results.is_empty() => results,
            Ok(_) => {
                let client = self.client(config).await?;
                search_engine(client, config, query, "DuckDuckGo", DUCKDUCKGO_SEARCH_URL).await?
            }
            Err(err) => {
                tracing::warn!("Brave search failed: {err:#}");
                let client = self.client(config).await?;
                match search_engine(client, config, query, "DuckDuckGo", DUCKDUCKGO_SEARCH_URL)
                    .await
                {
                    Ok(results) => results,
                    Err(duck_err) => {
                        self.reset().await;
                        return Err(duck_err.context(format!("Brave also failed: {err:#}")));
                    }
                }
            }
        };

        if results.is_empty() {
            bail!("no browser search results");
        }
        results.truncate(limit);
        Ok(format_results(&results))
    }

    async fn client(&mut self, config: &Config) -> Result<&mut McpClient> {
        if self.client.is_none() {
            let mut client = McpClient::start(&config.mcp_command).await?;
            client.initialize(config.timeout()).await?;
            self.client = Some(client);
        }
        self.client
            .as_mut()
            .ok_or_else(|| anyhow!("browser session missing"))
    }

    async fn reset(&mut self) {
        if let Some(mut client) = self.client.take() {
            let _ = client.shutdown().await;
        }
    }
}

fn parse_page_idx(text: &str) -> Option<u64> {
    let start = text.find('[')?;
    let end = text[start + 1..].find(']')? + start + 1;
    text[start + 1..end].parse().ok()
}

struct McpClient {
    child: Child,
    child_pid: Option<u32>,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: u64,
}

impl McpClient {
    async fn start(command: &str) -> Result<Self> {
        let mut process = Command::new(command);
        process
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        #[cfg(unix)]
        process.process_group(0);
        let mut child = process
            .spawn()
            .with_context(|| format!("start {command}"))?;
        let child_pid = child.id();
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| anyhow!("missing MCP stdin"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| anyhow!("missing MCP stdout"))?;
        Ok(Self {
            child,
            child_pid,
            stdin,
            stdout: BufReader::new(stdout),
            next_id: 1,
        })
    }

    async fn initialize(&mut self, timeout: Duration) -> Result<()> {
        self.request(
            "initialize",
            json!({
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": { "name": "clara-browser-search", "version": "0.1.0" }
            }),
            timeout,
        )
        .await?;
        self.notify("notifications/initialized", json!({})).await
    }

    async fn call_tool(
        &mut self,
        name: &str,
        arguments: Value,
        timeout: Duration,
    ) -> Result<String> {
        let result = self
            .request(
                "tools/call",
                json!({ "name": name, "arguments": arguments }),
                timeout,
            )
            .await?;
        if result
            .get("isError")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            bail!(tool_text(&result).unwrap_or_else(|| format!("{name} returned an error")));
        }
        Ok(tool_text(&result).unwrap_or_default())
    }

    async fn request(&mut self, method: &str, params: Value, timeout: Duration) -> Result<Value> {
        let id = self.next_id;
        self.next_id += 1;
        self.write(json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        }))
        .await?;
        tokio::time::timeout(timeout, self.read_response(id))
            .await
            .with_context(|| format!("{method} timed out"))?
    }

    async fn notify(&mut self, method: &str, params: Value) -> Result<()> {
        self.write(json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        }))
        .await
    }

    async fn write(&mut self, message: Value) -> Result<()> {
        self.stdin.write_all(message.to_string().as_bytes()).await?;
        self.stdin.write_all(b"\n").await?;
        self.stdin.flush().await?;
        Ok(())
    }

    async fn read_response(&mut self, id: u64) -> Result<Value> {
        loop {
            let mut line = String::new();
            let bytes = self.stdout.read_line(&mut line).await?;
            if bytes == 0 {
                bail!("MCP server closed stdout");
            }
            let Ok(message) = serde_json::from_str::<Value>(line.trim()) else {
                continue;
            };
            if message.get("id").and_then(Value::as_u64) != Some(id) {
                continue;
            }
            if let Some(error) = message.get("error") {
                bail!("{error}");
            }
            return message
                .get("result")
                .cloned()
                .ok_or_else(|| anyhow!("MCP response missing result"));
        }
    }

    async fn shutdown(&mut self) -> Result<()> {
        terminate_process_group(self.child_pid);
        let _ = tokio::time::timeout(Duration::from_secs(2), self.child.wait()).await;
        terminate_process_group_force(self.child_pid);
        let _ = self.child.wait().await;
        Ok(())
    }
}

#[cfg(unix)]
fn terminate_process_group(pid: Option<u32>) {
    if let Some(pid) = pid.and_then(|value| i32::try_from(value).ok()) {
        unsafe {
            libc::kill(-pid, libc::SIGTERM);
        }
    }
}

#[cfg(unix)]
fn terminate_process_group_force(pid: Option<u32>) {
    if let Some(pid) = pid.and_then(|value| i32::try_from(value).ok()) {
        unsafe {
            libc::kill(-pid, libc::SIGKILL);
        }
    }
}

#[cfg(not(unix))]
fn terminate_process_group(_pid: Option<u32>) {}

#[cfg(not(unix))]
fn terminate_process_group_force(_pid: Option<u32>) {}

fn tool_text(result: &Value) -> Option<String> {
    let parts = result
        .get("content")?
        .as_array()?
        .iter()
        .filter_map(|item| {
            if item.get("type").and_then(Value::as_str) == Some("text") {
                item.get("text").and_then(Value::as_str)
            } else {
                None
            }
        })
        .collect::<Vec<_>>();
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("\n"))
    }
}

async fn shutdown_signal() {
    let _ = tokio::signal::ctrl_c().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_page_index() {
        assert_eq!(
            parse_page_idx("new page [12] -> https://example.com"),
            Some(12)
        );
        assert_eq!(parse_page_idx("no page"), None);
    }

    #[test]
    fn extracts_fenced_json() {
        assert_eq!(
            extract_json_payload("Script returned:\n```json\n[{\"title\":\"x\"}]\n```"),
            "[{\"title\":\"x\"}]"
        );
    }

    #[test]
    fn formats_searxng_style_results() {
        let text = format_results(&[SearchResult {
            title: "Example".into(),
            description: "Description".into(),
            url: "https://example.com".into(),
        }]);
        assert!(text.contains("Title: Example"));
        assert!(text.contains("Description: Description"));
        assert!(text.contains("URL: https://example.com"));
        assert!(text.contains("Relevance Score: 1.000"));
    }
}
