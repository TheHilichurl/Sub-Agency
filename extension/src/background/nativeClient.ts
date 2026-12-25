import {
  CHUNK_SIZE_BYTES,
  DaemonToExtMessage,
  DispatchJobCommand,
  ExtToDaemonMessage,
  EXTENSION_VERSION,
  JobResultKind,
  JobResultMessage,
  MAX_SAFE_JSON_BYTES,
  NATIVE_HOST_NAME,
  QuotaInfo,
  RegisterAckCommand,
  SlotState,
} from "../shared/protocol";

export interface NativePortLike {
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: { addListener(cb: (msg: unknown) => void): void };
  onDisconnect: { addListener(cb: () => void): void };
}

export interface NativeClientDeps {
  profileDir: string;
  browserPid?: number;
  bundleNonce?: string;
  connectNative: (hostName: string) => NativePortLike;
  onCommand: (cmd: DaemonToExtMessage) => Promise<void> | void;
  onRegistered?: (ack: RegisterAckCommand) => Promise<void> | void;
  getTabId?: () => number | null;
  getHeapMb?: () => Promise<number | null>;
  getQuota?: () => Promise<QuotaInfo | null>;
  baseReconnectMs?: number;
  maxReconnectMs?: number;
}

interface IncomingChunkAssembly {
  totalChunks: number;
  parts: Map<number, string>;
  isText: boolean;
  updatedAt: number;
}

interface PendingCriticalEntry {
  msg: ExtToDaemonMessage;
  queuedAt: number;
}

const CRITICAL_OUTBOX_TTL_MS = 90_000;
const CHUNK_ASSEMBLY_TTL_MS = 120_000;

export class NativeClient {
  private port: NativePortLike | null = null;
  private profileDir: string;
  private slotId: string | null = null;
  private state: SlotState = "OFFLINE";
  private activeJobId: string | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private stopped = false;
  private incomingJobChunks = new Map<string, IncomingChunkAssembly>();
  private pendingCritical = new Map<string, PendingCriticalEntry>();
  private nextMsgSeq = 1;
  private lifecycleBusy = false;
  private lifecyclePending: Array<{ cmd: DaemonToExtMessage; resolve: () => void }> = [];
  private lastHeartbeatSentAt = 0;
  private lastHeartbeatState: SlotState | null = null;
  private lastHeartbeatJobId: string | null = null;

  constructor(private readonly deps: NativeClientDeps) {
    this.profileDir = deps.profileDir;
  }

  public start(): void {
    this.stopped = false;
    this.connect();
  }

  public ensureConnected(): void {
    if (!this.stopped && !this.port) {
      this.connect();
    }
  }

  public stop(): void {
    this.stopped = true;
    this.clearTimers();
    this.lifecyclePending.length = 0;
    this.lifecycleBusy = false;
    if (this.port) {
      try {
        this.port.disconnect();
      } catch {
        // ignore disconnect errors on shutdown
      }
      this.port = null;
    }
    this.state = "OFFLINE";
  }

  public getProfileDir(): string {
    return this.profileDir;
  }

  public rebindProfile(newProfileDir: string): boolean {
    const trimmed = newProfileDir.trim();
    if (!trimmed || trimmed === this.profileDir) {
      return false;
    }
    this.profileDir = trimmed;
    this.slotId = null;
    this.reconnectAttempt = 0;
    this.clearTimers();
    if (this.port) {
      try {
        this.port.disconnect();
      } catch {
        // ignore disconnect error on rebind
      }
      this.port = null;
    }
    if (!this.stopped) {
      this.connect();
    }
    return true;
  }

  public sendQuotaUpdate(quota: QuotaInfo): boolean {
    if (!this.slotId) return false;
    return this.send({
      type: "QUOTA_UPDATE",
      slot_id: this.slotId,
      quota,
    });
  }

  public sendStreamProgress(
    jobId: string,
    textPreview: string,
    thinkingChars: number,
    totalChars: number,
    thinkingText?: string,
    thinkingSec?: number,
    statusLabel?: string,
    deltaOffset?: number,
    isDelta?: boolean
  ): boolean {
    if (!this.slotId) return false;
    return this.send({
      type: "STREAM_PROGRESS",
      slot_id: this.slotId,
      job_id: jobId,
      text_preview: textPreview,
      delta_offset: typeof deltaOffset === "number" ? deltaOffset : undefined,
      is_delta: isDelta === true ? true : undefined,
      thinking_chars: thinkingChars,
      total_chars: totalChars,
      thinking_text: thinkingText || undefined,
      thinking_sec: typeof thinkingSec === "number" && thinkingSec > 0 ? thinkingSec : undefined,
      status_label: statusLabel || undefined,
    });
  }

