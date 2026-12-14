export const NATIVE_HOST_NAME = "com.blindbox.broker";
export const MAX_NATIVE_MESSAGE_BYTES = 900_000;
export const CHUNK_SIZE_BYTES = 512_000;
export const EXTENSION_VERSION = "0.1.0";

export type SlotState =
  | "OFFLINE"
  | "HIBERNATED"
  | "WAKING"
  | "IDLE"
  | "BUSY"
  | "RECYCLING"
  | "COOLDOWN"
  | "QUARANTINED";

export type RecycleMode = "new_chat" | "reload";

export type AlertReason =
  | "NEEDS_HUMAN"
  | "SESSION_EXPIRED"
  | "DOM_ERROR"
  | "RATE_LIMITED";

export interface ContextFilePayload {
  path: string;
  content_base64: string;
}

export interface RegisterSlotMessage {
  type: "REGISTER_SLOT";
  profile_dir: string;
  extension_version: string;
  browser_pid: number;
  initial_state?: SlotState;
}

export interface HeartbeatMessage {
  type: "HEARTBEAT";
  slot_id: string;
  state: SlotState;
  tab_id: number | null;
  active_job_id: string | null;
  heap_mb: number | null;
}

export interface JobResultMessage {
  type: "JOB_RESULT";
  slot_id: string;
  job_id: string;
  status: "ok" | "error";
  output_path: string | null;
  summary_path: string | null;
  checksum_sha256: string | null;
  error_code: string | null;
  artifact_text?: string;
  summary_text?: string;
}

export interface JobResultChunkMessage {
  type: "JOB_RESULT_CHUNK";
  slot_id: string;
  job_id: string;
  chunk_index: number;
  total_chunks: number;
  data_base64: string;
  summary_text?: string;
  checksum_sha256?: string;
}

export interface SlotAlertMessage {
  type: "SLOT_ALERT";
  slot_id: string;
  job_id: string | null;
  reason: AlertReason;
  detail: string;
}

export type ExtToDaemonMessage =
  | RegisterSlotMessage
  | HeartbeatMessage
  | JobResultMessage
  | JobResultChunkMessage
  | SlotAlertMessage;

export interface RegisterAckCommand {
  type: "REGISTER_ACK";
  slot_id: string;
  role: string;
  proxy_url: string | null;
  target_url: string;
  heartbeat_interval_sec: number;
}

export interface WakeTabCommand {
  type: "WAKE_TAB";
  slot_id: string;
  target_url: string;
}

export interface DispatchJobCommand {
  type: "DISPATCH_JOB";
  slot_id: string;
  job_id: string;
  instruction_path: string;
  instruction_text?: string;
  context_files: string[];
  context_payloads: ContextFilePayload[];
  drive_refs: string[];
  delimiter_nonce: string;
  target_url: string;
}

export interface RecycleTabCommand {
  type: "RECYCLE_TAB";
  slot_id: string;
  mode: RecycleMode;
}

export interface HibernateTabCommand {
  type: "HIBERNATE_TAB";
  slot_id: string;
}

export interface ErrorCommand {
  type: "ERROR";
  message: string;
}

export type DaemonToExtMessage =
  | RegisterAckCommand
  | WakeTabCommand
  | DispatchJobCommand
  | RecycleTabCommand
  | HibernateTabCommand
  | ErrorCommand;
