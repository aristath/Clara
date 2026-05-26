use anyhow::{Context, Result, anyhow, bail};
use axum::{
    Json, Router,
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{net::SocketAddr, path::PathBuf, process::Stdio, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
};

const DEFAULT_CONFIG_PATH: &str = "apps/firefox-mcp-http/config.json";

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
}

#[derive(Deserialize)]
struct CallRequest {
    name: String,
    #[serde(default)]
    arguments: Value,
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
    };
    let app = Router::new()
        .route("/health", get(health))
        .route("/tools", get(tools))
        .route("/call", post(call))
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
        serde_json::from_str(&text).with_context(|| format!("parse {}", path.display()))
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
        service: "clara-firefox-mcp-http",
    })
}

async fn tools(State(state): State<AppState>) -> Response {
    match list_tools_inner(&state.config).await {
        Ok(result) => Json(result).into_response(),
        Err(err) => {
            tracing::warn!("tools failed: {err:#}");
            (StatusCode::BAD_GATEWAY, err.to_string()).into_response()
        }
    }
}

async fn call(State(state): State<AppState>, Json(request): Json<CallRequest>) -> Response {
    match call_inner(&state.config, request).await {
        Ok(result) => Json(result).into_response(),
        Err(err) => {
            tracing::warn!("call failed: {err:#}");
            (StatusCode::BAD_GATEWAY, err.to_string()).into_response()
        }
    }
}

async fn call_inner(config: &Config, request: CallRequest) -> Result<Value> {
    let name = request.name.trim();
    if name.is_empty() {
        bail!("tool name is required");
    }
    let mut client = McpClient::start(&config.mcp_command).await?;
    let result = async {
        client.initialize(config.timeout()).await?;
        client
            .call_tool(name, request.arguments, config.timeout())
            .await
    }
    .await;
    let shutdown = client.shutdown().await;
    match (result, shutdown) {
        (Ok(value), Ok(())) => Ok(value),
        (Err(err), _) => Err(err),
        (_, Err(err)) => Err(err.context("shut down Firefox MCP")),
    }
}

async fn list_tools_inner(config: &Config) -> Result<Value> {
    let mut client = McpClient::start(&config.mcp_command).await?;
    let result = async {
        client.initialize(config.timeout()).await?;
        client.list_tools(config.timeout()).await
    }
    .await;
    let shutdown = client.shutdown().await;
    match (result, shutdown) {
        (Ok(value), Ok(())) => Ok(value),
        (Err(err), _) => Err(err),
        (_, Err(err)) => Err(err.context("shut down Firefox MCP")),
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

async fn shutdown_signal() {
    let _ = tokio::signal::ctrl_c().await;
}
