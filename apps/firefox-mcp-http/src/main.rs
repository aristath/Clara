use anyhow::{Context, Result, anyhow, bail};
use axum::{
    Json, Router,
    extract::{Query, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    net::SocketAddr,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
    sync::Mutex,
};

const DEFAULT_CONFIG_PATH: &str = "apps/firefox-mcp-http/config.json";
const CLEANUP_INTERVAL: Duration = Duration::from_secs(60);

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Config {
    host: String,
    port: u16,
    mcp_command: String,
    timeout_ms: u64,
    #[serde(default)]
    public_base_url: Option<String>,
    #[serde(default = "default_file_roots")]
    file_roots: Vec<PathBuf>,
    #[serde(default = "default_max_pages")]
    max_pages: usize,
    #[serde(default = "default_idle_ttl_seconds")]
    idle_ttl_seconds: u64,
    #[serde(default = "default_max_session_seconds")]
    max_session_seconds: u64,
    #[serde(default = "default_max_firefox_memory_mb", alias = "maxFirefoxRssMb")]
    max_firefox_memory_mb: u64,
}

#[derive(Clone)]
struct AppState {
    config: Arc<Config>,
    session: Arc<Mutex<ManagedSession>>,
}

#[derive(Deserialize)]
struct CallRequest {
    name: String,
    #[serde(default)]
    arguments: Value,
}

#[derive(Deserialize)]
struct FileQuery {
    path: String,
}

#[derive(Serialize)]
struct HealthResponse {
    ok: bool,
    service: &'static str,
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
        session: Arc::new(Mutex::new(ManagedSession::default())),
    };

    tokio::spawn(cleanup_loop(state.clone()));

    let app = Router::new()
        .route("/health", get(health))
        .route("/tools", get(tools))
        .route("/call", post(call))
        .route("/reset", post(reset))
        .route("/file", get(file))
        .route("/", get(file))
        .with_state(state);

    tracing::info!("clara-firefox-mcp-http listening on http://{}", addr);
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await?;
    Ok(())
}

impl Config {
    fn load(path: PathBuf) -> Result<Self> {
        let text =
            std::fs::read_to_string(&path).with_context(|| format!("read {}", path.display()))?;
        let mut config: Self =
            serde_json::from_str(&text).with_context(|| format!("parse {}", path.display()))?;
        if config.file_roots.is_empty() {
            config.file_roots = default_file_roots();
        }
        Ok(config)
    }

    fn timeout(&self) -> Duration {
        Duration::from_millis(self.timeout_ms)
    }

    fn idle_ttl(&self) -> Duration {
        Duration::from_secs(self.idle_ttl_seconds)
    }

    fn max_session_age(&self) -> Duration {
        Duration::from_secs(self.max_session_seconds)
    }
}

fn default_file_roots() -> Vec<PathBuf> {
    vec![PathBuf::from("/tmp")]
}

fn default_max_pages() -> usize {
    3
}

fn default_idle_ttl_seconds() -> u64 {
    600
}

fn default_max_session_seconds() -> u64 {
    3600
}

fn default_max_firefox_memory_mb() -> u64 {
    1200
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
        service: "clara-firefox-mcp-http",
    })
}

async fn tools(State(state): State<AppState>) -> Response {
    match state.session.lock().await.tools(&state.config).await {
        Ok(result) => Json(result).into_response(),
        Err(err) => {
            tracing::warn!("tools failed: {err:#}");
            (StatusCode::BAD_GATEWAY, err.to_string()).into_response()
        }
    }
}

async fn call(State(state): State<AppState>, Json(request): Json<CallRequest>) -> Response {
    match state
        .session
        .lock()
        .await
        .call(&state.config, request)
        .await
    {
        Ok(result) => Json(result).into_response(),
        Err(err) => {
            tracing::warn!("call failed: {err:#}");
            (StatusCode::BAD_GATEWAY, err.to_string()).into_response()
        }
    }
}

async fn reset(State(state): State<AppState>) -> Json<Value> {
    state.session.lock().await.reset().await;
    Json(json!({ "ok": true }))
}

async fn file(State(state): State<AppState>, Query(query): Query<FileQuery>) -> Response {
    let path = match allowed_file_path(&query.path, &state.config) {
        Ok(path) => path,
        Err(err) => return (StatusCode::NOT_FOUND, err.to_string()).into_response(),
    };
    match tokio::fs::read(&path).await {
        Ok(bytes) => (
            [
                (header::CONTENT_TYPE, content_type_for(&path)),
                (header::CACHE_CONTROL, "no-store"),
            ],
            bytes,
        )
            .into_response(),
        Err(err) => (
            StatusCode::NOT_FOUND,
            format!("read {}: {err}", path.display()),
        )
            .into_response(),
    }
}

