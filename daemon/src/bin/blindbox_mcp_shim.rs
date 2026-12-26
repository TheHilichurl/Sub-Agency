use blindbox_broker::mcp::DEFAULT_MCP_PIPE_NAME;
use std::path::PathBuf;
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

#[cfg(windows)]
async fn connect_or_autostart_pipe(pipe_name: &str) -> std::io::Result<tokio::net::windows::named_pipe::NamedPipeClient> {
    use std::os::windows::process::CommandExt;
    use tokio::net::windows::named_pipe::ClientOptions;

    const ERROR_FILE_NOT_FOUND: i32 = 2;
    const ERROR_PIPE_BUSY: i32 = 231;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const DETACHED_PROCESS: u32 = 0x0000_0008;

    let mut spawned = false;
    let deadline = tokio::time::Instant::now() + tokio::time::Duration::from_secs(10);

    loop {
        match ClientOptions::new().open(pipe_name) {
            Ok(client) => return Ok(client),
            Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY) => {
                if tokio::time::Instant::now() >= deadline {
                    return Err(e);
                }
                tokio::time::sleep(tokio::time::Duration::from_millis(40)).await;
            }
            Err(e) if e.raw_os_error() == Some(ERROR_FILE_NOT_FOUND) => {
                if !spawned {
                    spawned = true;
                    let bridge_exe = find_sibling_bridge()?;
                    let mut cmd = std::process::Command::new(&bridge_exe);
                    cmd.arg("--background")
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS);
                    let _ = cmd.spawn()?;
                }
                if tokio::time::Instant::now() >= deadline {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::TimedOut,
                        format!("Timed out waiting for Sub-Agents_Bridge pipe {pipe_name}"),
                    ));
                }
                tokio::time::sleep(tokio::time::Duration::from_millis(80)).await;
            }
            Err(e) => return Err(e),
        }
    }
}

fn find_sibling_bridge() -> std::io::Result<PathBuf> {
    let cur = std::env::current_exe()?;
    if let Some(dir) = cur.parent() {
        for name in ["OrbitAgents.exe", "Sub-Agents_Bridge.exe"] {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::NotFound,
        "OrbitAgents.exe not found next to blindbox-mcp-shim.exe",
    ))
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let pipe_name = std::env::var("BLINDBOX_MCP_PIPE")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_MCP_PIPE_NAME.to_string());

    #[cfg(windows)]
    {
        let pipe = connect_or_autostart_pipe(&pipe_name).await?;
        let (pipe_r, mut pipe_w) = tokio::io::split(pipe);
        let mut pipe_reader = BufReader::new(pipe_r);
        let mut stdin = BufReader::new(tokio::io::stdin());
        let mut stdout = tokio::io::stdout();

        let up = tokio::spawn(async move {
            let mut line = String::new();
            loop {
                line.clear();
                match stdin.read_line(&mut line).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        if pipe_w.write_all(line.as_bytes()).await.is_err() {
                            break;
                        }
                        if pipe_w.flush().await.is_err() {
                            break;
                        }
                    }
                }
            }
            let _ = pipe_w.shutdown().await;
        });

        let down = tokio::spawn(async move {
            let mut line = String::new();
            loop {
                line.clear();
                match pipe_reader.read_line(&mut line).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        if stdout.write_all(line.as_bytes()).await.is_err() {
                            break;
                        }
                        if stdout.flush().await.is_err() {
                            break;
                        }
                    }
                }
            }
        });

        // Exit as soon as stdin (up) closes OR pipe (down) closes
        tokio::select! {
            _ = up => {}
            _ = down => {}
        }
    }

    #[cfg(not(windows))]
    {
        let _ = pipe_name;
        return Err("blindbox-mcp-shim requires Windows Named Pipes".into());
    }

    Ok(())
}
