use crate::broker::models::{AwaitMode, DispatchTaskInput};
use crate::broker::Broker;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt};

#[derive(Debug, Deserialize)]
struct JsonRpcRequest {
    #[allow(dead_code)]
    jsonrpc: Option<String>,
    id: Option<Value>,
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Debug, Serialize)]
struct JsonRpcResponse {
    jsonrpc: &'static str,
    id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<JsonRpcError>,
}

#[derive(Debug, Serialize)]
struct JsonRpcError {
    code: i64,
    message: String,
}

#[derive(Debug, Deserialize)]
struct CallToolParams {
    name: String,
    #[serde(default)]
    arguments: Value,
}

#[derive(Debug, Deserialize)]
struct ListCapabilitiesArgs {
    #[serde(default)]
    role: Option<String>,
}

#[derive(Debug, Deserialize)]
struct DispatchBlindboxArgs {
    #[serde(default)]
    batch_id: Option<String>,
    tasks: Vec<DispatchTaskInput>,
}

#[derive(Debug, Deserialize)]
struct AwaitBlindboxArgs {
    job_ids: Vec<String>,
    mode: AwaitMode,
    timeout_sec: u64,
}

#[derive(Debug, Deserialize)]
struct ReadSummaryArgs {
    job_id: String,
}

#[derive(Debug, Deserialize)]
struct JobIdsArgs {
    job_ids: Vec<String>,
}

pub fn mcp_tool_definitions() -> Value {
    json!([
        {
            "name": "list_capabilities",
            "description": "Report live capacity of worker slots grouped by role.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "role": { "type": "string" }
                }
            }
        },
        {
            "name": "dispatch_blindbox",
            "description": "Canonicalize relative paths, snapshot context, acquire atomic file locks, and enqueue tasks non-blockingly.",
            "inputSchema": {
                "type": "object",
                "required": ["tasks"],
                "properties": {
                    "batch_id": { "type": "string" },
                    "tasks": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "required": ["role", "instruction", "read_files", "write_files"],
                            "properties": {
                                "role": { "type": "string" },
                                "instruction": { "type": "string" },
                                "read_files": { "type": "array", "items": { "type": "string" } },
                                "write_files": { "type": "array", "items": { "type": "string" } },
                                "priority": { "type": "integer" }
                            }
                        }
                    }
                }
            }
        },
        {
            "name": "await_blindbox",
            "description": "Passively wait for job completion events without polling.",
            "inputSchema": {
                "type": "object",
                "required": ["job_ids", "mode", "timeout_sec"],
                "properties": {
                    "job_ids": { "type": "array", "items": { "type": "string" } },
                    "mode": { "type": "string", "enum": ["all", "any", "first_error"] },
                    "timeout_sec": { "type": "integer", "minimum": 1 }
                }
            }
        },
        {
            "name": "read_summary",
            "description": "Inspect job summary, status, artifact byte count, and SHA-256 checksum.",
            "inputSchema": {
                "type": "object",
                "required": ["job_id"],
                "properties": {
                    "job_id": { "type": "string" }
                }
            }
        },
        {
            "name": "release_lock",
            "description": "Release write_intent/read_only locks held by completed or reviewed jobs.",
            "inputSchema": {
                "type": "object",
                "required": ["job_ids"],
                "properties": {
                    "job_ids": { "type": "array", "items": { "type": "string" } }
                }
            }
        },
        {
            "name": "cancel_job",
            "description": "Cancel pending or running jobs and immediately release all held file locks.",
            "inputSchema": {
                "type": "object",
                "required": ["job_ids"],
                "properties": {
                    "job_ids": { "type": "array", "items": { "type": "string" } }
                }
            }
        }
    ])
}

pub async fn run_mcp_stdio_loop<R, W>(
    broker: Arc<Broker>,
    mut reader: R,
    mut writer: W,
) -> std::io::Result<()>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let mut line = String::new();
    loop {
        line.clear();
        let read = reader.read_line(&mut line).await?;
        if read == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let req: JsonRpcRequest = match serde_json::from_str(trimmed) {
            Ok(r) => r,
            Err(err) => {
                let resp = JsonRpcResponse {
                    jsonrpc: "2.0",
                    id: Value::Null,
                    result: None,
                    error: Some(JsonRpcError {
                        code: -32700,
                        message: format!("Parse error: {err}"),
                    }),
                };
                write_json_line(&mut writer, &resp).await?;
                continue;
            }
        };

        // JSON-RPC notifications have no id
        let Some(id) = req.id.clone() else {
            continue;
        };

        let resp = handle_request(&broker, id, &req.method, req.params).await;
        write_json_line(&mut writer, &resp).await?;
    }
    Ok(())
}

async fn write_json_line<W: AsyncWrite + Unpin>(
    writer: &mut W,
    resp: &JsonRpcResponse,
) -> std::io::Result<()> {
    let mut bytes = serde_json::to_vec(resp).map_err(std::io::Error::other)?;
    bytes.push(b'\n');
    writer.write_all(&bytes).await?;
    writer.flush().await
}