  public sendLoadingStatus(jobId: string | null, statusLabel: string): boolean {
    if (!this.slotId || !jobId || !statusLabel) return false;
    return this.send({
      type: "STREAM_PROGRESS",
      slot_id: this.slotId,
      job_id: jobId,
      text_preview: "",
      thinking_chars: 0,
      total_chars: 0,
      status_label: statusLabel,
    });
  }

  public getSlotId(): string | null {
    return this.slotId;
  }

  public getState(): SlotState {
    return this.state;
  }

  public setState(next: SlotState, activeJobId: string | null = this.activeJobId): void {
    this.state = next;
    this.activeJobId = activeJobId;
  }

  public getActiveJobId(): string | null {
    return this.activeJobId;
  }

  public send(msg: ExtToDaemonMessage): boolean {
    if (!this.port) {
      return false;
    }
    try {
      this.port.postMessage(msg);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Reliable delivery for critical terminal messages (`JOB_RESULT`, `JOB_RESULT_CHUNK`, `SLOT_ALERT`):
   * stamps a unique `msg_id`, buffers in the bounded Critical Outbox if the port is mid-reconnect,
   * and flushes automatically right after the next `REGISTER_ACK` until confirmed via `MSG_ACK`.
   */
  public sendCritical(
    msg: Extract<ExtToDaemonMessage, { type: "JOB_RESULT" | "JOB_RESULT_CHUNK" | "SLOT_ALERT" }>
  ): boolean {
    const msgId = msg.msg_id ?? `m_${this.nextMsgSeq++}_${Date.now().toString(36)}`;
    const tagged = { ...msg, msg_id: msgId };
    this.pruneCriticalOutbox();
    this.pendingCritical.set(msgId, { msg: tagged, queuedAt: Date.now() });
    const sent = this.send(tagged);
    // Cap outbox size to prevent unbounded growth in offline unit tests with no MSG_ACK
    if (this.pendingCritical.size > 64) {
      const oldestKey = this.pendingCritical.keys().next().value;
      if (oldestKey) this.pendingCritical.delete(oldestKey);
    }
    return sent;
  }

  private pruneCriticalOutbox(): void {
    const cutoff = Date.now() - CRITICAL_OUTBOX_TTL_MS;
    for (const [k, entry] of this.pendingCritical.entries()) {
      if (entry.queuedAt < cutoff) {
        this.pendingCritical.delete(k);
      }
    }
  }

  private flushCriticalOutbox(): void {
    this.pruneCriticalOutbox();
    if (!this.port || this.pendingCritical.size === 0) return;
    for (const entry of this.pendingCritical.values()) {
      if (!this.send(entry.msg)) {
        break;
      }
    }
  }

  public async sendJobResult(
    jobId: string,
    artifactText: string,
    summaryText: string,
    checksumSha256: string,
    resultKind: JobResultKind = "artifact",
    meta?: { executed_provider?: string; executed_model?: string; executed_lane?: string }
  ): Promise<void> {
    const slotId = this.slotId;
    if (!slotId) {
      throw new Error("Cannot send JOB_RESULT before REGISTER_ACK");
    }

    const inlineMsg: JobResultMessage = {
      type: "JOB_RESULT",
      slot_id: slotId,
      job_id: jobId,
      status: "ok",
      output_path: null,
      summary_path: null,
      checksum_sha256: checksumSha256,
      error_code: null,
      artifact_text: artifactText,
      summary_text: summaryText,
      result_kind: resultKind,
      executed_provider: meta?.executed_provider,
      executed_model: meta?.executed_model,
      executed_lane: meta?.executed_lane,
    };

    const serializedBytes = new TextEncoder().encode(JSON.stringify(inlineMsg)).length;
    if (serializedBytes <= MAX_SAFE_JSON_BYTES) {
      this.sendCritical(inlineMsg);
      return;
    }

    const rawBytes = new TextEncoder().encode(artifactText);
    const base64 = bytesToBase64(rawBytes);
    const totalChunks = Math.max(1, Math.ceil(base64.length / CHUNK_SIZE_BYTES));
    for (let i = 0; i < totalChunks; i++) {
      const slice = base64.slice(i * CHUNK_SIZE_BYTES, (i + 1) * CHUNK_SIZE_BYTES);
      this.sendCritical({
        type: "JOB_RESULT_CHUNK",
        slot_id: slotId,
        job_id: jobId,
        chunk_index: i,
        total_chunks: totalChunks,
        data_base64: slice,
        summary_text: i === totalChunks - 1 ? summaryText : undefined,
        checksum_sha256: i === totalChunks - 1 ? checksumSha256 : undefined,
        result_kind: i === totalChunks - 1 ? resultKind : undefined,
        executed_provider: i === totalChunks - 1 ? meta?.executed_provider : undefined,
        executed_model: i === totalChunks - 1 ? meta?.executed_model : undefined,
        executed_lane: i === totalChunks - 1 ? meta?.executed_lane : undefined,
      });
    }
  }

  public async emitHeartbeat(force = false): Promise<void> {
    if (!this.slotId || !this.port) {
      return;
    }
    const now = Date.now();
    const stateChanged =
      this.state !== this.lastHeartbeatState || this.activeJobId !== this.lastHeartbeatJobId;
    // Coalesce overlapping heartbeat triggers (timer + alarm + keepalive) within 7s unless state changed
    if (!force && !stateChanged && this.lastHeartbeatSentAt > 0 && now - this.lastHeartbeatSentAt < 7_000) {
      return;
    }
    this.lastHeartbeatSentAt = now;
    this.lastHeartbeatState = this.state;
    this.lastHeartbeatJobId = this.activeJobId;
    const heapMb =
      this.state === "HIBERNATED" || !this.deps.getHeapMb ? null : await this.deps.getHeapMb();
    const quota = this.deps.getQuota ? await this.deps.getQuota() : null;
    const tabId = this.deps.getTabId ? this.deps.getTabId() : null;
    this.send({
      type: "HEARTBEAT",
      slot_id: this.slotId,
      state: this.state,
      tab_id: tabId,
      active_job_id: this.activeJobId,
      heap_mb: heapMb,
      quota,
    });
  }

  private connect(): void {
    if (this.stopped) return;
    this.clearTimers();

    const port = this.deps.connectNative(NATIVE_HOST_NAME);
    this.port = port;

    port.onMessage.addListener((raw: unknown) => {
      void this.handleIncoming(raw as DaemonToExtMessage);
    });

    port.onDisconnect.addListener(() => {
      this.port = null;
      this.incomingJobChunks.clear();
      this.clearHeartbeat();
      if (!this.stopped) {
        this.scheduleReconnect();
      }
    });

    this.send({
      type: "REGISTER_SLOT",
      profile_dir: this.profileDir,
      extension_version: EXTENSION_VERSION,
      browser_pid: this.deps.browserPid ?? 0,
      initial_state: "HIBERNATED",
      bundle_nonce: this.deps.bundleNonce,
    });
  }

  private enqueueLifecycleCommand(cmd: DaemonToExtMessage): Promise<void> {
    return new Promise<void>((resolve) => {
      const runItem = (item: DaemonToExtMessage, done: () => void) => {
        this.lifecycleBusy = true;
        let res: Promise<void> | void;
        try {
          res = this.deps.onCommand(item);
        } catch {
          res = undefined;
        }
        Promise.resolve(res)
          .catch(() => {})
          .finally(() => {
            done();
            const next = this.lifecyclePending.shift();
            if (next) {
              runItem(next.cmd, next.resolve);
            } else {
              this.lifecycleBusy = false;
            }
          });
      };
      if (this.lifecycleBusy) {
        this.lifecyclePending.push({ cmd, resolve });
      } else {
        runItem(cmd, resolve);
      }
    });
  }

  private pruneStaleIncomingChunks(): void {
    const cutoff = Date.now() - CHUNK_ASSEMBLY_TTL_MS;
    for (const [jid, entry] of this.incomingJobChunks.entries()) {
      if (entry.updatedAt < cutoff) {
        this.incomingJobChunks.delete(jid);
      }
    }
  }

  private async handleIncoming(msg: DaemonToExtMessage): Promise<void> {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "MSG_ACK") {
      if (typeof msg.msg_id === "string") {
        this.pendingCritical.delete(msg.msg_id);
      }
      return;
    }
    if (msg.type === "REGISTER_ACK") {
      this.slotId = msg.slot_id;
      this.state = "HIBERNATED";
      this.reconnectAttempt = 0;
      this.startHeartbeat(msg.heartbeat_interval_sec);
      this.flushCriticalOutbox();
      if (this.deps.onRegistered) {
        await this.deps.onRegistered(msg);
      }
      return;
    }

    if (msg.type === "DISPATCH_JOB_CHUNK") {
      this.pruneStaleIncomingChunks();
      const useDirectText = typeof msg.data_text === "string" && msg.data_text.length > 0;
      let entry = this.incomingJobChunks.get(msg.job_id);
      if (!entry) {
        entry = {
          totalChunks: msg.total_chunks,
          parts: new Map(),
          isText: useDirectText,
          updatedAt: Date.now(),
        };
        this.incomingJobChunks.set(msg.job_id, entry);
      }
      entry.updatedAt = Date.now();
      entry.parts.set(msg.chunk_index, useDirectText ? (msg.data_text as string) : msg.data_base64);
      if (entry.parts.size >= entry.totalChunks) {
        this.incomingJobChunks.delete(msg.job_id);
        let combined = "";
        for (let i = 0; i < entry.totalChunks; i++) {
          combined += entry.parts.get(i) ?? "";
        }
        try {
          const jsonStr = entry.isText
            ? combined
            : new TextDecoder().decode(base64ToUint8(combined));
          const assembled = JSON.parse(jsonStr) as DaemonToExtMessage;
          await this.dispatchCommand(assembled);
        } catch {
          // ignore corrupted chunk frame
        }
      }
      return;
    }

    if (msg.type === "CANCEL_JOB") {
      this.incomingJobChunks.delete(msg.job_id);
    }

    await this.dispatchCommand(msg);
  }

  private dispatchCommand(cmd: DaemonToExtMessage): Promise<void> | void {
    // Serialize tab-mutating lifecycle commands so WAKE/DISPATCH/FOLLOWUP/RECYCLE/HIBERNATE never race!
    // Keep CANCEL_JOB, PROBE_QUOTA, SET_MODEL, DISCOVER_MODELS, RELOAD_EXTENSION immediate.
    if (
      cmd.type === "WAKE_TAB" ||
      cmd.type === "DISPATCH_JOB" ||
      cmd.type === "FOLLOWUP_PROMPT" ||
      cmd.type === "RECYCLE_TAB" ||
      cmd.type === "HIBERNATE_TAB"
    ) {
      return this.enqueueLifecycleCommand(cmd);
    }
    return this.deps.onCommand(cmd);
  }

  private startHeartbeat(intervalSec: number): void {
    this.clearHeartbeat();
    const ms = Math.max(1, intervalSec) * 1000;
    this.heartbeatTimer = setInterval(() => {
      void this.emitHeartbeat();
    }, ms);
  }

  private scheduleReconnect(): void {
    const base = this.deps.baseReconnectMs ?? 500;
    const maxMs = this.deps.maxReconnectMs ?? 15_000;
    const exp = Math.min(maxMs, base * Math.pow(2, this.reconnectAttempt));
    const jitter = Math.floor(Math.random() * Math.min(500, exp * 0.3));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.connect();
    }, exp + jitter);
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearHeartbeat();
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}