async fn cleanup_loop(state: AppState) {
    let mut interval = tokio::time::interval(CLEANUP_INTERVAL);
    loop {
        interval.tick().await;
        let mut session = state.session.lock().await;
        if let Err(err) = session.enforce_pre_call_limits(&state.config).await {
            tracing::debug!("cleanup check failed: {err:#}");
        }
    }
}

#[derive(Default)]
struct ManagedSession {
    client: Option<McpClient>,
    tools: Option<Value>,
    started_at: Option<Instant>,
    last_used_at: Option<Instant>,
}

impl ManagedSession {
    async fn tools(&mut self, config: &Config) -> Result<Value> {
        self.enforce_pre_call_limits(config).await?;
        if let Some(tools) = self.tools.clone() {
            self.touch();
            return Ok(tools);
        }

        let result = {
            let timeout = config.timeout();
            let client = self.client(config).await?;
            client.list_tools(timeout).await
        };
        match result {
            Ok(value) => {
                self.tools = Some(value.clone());
                self.touch();
                Ok(value)
            }
            Err(err) => {
                self.reset().await;
                Err(err)
            }
        }
    }

    async fn call(&mut self, config: &Config, request: CallRequest) -> Result<Value> {
        let name = request.name.trim().to_owned();
        if name.is_empty() {
            bail!("tool name is required");
        }

        self.enforce_pre_call_limits(config).await?;
        let result = {
            let timeout = config.timeout();
            let client = self.client(config).await?;
            client.call_tool(&name, request.arguments, timeout).await
        };
        match result {
            Ok(mut value) => {
                self.touch();
                rewrite_file_urls(&mut value, config);
                self.enforce_post_call_limits(config).await;
                Ok(value)
            }
            Err(err) => {
                self.reset().await;
                Err(err)
            }
        }
    }

    async fn client(&mut self, config: &Config) -> Result<&mut McpClient> {
        let mut needs_start = self.client.is_none();
        if let Some(client) = self.client.as_mut() {
            if client.has_exited()? {
                needs_start = true;
            }
        }

        if needs_start {
            self.reset().await;
            let mut client = McpClient::start(&config.mcp_command).await?;
            if let Err(err) = client.initialize(config.timeout()).await {
                let _ = client.shutdown().await;
                return Err(err);
            }
            let now = Instant::now();
            self.client = Some(client);
            self.started_at = Some(now);
            self.last_used_at = Some(now);
        }

        self.client
            .as_mut()
            .ok_or_else(|| anyhow!("Firefox MCP session missing"))
    }

    async fn enforce_pre_call_limits(&mut self, config: &Config) -> Result<()> {
        if self.client.is_none() {
            return Ok(());
        }

        let now = Instant::now();
        if config.idle_ttl_seconds > 0
            && self
                .last_used_at
                .is_some_and(|last| now.duration_since(last) > config.idle_ttl())
        {
            tracing::info!("resetting idle Firefox MCP session");
            self.reset().await;
            return Ok(());
        }

        if config.max_session_seconds > 0
            && self
                .started_at
                .is_some_and(|started| now.duration_since(started) > config.max_session_age())
        {
            tracing::info!("resetting aged Firefox MCP session");
            self.reset().await;
            return Ok(());
        }

        if let Err(err) = self.reset_if_memory_exceeded(config).await {
            tracing::debug!("memory check failed: {err:#}");
        }
        Ok(())
    }

    async fn enforce_post_call_limits(&mut self, config: &Config) {
        if let Err(err) = self.reset_if_too_many_pages(config).await {
            tracing::warn!("page-count check failed: {err:#}");
            self.reset().await;
            return;
        }
        if let Err(err) = self.reset_if_memory_exceeded(config).await {
            tracing::debug!("memory check failed: {err:#}");
        }
    }

    async fn reset_if_too_many_pages(&mut self, config: &Config) -> Result<bool> {
        if config.max_pages == 0 || self.client.is_none() {
            return Ok(false);
        }
        let result = {
            let timeout = config.timeout();
            let Some(client) = self.client.as_mut() else {
                return Ok(false);
            };
            client.call_tool("list_pages", json!({}), timeout).await
        }?;
        let count = tool_text(&result)
            .map(|text| parse_page_count(&text))
            .unwrap_or_default();
        if count > config.max_pages {
            tracing::warn!(
                "resetting Firefox MCP session after page count exceeded: {count} > {}",
                config.max_pages
            );
            self.reset().await;
            return Ok(true);
        }
        Ok(false)
    }

    async fn reset_if_memory_exceeded(&mut self, config: &Config) -> Result<bool> {
        if config.max_firefox_memory_mb == 0 {
            return Ok(false);
        }
        let Some(pid) = self.client.as_ref().and_then(McpClient::child_pid) else {
            return Ok(false);
        };
        let memory_mb = session_memory_mb(pid).await?;
        if memory_mb > config.max_firefox_memory_mb {
            tracing::warn!(
                "resetting Firefox MCP session after memory exceeded: {memory_mb}MB > {}MB",
                config.max_firefox_memory_mb
            );
            self.reset().await;
            return Ok(true);
        }
        Ok(false)
    }