async fn handle_request(
    broker: &Arc<Broker>,
    id: Value,
    method: &str,
    params: Value,
) -> JsonRpcResponse {
    match method {
        "initialize" => JsonRpcResponse {
            jsonrpc: "2.0",
            id,
            result: Some(json!({
                "protocolVersion": "2024-11-05",
                "capabilities": {
                    "tools": {}
                },
                "serverInfo": {
                    "name": "blindbox-broker",
                    "version": env!("CARGO_PKG_VERSION")
                }
            })),
            error: None,
        },
        "ping" => JsonRpcResponse {
            jsonrpc: "2.0",
            id,
            result: Some(json!({})),
            error: None,
        },
        "tools/list" => JsonRpcResponse {
            jsonrpc: "2.0",
            id,
            result: Some(json!({
                "tools": mcp_tool_definitions()
            })),
            error: None,
        },
        "tools/call" => {
            let call: CallToolParams = match serde_json::from_value(params) {
                Ok(c) => c,
                Err(err) => {
                    return JsonRpcResponse {
                        jsonrpc: "2.0",
                        id,
                        result: None,
                        error: Some(JsonRpcError {
                            code: -32602,
                            message: format!("Invalid tools/call params: {err}"),
                        }),
                    };
                }
            };
            match dispatch_tool_call(broker, &call.name, call.arguments).await {
                Ok(payload) => JsonRpcResponse {
                    jsonrpc: "2.0",
                    id,
                    result: Some(json!({
                        "content": [
                            {
                                "type": "text",
                                "text": serde_json::to_string(&payload).unwrap_or_default()
                            }
                        ],
                        "structuredContent": payload
                    })),
                    error: None,
                },
                Err((code, msg)) => JsonRpcResponse {
                    jsonrpc: "2.0",
                    id,
                    result: Some(json!({
                        "isError": true,
                        "content": [
                            {
                                "type": "text",
                                "text": msg
                            }
                        ],
                        "errorCode": code
                    })),
                    error: None,
                },
            }
        }
        other => JsonRpcResponse {
            jsonrpc: "2.0",
            id,
            result: None,
            error: Some(JsonRpcError {
                code: -32601,
                message: format!("Method not found: {other}"),
            }),
        },
    }
}

async fn dispatch_tool_call(
    broker: &Arc<Broker>,
    name: &str,
    arguments: Value,
) -> Result<Value, (i64, String)> {
    match name {
        "list_capabilities" => {
            let args: ListCapabilitiesArgs = serde_json::from_value(arguments)
                .map_err(|e| (-32602, format!("Invalid arguments: {e}")))?;
            let report = broker.list_capabilities(args.role.as_deref()).await;
            Ok(serde_json::to_value(report).map_err(|e| (-32603, e.to_string()))?)
        }
        "dispatch_blindbox" => {
            let args: DispatchBlindboxArgs = serde_json::from_value(arguments)
                .map_err(|e| (-32602, format!("Invalid arguments: {e}")))?;
            let resp = broker
                .dispatch_blindbox(args.batch_id, args.tasks)
                .await
                .map_err(|e| (-32000, e.to_string()))?;
            Ok(serde_json::to_value(resp).map_err(|e| (-32603, e.to_string()))?)
        }
        "await_blindbox" => {
            let args: AwaitBlindboxArgs = serde_json::from_value(arguments)
                .map_err(|e| (-32602, format!("Invalid arguments: {e}")))?;
            let resp = broker
                .await_blindbox(args.job_ids, args.mode, args.timeout_sec)
                .await
                .map_err(|e| (-32000, e.to_string()))?;
            Ok(serde_json::to_value(resp).map_err(|e| (-32603, e.to_string()))?)
        }
        "read_summary" => {
            let args: ReadSummaryArgs = serde_json::from_value(arguments)
                .map_err(|e| (-32602, format!("Invalid arguments: {e}")))?;
            let resp = broker
                .read_summary(&args.job_id)
                .await
                .map_err(|e| (-32000, e.to_string()))?;
            Ok(serde_json::to_value(resp).map_err(|e| (-32603, e.to_string()))?)
        }
        "release_lock" => {
            let args: JobIdsArgs = serde_json::from_value(arguments)
                .map_err(|e| (-32602, format!("Invalid arguments: {e}")))?;
            let released = broker
                .release_lock(args.job_ids)
                .await
                .map_err(|e| (-32000, e.to_string()))?;
            Ok(json!({ "released": released }))
        }
        "cancel_job" => {
            let args: JobIdsArgs = serde_json::from_value(arguments)
                .map_err(|e| (-32602, format!("Invalid arguments: {e}")))?;
            let cancelled = broker
                .cancel_job(args.job_ids)
                .await
                .map_err(|e| (-32000, e.to_string()))?;
            Ok(json!({ "cancelled": cancelled }))
        }
        unknown => Err((-32601, format!("Unknown tool: {unknown}"))),
    }
}
