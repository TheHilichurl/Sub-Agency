export type TelemetryLevel = "info" | "warn" | "error";

export interface TelemetryEntry {
  ts: string;
  level: TelemetryLevel;
  source: string;
  message: string;
}

export const MAX_TELEMETRY_ENTRIES = 200;

export class TelemetryRingBuffer {
  private readonly entries: TelemetryEntry[] = [];
  private readonly cap: number;

  constructor(cap = MAX_TELEMETRY_ENTRIES) {
    this.cap = Math.max(10, cap);
  }

  push(level: TelemetryLevel, source: string, message: string): void {
    const clipped = String(message || "").slice(0, 480);
    this.entries.push({
      ts: new Date().toISOString(),
      level,
      source,
      message: clipped,
    });
    if (this.entries.length > this.cap) {
      this.entries.splice(0, this.entries.length - this.cap);
    }
  }

  tail(level: TelemetryLevel | "all" = "all", count = 50): TelemetryEntry[] {
    const filtered =
      level === "all"
        ? this.entries
        : this.entries.filter((e) => e.level === level);
    const n = Math.max(1, Math.min(this.cap, count));
    return filtered.slice(-n);
  }

  size(): number {
    return this.entries.length;
  }

  clear(): void {
    this.entries.length = 0;
  }
}

export interface ClaudeUsageSnapshot {
  session_remaining_percent: number | null;
  weekly_remaining_percent: number | null;
  session_reset_at: string | null;
  weekly_reset_at: string | null;
  source: string;
}

/**
 * Parses Claude.ai same-origin `/api/organizations/{org_id}/usage` JSON response
 * into remaining percentages (100 - utilization). Never logs tokens or cookies.
 */
export function parseClaudeUsagePayload(payload: unknown): ClaudeUsageSnapshot | null {
  if (!payload || typeof payload !== "object") return null;
  const obj = payload as Record<string, unknown>;
  const fiveHour = obj.five_hour as Record<string, unknown> | undefined;
  const sevenDay = obj.seven_day as Record<string, unknown> | undefined;

  const toRem = (node: Record<string, unknown> | undefined): number | null => {
    if (!node) return null;
    const util = node.utilization;
    if (typeof util === "number" && Number.isFinite(util)) {
      return Math.max(0, Math.min(100, Math.round((100 - util) * 10) / 10));
    }
    return null;
  };
  const toReset = (node: Record<string, unknown> | undefined): string | null => {
    if (!node) return null;
    return typeof node.resets_at === "string" ? node.resets_at : null;
  };

  const sessionRem = toRem(fiveHour);
  const weeklyRem = toRem(sevenDay);
  if (sessionRem === null && weeklyRem === null) return null;
  return {
    session_remaining_percent: sessionRem,
    weekly_remaining_percent: weeklyRem,
    session_reset_at: toReset(fiveHour),
    weekly_reset_at: toReset(sevenDay),
    source: "claude_usage_api",
  };
}
