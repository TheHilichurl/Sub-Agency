export const NATIVE_HOST_NAME = "com.blindbox.broker";
export const PINNED_EXTENSION_ID = "bbedopggmiinphanmhaojfgjkchhpjbn";
export const MAX_SAFE_JSON_BYTES = 700_000;
export const CHUNK_SIZE_BYTES = 450_000;
export const EXTENSION_VERSION = "4.0.6";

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
  | "RATE_LIMITED"
  | "UPSTREAM_ERROR"
  | "STREAM_STALL";

export type QuotaStatus = "OK" | "LOW" | "EXHAUSTED" | "UNKNOWN";
export type ProviderAuthReportStatus = "CONNECTED" | "LOGGED_OUT" | "RATE_LIMITED" | "UNKNOWN";

export interface DiscoveredModel {
  id: string;
  provider: string;
  name: string;
  display_name: string;
  subtitle?: string | null;
  tier?: "auto" | "fast" | "pro" | "ultra" | "custom" | null;
  supports_effort: boolean;
  efforts: string[];
  aliases: string[];
  locked?: boolean;
  selected?: boolean;
}

export interface QuotaInfo {
  status: QuotaStatus;
  remaining_percent: number | null;
  weekly_remaining_percent?: number | null;
  remaining_requests: number | null;
  limit_requests: number | null;
  used_in_window: number;
  reset_at: string | null;
  weekly_reset_at?: string | null;
  plan_tier: string | null;
  active_model?: string | null;
  provider?: string | null;
  auth_status?: ProviderAuthReportStatus | null;
  available_models?: DiscoveredModel[] | null;
  source: string;
  raw_label: string | null;
  learned_model_header?: string | null;
  learned_model_endpoint?: string | null;
  updated_at: string;
}

export interface ContextFilePayload {
  path: string;
  content_base64: string;
}

export interface DomHealthReport {
  ok: boolean;
  missing_anchors: string[];
  checked_anchors: Record<string, boolean>;
}

export interface ExternalSelectorConfig {
  version?: string;
  description?: string;
  inputSelectors: string[];
  submitSelectors: string[];
  streamingSelectors: string[];
  responseContainerSelectors: string[];
  responseItemSelectors: string[];
  fileInputSelectors: string[];
  dropZoneSelectors: string[];
  newChatSelectors: string[];
  captchaSelectors: string[];
  sessionExpiredSelectors: string[];
  rateLimitSelectors: string[];
  alertBannerSelectors: string[];
  quotaBannerSelectors?: string[];
  tierBadgeSelectors?: string[];
  modelPickerSelectors?: string[];
  modelOptionSelectors?: string[];
}

export interface RegisterSlotMessage {
  type: "REGISTER_SLOT";
  profile_dir: string;
  extension_version: string;
  browser_pid: number;
  initial_state?: SlotState;
  bundle_nonce?: string;
}

export interface HeartbeatMessage {
  type: "HEARTBEAT";
  slot_id: string;
  state: SlotState;
  tab_id: number | null;
  active_job_id: string | null;
  heap_mb: number | null;
  quota?: QuotaInfo | null;
}

export interface QuotaUpdateMessage {
  type: "QUOTA_UPDATE";
  slot_id: string;
  quota: QuotaInfo;
}

export type JobResultKind = "artifact" | "ops" | "request";

export interface JobResultMessage {
  type: "JOB_RESULT";
  msg_id?: string;
  slot_id: string;
  job_id: string;
  status: "ok" | "error";
  output_path: string | null;
  summary_path: string | null;
  checksum_sha256: string | null;
  error_code: string | null;
  artifact_text?: string;
  summary_text?: string;
  result_kind?: JobResultKind;
  executed_provider?: string;
  executed_model?: string;
  executed_lane?: string;
}

export interface JobResultChunkMessage {
  type: "JOB_RESULT_CHUNK";
  msg_id?: string;
  slot_id: string;
  job_id: string;
  chunk_index: number;
  total_chunks: number;
  data_base64: string;
  summary_text?: string;
  checksum_sha256?: string;
  result_kind?: JobResultKind;
  executed_provider?: string;
  executed_model?: string;
  executed_lane?: string;
}

