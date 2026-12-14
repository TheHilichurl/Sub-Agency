import {
  CHUNK_SIZE_BYTES,
  DaemonToExtMessage,
  ExtToDaemonMessage,
  EXTENSION_VERSION,
  MAX_NATIVE_MESSAGE_BYTES,
  NATIVE_HOST_NAME,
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
  connectNative: (hostName: string) => NativePortLike;
  onCommand: (cmd: DaemonToExtMessage) => Promise<void> | void;
  onRegistered?: (ack: RegisterAckCommand) => Promise<void> | void;
  getTabId?: () => number | null;
  getHeapMb?: () => Promise<number | null>;
  baseReconnectMs?: number;
  maxReconnectMs?: number;
}

export class NativeClient {
  private port: NativePortLike | null = null;
  private slotId: string | null = null;
  private state: SlotState = "OFFLINE";
  private activeJobId: string | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private stopped = false;

  constructor(private readonly deps: NativeClientDeps) {}

  public start(): void {
    this.stopped = false;
    this.connect();
  }

  public stop(): void {
    this.stopped = true;
    this.clearTimers();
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
    this.port.postMessage(msg);
    return true;
  }

  public async sendJobResult(
    jobId: string,
    artifactText: string,
    summaryText: string,
    checksumSha256: string
  ): Promise<void> {
    const slotId = this.slotId;
    if (!slotId) {
      throw new Error("Cannot send JOB_RESULT before REGISTER_ACK");
    }

    const rawBytes = new TextEncoder().encode(artifactText);
    const base64 = bytesToBase64(rawBytes);

    if (base64.length + summaryText.length < MAX_NATIVE_MESSAGE_BYTES - 1024) {
      this.send({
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
      });
      return;
    }

    const totalChunks = Math.ceil(base64.length / CHUNK_SIZE_BYTES);
    for (let i = 0; i < totalChunks; i++) {
      const slice = base64.slice(i * CHUNK_SIZE_BYTES, (i + 1) * CHUNK_SIZE_BYTES);
      this.send({
        type: "JOB_RESULT_CHUNK",
        slot_id: slotId,
        job_id: jobId,
        chunk_index: i,
        total_chunks: totalChunks,
        data_base64: slice,
        summary_text: i === totalChunks - 1 ? summaryText : undefined,
        checksum_sha256: i === totalChunks - 1 ? checksumSha256 : undefined,
      });
    }
  }

  public async emitHeartbeat(): Promise<void> {
    if (!this.slotId || !this.port) {
      return;
    }
    const heapMb = this.deps.getHeapMb ? await this.deps.getHeapMb() : null;
    const tabId = this.deps.getTabId ? this.deps.getTabId() : null;
    this.send({
      type: "HEARTBEAT",
      slot_id: this.slotId,
      state: this.state,
      tab_id: tabId,
      active_job_id: this.activeJobId,
      heap_mb: heapMb,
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
      this.clearHeartbeat();
      if (!this.stopped) {
        this.scheduleReconnect();
      }
    });

    this.send({
      type: "REGISTER_SLOT",
      profile_dir: this.deps.profileDir,
      extension_version: EXTENSION_VERSION,
      browser_pid: this.deps.browserPid ?? 0,
      initial_state: "HIBERNATED",
    });
  }

  private async handleIncoming(msg: DaemonToExtMessage): Promise<void> {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "REGISTER_ACK") {
      this.slotId = msg.slot_id;
      this.state = "HIBERNATED";
      this.reconnectAttempt = 0;
      this.startHeartbeat(msg.heartbeat_interval_sec);
      if (this.deps.onRegistered) {
        await this.deps.onRegistered(msg);
      }
      return;
    }
    await this.deps.onCommand(msg);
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