export function applyProfileProxy(
  proxyUrl: string | null,
  proxyApi: typeof chrome.proxy | undefined = typeof chrome !== "undefined" ? chrome.proxy : undefined
): Promise<void> {
  if (!proxyApi?.settings) {
    return Promise.resolve();
  }
  if (!proxyUrl) {
    return new Promise((resolve) => {
      proxyApi.settings.clear({ scope: "regular" }, () => resolve());
    });
  }
  const parsed = new URL(proxyUrl);
  const scheme = parsed.protocol.replace(":", "") as "http" | "https" | "socks4" | "socks5";
  const port = parsed.port
    ? Number(parsed.port)
    : scheme === "https"
      ? 443
      : 80;
  return new Promise((resolve) => {
    proxyApi.settings.set(
      {
        value: {
          mode: "fixed_servers",
          rules: {
            singleProxy: {
              scheme,
              host: parsed.hostname,
              port,
            },
          },
        },
        scope: "regular",
      },
      () => resolve()
    );
  });
}

export function bytesToBase64(bytes: Uint8Array): string {
  const table = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += table[(triple >> 18) & 0x3f];
    out += table[(triple >> 12) & 0x3f];
    out += i + 1 < bytes.length ? table[(triple >> 6) & 0x3f] : "=";
    out += i + 2 < bytes.length ? table[triple & 0x3f] : "=";
  }
  return out;
}

function base64ToUint8(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/g, "");
  const table = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const rev = new Int16Array(256).fill(-1);
  for (let i = 0; i < table.length; i++) rev[table.charCodeAt(i)] = i;
  const out: number[] = [];
  for (let i = 0; i < clean.length; i += 4) {
    const a = rev[clean.charCodeAt(i)];
    const b = rev[clean.charCodeAt(i + 1)];
    const c = clean[i + 2] === "=" ? 0 : rev[clean.charCodeAt(i + 2)];
    const d = clean[i + 3] === "=" ? 0 : rev[clean.charCodeAt(i + 3)];
    const triple = (a << 18) | (b << 12) | (c << 6) | d;
    out.push((triple >> 16) & 0xff);
    if (clean[i + 2] !== "=") out.push((triple >> 8) & 0xff);
    if (clean[i + 3] !== "=") out.push(triple & 0xff);
  }
  return new Uint8Array(out);
}
