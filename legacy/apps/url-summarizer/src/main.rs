use anyhow::Result;
use clara_url_summarizer::{config::Config, mcp, service};
use std::path::PathBuf;

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_max_level(tracing::Level::INFO)
        .with_writer(std::io::stderr)
        .init();

    let args = std::env::args().skip(1).collect::<Vec<_>>();
    let command = args.first().map(String::as_str).unwrap_or("serve");
    let config_path = config_arg(&args);
    let config = Config::load(config_path)?;

    match command {
        "serve" => service::serve(config).await,
        "mcp" => mcp::run(config).await,
        "config-path" => {
            println!(
                "{}",
                clara_url_summarizer::config::default_config_path().display()
            );
            Ok(())
        }
        other => anyhow::bail!("unknown command {other}; use serve, mcp, or config-path"),
    }
}

fn config_arg(args: &[String]) -> Option<PathBuf> {
    args.windows(2)
        .find(|pair| pair[0] == "--config")
        .map(|pair| PathBuf::from(&pair[1]))
}