    async fn reset(&mut self) {
        self.tools = None;
        self.started_at = None;
        self.last_used_at = None;
        if let Some(mut client) = self.client.take() {
            let _ = client.shutdown().await;
        }
    }

    fn touch(&mut self) {
        self.last_used_at = Some(Instant::now());
    }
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
            .stderr(Stdio::inherit())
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
                "clientInfo": { "name": "clara-firefox-mcp-http", "version": "0.1.0" }
            }),
            timeout,
        )
        .await?;
        self.notify("notifications/initialized", json!({})).await
    }

    async fn list_tools(&mut self, timeout: Duration) -> Result<Value> {
        self.request("tools/list", json!({}), timeout).await
    }

    async fn call_tool(
        &mut self,
        name: &str,
        arguments: Value,
        timeout: Duration,
    ) -> Result<Value> {
        self.request(
            "tools/call",
            json!({ "name": name, "arguments": arguments }),
            timeout,
        )
        .await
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

    fn has_exited(&mut self) -> Result<bool> {
        Ok(self.child.try_wait()?.is_some())
    }

    fn child_pid(&self) -> Option<u32> {
        self.child_pid
    }

    async fn shutdown(&mut self) -> Result<()> {
        terminate_process_group(self.child_pid);
        let _ = tokio::time::timeout(Duration::from_secs(2), self.child.wait()).await;
        terminate_process_group_force(self.child_pid);
        let _ = self.child.wait().await;
        Ok(())
    }
}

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

fn rewrite_file_urls(result: &mut Value, config: &Config) {
    let Some(content) = result.get_mut("content").and_then(Value::as_array_mut) else {
        return;
    };
    for item in content {
        if item.get("type").and_then(Value::as_str) != Some("text") {
            continue;
        }
        if let Some(text) = item.get("text").and_then(Value::as_str).map(str::to_owned) {
            let rewritten = rewrite_paths_in_text(&text, config);
            item["text"] = Value::String(rewritten);
        }
    }
}

fn rewrite_paths_in_text(text: &str, config: &Config) -> String {
    if config.public_base_url.as_deref().unwrap_or("").is_empty() {
        return text.to_owned();
    }

    let mut out = String::with_capacity(text.len());
    let mut cursor = 0;
    while let Some(start) = next_allowed_path_start(text, cursor, config) {
        let end = path_end(text, start);
        if end <= start {
            break;
        }
        out.push_str(&text[cursor..start]);
        let path = &text[start..end];
        if let Some(url) = file_url(path, config) {
            out.push_str(&url);
        } else {
            out.push_str(path);
        }
        cursor = end;
    }
    out.push_str(&text[cursor..]);
    out
}

fn next_allowed_path_start(text: &str, from: usize, config: &Config) -> Option<usize> {
    config
        .file_roots
        .iter()
        .filter_map(|root| root.to_str())
        .filter(|root| !root.is_empty())
        .filter_map(|root| text[from..].find(root).map(|offset| from + offset))
        .min()
}

fn path_end(text: &str, start: usize) -> usize {
    let mut end = text.len();
    for (offset, ch) in text[start..].char_indices() {
        if ch.is_whitespace() || matches!(ch, '"' | '\'' | '<' | '>' | '`') {
            end = start + offset;
            break;
        }
    }
    while end > start {
        let Some(ch) = text[..end].chars().next_back() else {
            break;
        };
        if matches!(ch, '.' | ',' | ';' | ':' | ')' | ']') {
            end -= ch.len_utf8();
        } else {
            break;
        }
    }
    end
}

fn file_url(path: &str, config: &Config) -> Option<String> {
    if !path_matches_allowed_root(path, config) {
        return None;
    }
    let base = config.public_base_url.as_deref()?.trim_end_matches('/');
    Some(format!("{base}/file?path={}", percent_encode(path)))
}

fn path_matches_allowed_root(path: &str, config: &Config) -> bool {
    config.file_roots.iter().any(|root| {
        let root = root.to_string_lossy();
        let root = root.trim_end_matches('/');
        path == root
            || path
                .strip_prefix(root)
                .is_some_and(|rest| rest.starts_with('/'))
    })
}