export interface SlotAlertMessage {
  type: "SLOT_ALERT";
  msg_id?: string;
  slot_id: string;
  job_id: string | null;
  reason: AlertReason;
  detail: string;
}

export interface StreamProgressMessage {
  type: "STREAM_PROGRESS";
  slot_id: string;
  job_id: string;
  text_preview: string;
  delta_offset?: number;
  is_delta?: boolean;
  thinking_chars: number;
  total_chars: number;
  thinking_text?: string;
  thinking_sec?: number;
  status_label?: string;
}

export type ExtToDaemonMessage =
  | RegisterSlotMessage
  | HeartbeatMessage
  | QuotaUpdateMessage
  | JobResultMessage
  | JobResultChunkMessage
  | SlotAlertMessage
  | StreamProgressMessage;

export interface RegisterAckCommand {
  type: "REGISTER_ACK";
  slot_id: string;
  role: string;
  proxy_url: string | null;
  target_url: string;
  heartbeat_interval_sec: number;
  asset_diet_enabled?: boolean;
  selected_model?: string | null;
  gemini_mode?: "chat" | "task" | null;
  zero_dom_mode?: boolean;
  selectors?: ExternalSelectorConfig;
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
  selected_model?: string | null;
  gemini_mode?: "chat" | "task" | null;
  zero_dom_mode?: boolean;
  crud_enabled?: boolean;
  write_files?: string[];
  is_orchestrator?: boolean;
  available_sub_workers?: number;
  model_header_hint?: string | null;
  model_endpoint_hint?: string | null;
}

export interface FollowupPromptCommand {
  type: "FOLLOWUP_PROMPT";
  slot_id: string;
  job_id: string;
  prompt_text: string;
  delimiter_nonce: string;
  turn_index: number;
  context_payloads?: ContextFilePayload[];
  adaptive_low_effort?: boolean;
  target_url?: string;
  provider?: string;
  selected_model?: string | null;
}

export interface DispatchJobChunkCommand {
  type: "DISPATCH_JOB_CHUNK";
  slot_id: string;
  job_id: string;
  chunk_index: number;
  total_chunks: number;
  data_base64: string;
  data_text?: string;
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

export interface ReloadExtensionCommand {
  type: "RELOAD_EXTENSION";
  slot_id: string;
}

export interface ProbeQuotaCommand {
  type: "PROBE_QUOTA";
  slot_id: string;
  allow_open_tab?: boolean;
}

export interface SetModelCommand {
  type: "SET_MODEL";
  slot_id: string;
  model: string;
  gemini_mode?: "chat" | "task" | null;
  zero_dom_mode?: boolean;
}

export interface SetAssetDietCommand {
  type: "SET_ASSET_DIET";
  enabled: boolean;
}

export interface UpdateSelectorsCommand {
  type: "UPDATE_SELECTORS";
  selectors: ExternalSelectorConfig;
}

export interface CloseSetupWindowCommand {
  type: "CLOSE_SETUP_WINDOW";
  slot_id: string;
}

export interface DiscoverModelsCommand {
  type: "DISCOVER_MODELS";
  slot_id: string;
}

export interface CancelJobCommand {
  type: "CANCEL_JOB";
  slot_id: string;
  job_id: string;
}

export interface MsgAckCommand {
  type: "MSG_ACK";
  msg_id: string;
}

export interface ErrorCommand {
  type: "ERROR";
  message: string;
}

export type DaemonToExtMessage =
  | RegisterAckCommand
  | MsgAckCommand
  | WakeTabCommand
  | DispatchJobCommand
  | DispatchJobChunkCommand
  | FollowupPromptCommand
  | RecycleTabCommand
  | HibernateTabCommand
  | ReloadExtensionCommand
  | ProbeQuotaCommand
  | DiscoverModelsCommand
  | CancelJobCommand
  | SetModelCommand
  | SetAssetDietCommand
  | UpdateSelectorsCommand
  | CloseSetupWindowCommand
  | ErrorCommand;