fn percent_encode(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

fn allowed_file_path(path: &str, config: &Config) -> Result<PathBuf> {
    let requested = PathBuf::from(path);
    if !requested.is_absolute() {
        bail!("file path must be absolute");
    }
    let canonical = std::fs::canonicalize(&requested)
        .with_context(|| format!("file not found: {}", requested.display()))?;
    let allowed = config
        .file_roots
        .iter()
        .filter_map(|root| std::fs::canonicalize(root).ok())
        .any(|root| canonical.starts_with(root));
    if !allowed {
        bail!("file outside allowed roots");
    }
    Ok(canonical)
}

fn content_type_for(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn parse_page_count(text: &str) -> usize {
    text.lines().filter_map(parse_page_idx).count()
}

fn parse_page_idx(line: &str) -> Option<u64> {
    let rest = line.trim_start().strip_prefix('[')?;
    let end = rest.find(']')?;
    rest[..end].parse().ok()
}

async fn session_memory_mb(pid: u32) -> Result<u64> {
    match cgroup_memory_mb(pid).await {
        Ok(Some(value)) => Ok(value),
        Ok(None) => process_group_rss_mb(pid).await,
        Err(err) => {
            tracing::debug!("cgroup memory check failed: {err:#}");
            process_group_rss_mb(pid).await
        }
    }
}

async fn cgroup_memory_mb(pid: u32) -> Result<Option<u64>> {
    let cgroup = tokio::fs::read_to_string(format!("/proc/{pid}/cgroup"))
        .await
        .with_context(|| format!("read /proc/{pid}/cgroup"))?;
    let Some(path) = parse_unified_cgroup_path(&cgroup) else {
        return Ok(None);
    };
    let memory_path = Path::new("/sys/fs/cgroup")
        .join(path.trim_start_matches('/'))
        .join("memory.current");
    let text = tokio::fs::read_to_string(&memory_path)
        .await
        .with_context(|| format!("read {}", memory_path.display()))?;
    let bytes = text
        .trim()
        .parse::<u64>()
        .with_context(|| format!("parse {}", memory_path.display()))?;
    Ok(Some((bytes + 1024 * 1024 - 1) / (1024 * 1024)))
}

fn parse_unified_cgroup_path(text: &str) -> Option<&str> {
    text.lines()
        .find_map(|line| line.strip_prefix("0::"))
        .filter(|path| !path.is_empty())
}

async fn process_group_rss_mb(pgid: u32) -> Result<u64> {
    let output = Command::new("ps")
        .args(["-eo", "pgid=,rss="])
        .output()
        .await
        .context("measure process RSS")?;
    if !output.status.success() {
        bail!("ps failed with {}", output.status);
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let rss_kb = text
        .lines()
        .filter_map(|line| {
            let mut parts = line.split_whitespace();
            let group = parts.next()?.parse::<u32>().ok()?;
            let rss = parts.next()?.parse::<u64>().ok()?;
            (group == pgid).then_some(rss)
        })
        .sum::<u64>();
    Ok((rss_kb + 1023) / 1024)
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

async fn shutdown_signal() {
    let _ = tokio::signal::ctrl_c().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_config() -> Config {
        Config {
            host: "127.0.0.1".into(),
            port: 8892,
            mcp_command: "test".into(),
            timeout_ms: 1000,
            public_base_url: Some("http://device.example:8892".into()),
            file_roots: vec![PathBuf::from("/tmp")],
            max_pages: 3,
            idle_ttl_seconds: 600,
            max_session_seconds: 3600,
            max_firefox_memory_mb: 1200,
        }
    }

    #[test]
    fn rewrites_tmp_paths_to_file_urls() {
        let config = test_config();
        assert_eq!(
            rewrite_paths_in_text("Screenshot saved to: /tmp/foo.png", &config),
            "Screenshot saved to: http://device.example:8892/file?path=%2Ftmp%2Ffoo.png"
        );
        assert_eq!(
            rewrite_paths_in_text("Saved (/tmp/foo.png).", &config),
            "Saved (http://device.example:8892/file?path=%2Ftmp%2Ffoo.png)."
        );
    }

    #[test]
    fn does_not_rewrite_disallowed_paths() {
        let config = test_config();
        assert_eq!(
            rewrite_paths_in_text("Saved /home/aristath/private.png", &config),
            "Saved /home/aristath/private.png"
        );
    }

    #[test]
    fn encodes_url_query_values() {
        assert_eq!(
            percent_encode("/tmp/screenshot 1.png"),
            "%2Ftmp%2Fscreenshot%201.png"
        );
    }

    #[test]
    fn parses_page_count() {
        assert_eq!(
            parse_page_count("[0] New Tab\n[1] Example\nnot a page\n  [2] Other"),
            3
        );
    }

    #[test]
    fn parses_unified_cgroup_path() {
        assert_eq!(
            parse_unified_cgroup_path("0::/user.slice/user-1000.slice/app.slice/foo.service\n"),
            Some("/user.slice/user-1000.slice/app.slice/foo.service")
        );
        assert_eq!(parse_unified_cgroup_path("12:cpu:/legacy\n"), None);
    }
}
