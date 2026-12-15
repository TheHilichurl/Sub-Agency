import {
  AlertReason,
  DomHealthReport,
  ExternalSelectorConfig,
} from "../shared/protocol";

export interface DomSelectorProfile {
  inputSelector: string;
  submitSelector: string;
  fileInputSelector: string;
  dropZoneSelector: string;
  streamingIndicatorSelector: string;
  responseContainerSelector: string;
  responseItemSelector: string;
  newChatButtonSelector: string;
  captchaSelector: string;
  sessionExpiredSelector: string;
  rateLimitSelector: string;
  alertBannerSelector: string;
  modelPickerSelector: string;
  modelOptionSelector: string;
}

export const DEFAULT_EXTERNAL_SELECTORS: ExternalSelectorConfig = {
  inputSelectors: [
    'rich-textarea div.ql-editor[contenteditable="true"]',
    'div.ql-editor[role="textbox"]',
    "rich-textarea textarea",
    'div[contenteditable="true"][role="textbox"]',
    "textarea[data-blindbox-input]",
    "textarea",
  ],
  submitSelectors: [
    "button.send-button:not(.stop)",
    'button[aria-label="Send message"]',
    'button[aria-label="Gửi tin nhắn"]',
    'button[aria-label*="Send" i]',
    'button[aria-label*="Gửi" i]',
    'button[aria-label*="Submit" i]',
    'button[mattooltip*="Send" i]',
    'button[mattooltip*="Gửi" i]',
    'button:has(mat-icon[fonticon="send"])',
    'button:has(mat-icon[data-mat-icon-name="send"])',
    ".send-button-container button",
    "button[data-blindbox-submit]",
    'button[data-testid="send-button"]',
    'button[type="submit"]',
  ],
  streamingSelectors: [
    "button.send-button.stop",
    'button[aria-label*="Stop response"]',
    'button[aria-label*="Dừng phản hồi"]',
    'button[aria-label*="Dừng"]',
    'button[aria-label*="Stop"]',
    'mat-icon[fonticon="stop"]',
    '[data-blindbox-streaming="true"]',
    'button[data-testid="stop-button"]',
  ],
  responseContainerSelectors: [
    "infinite-scroller.chat-history",
    "chat-window",
    "[data-blindbox-responses]",
    "main",
  ],
  responseItemSelectors: [
    "model-response message-content",
    "model-response .model-response-text",
    "message-content .markdown",
    '[data-blindbox-message="assistant"]',
    '[data-message-author-role="assistant"]',
    ".assistant-message",
  ],
  fileInputSelectors: ['input[type="file"]'],
  dropZoneSelectors: [
    "rich-textarea",
    ".input-area-container",
    "[data-blindbox-dropzone]",
    "form",
    "main",
  ],
  newChatSelectors: [
    'button[aria-label*="New chat"]',
    'button[aria-label*="Cuộc trò chuyện mới"]',
    '[data-test-id="new-chat-button"]',
    'a[href="/app"]',
    "button[data-blindbox-new-chat]",
    'a[data-testid="create-new-chat-button"]',
  ],
  captchaSelectors: [
    '[data-blindbox-alert="NEEDS_HUMAN"]',
    'iframe[src*="challenges.cloudflare.com"]',
    'iframe[src*="recaptcha"]',
    ".cf-turnstile",
  ],
  sessionExpiredSelectors: [
    '[data-blindbox-alert="SESSION_EXPIRED"]',
    '[data-testid="login-button"]',
    'a[href*="accounts.google.com/ServiceLogin"]',
  ],
  rateLimitSelectors: ['[data-blindbox-alert="RATE_LIMITED"]'],
  alertBannerSelectors: [
    '[role="alert"]',
    '[role="dialog"]',
    ".cdk-overlay-container",
    "[data-blindbox-alert]",
  ],
  quotaBannerSelectors: [
    '[role="alert"]',
    '[role="status"]',
    '[role="dialog"]',
    ".cdk-overlay-container",
    ".mat-mdc-snack-bar-container",
    ".usage-limit-banner",
    "[data-blindbox-quota]",
    "bard-sidenav-container .banner",
    "upsell-banner",
  ],
  tierBadgeSelectors: [
    "[data-blindbox-tier]",
    'header button[aria-label*="Gemini"]',
    "bard-mode-switcher",
    ".pill-ui-logo-container",
    'a[href*="one.google.com"]',
    'button[aria-label*="Upgrade"]',
    'button[aria-label*="Nâng cấp"]',
  ],
  modelPickerSelectors: [
    'button[data-test-id="bard-mode-menu-button"]',
    "bard-mode-switcher button",
    'header button[aria-label*="Gemini"]',
    'button[aria-haspopup="menu"][aria-label*="model" i]',
    "[data-blindbox-model-picker]",
  ],
  modelOptionSelectors: [
    '[role="menuitem"]',
    '[role="menuitemradio"]',
    '[role="option"]',
    ".mat-mdc-menu-item",
    "[data-blindbox-model-option]",
  ],
};

export function compileSelectorProfile(cfg: ExternalSelectorConfig): DomSelectorProfile {
  return {
    inputSelector: cfg.inputSelectors.join(", "),
    submitSelector: cfg.submitSelectors.join(", "),
    fileInputSelector: cfg.fileInputSelectors.join(", "),
    dropZoneSelector: cfg.dropZoneSelectors.join(", "),
    streamingIndicatorSelector: cfg.streamingSelectors.join(", "),
    responseContainerSelector: cfg.responseContainerSelectors.join(", "),
    responseItemSelector: cfg.responseItemSelectors.join(", "),
    newChatButtonSelector: cfg.newChatSelectors.join(", "),
    captchaSelector: cfg.captchaSelectors.join(", "),
    sessionExpiredSelector: cfg.sessionExpiredSelectors.join(", "),
    rateLimitSelector: cfg.rateLimitSelectors.join(", "),
    alertBannerSelector: cfg.alertBannerSelectors.join(", "),
    modelPickerSelector: (cfg.modelPickerSelectors ?? DEFAULT_EXTERNAL_SELECTORS.modelPickerSelectors ?? []).join(", "),
    modelOptionSelector: (cfg.modelOptionSelectors ?? DEFAULT_EXTERNAL_SELECTORS.modelOptionSelectors ?? []).join(", "),
  };
}

export const DEFAULT_SELECTOR_PROFILE: DomSelectorProfile =
  compileSelectorProfile(DEFAULT_EXTERNAL_SELECTORS);

export interface AlertCondition {
  reason: AlertReason;
  detail: string;
}

export interface WorkerDomAdapter {
  getInputElement(): HTMLElement | null;
  getSubmitButton(): HTMLButtonElement | null;
  getFileInput(): HTMLInputElement | null;
  getDropZone(): HTMLElement | null;
  getResponseContainer(): HTMLElement;
  isStreaming(): boolean;
  getLatestResponseText(): string;
  clickNewChat(): boolean;
  detectAlertCondition(): AlertCondition | null;
  checkDomHealth(): DomHealthReport;
  getActiveModelName(): string | null;
  selectModel(targetModel: string): Promise<boolean>;
  updateProfile(cfg: ExternalSelectorConfig): void;
}

export class DefaultDomAdapter implements WorkerDomAdapter {
  private profile: DomSelectorProfile;

  constructor(
    private readonly doc: Document = document,
    profile: DomSelectorProfile = DEFAULT_SELECTOR_PROFILE
  ) {
    this.profile = profile;
  }

  public updateProfile(cfg: ExternalSelectorConfig): void {
    this.profile = compileSelectorProfile(cfg);
  }

  public getInputElement(): HTMLElement | null {
    return this.queryFirst<HTMLElement>(this.profile.inputSelector);
  }

  public getSubmitButton(): HTMLButtonElement | null {
    return this.queryFirst<HTMLButtonElement>(this.profile.submitSelector);
  }

  public getFileInput(): HTMLInputElement | null {
    return this.queryFirst<HTMLInputElement>(this.profile.fileInputSelector);
  }

  public getDropZone(): HTMLElement | null {
    return this.queryFirst<HTMLElement>(this.profile.dropZoneSelector);
  }

  public getResponseContainer(): HTMLElement {
    return (
      this.queryFirst<HTMLElement>(this.profile.responseContainerSelector) ??
      this.doc.body
    );
  }

  public isStreaming(): boolean {
    return this.queryFirst(this.profile.streamingIndicatorSelector) !== null;
  }

  public getLatestResponseText(): string {
    const items = this.doc.querySelectorAll<HTMLElement>(this.profile.responseItemSelector);
    if (items.length === 0) {
      return "";
    }
    const last = items[items.length - 1];
    return last.textContent ?? "";
  }

  public clickNewChat(): boolean {
    const btn = this.queryFirst<HTMLElement>(this.profile.newChatButtonSelector);
    if (!btn) return false;
    btn.click();
    return true;
  }

  public getActiveModelName(): string | null {
    const picker = this.queryFirst<HTMLElement>(this.profile.modelPickerSelector);
    if (!picker) return null;
    const raw = (picker.textContent ?? picker.getAttribute("aria-label") ?? "")
      .replace(/\s+/g, " ")
      .trim();
    return raw || null;
  }

  public async selectModel(targetModel: string): Promise<boolean> {
    const cleanTarget = targetModel.trim();
    if (!cleanTarget || cleanTarget.toLowerCase() === "auto") {
      return true;
    }

    const scoreCandidate = (candidate: string): number => {
      const c = candidate.toLowerCase().trim();
      const t = cleanTarget.toLowerCase().trim();
      if (!c) return 0;
      if (c === t) return 100;
      if (c.includes(t)) return 98;

      if (t.includes("neon")) {
        const hasNeon = c.includes("neon");
        if (t.includes("high")) {
          if (hasNeon && c.includes("high")) return 96;
          if (hasNeon && (c.includes("pro") || c.includes("thinking"))) return 85;
          return 0;
        }
        if (t.includes("medium")) {
          return hasNeon && c.includes("medium") ? 96 : 0;
        }
        if (t.includes("low")) {
          return hasNeon && c.includes("low") ? 96 : 0;
        }
        if (hasNeon) return 90;
      }

      if (t.includes("carbon")) {
        return c.includes("carbon") ? 92 : 0;
      }
      if (t.includes("hydrogen")) {
        return c.includes("hydrogen") ? 92 : 0;
      }
      if (t.includes("flash")) {
        return c.includes("flash") || c.includes("nhanh") ? 80 : 0;
      }
      if (t.includes("thinking")) {
        return c.includes("thinking") || c.includes("suy luận") ? 80 : 0;
      }
      if (t.includes("pro")) {
        return c.includes("pro") ? 75 : 0;
      }
      return 0;
    };

    const picker = this.queryFirst<HTMLElement>(this.profile.modelPickerSelector);
    if (!picker) return false;

    const current = (picker.textContent ?? picker.getAttribute("aria-label") ?? "").trim();
    if (current && scoreCandidate(current) >= 75) {
      return true;
    }

    picker.click();
    await new Promise((r) => setTimeout(r, 200));

    const options = this.doc.querySelectorAll<HTMLElement>(this.profile.modelOptionSelector);
    let bestOpt: HTMLElement | null = null;
    let bestScore = 0;
    for (const opt of options) {
      const txt = (opt.textContent ?? opt.getAttribute("aria-label") ?? "").trim();
      const s = scoreCandidate(txt);
      if (s > bestScore) {
        bestScore = s;
        bestOpt = opt;
      }
    }
    if (bestOpt) {
      bestOpt.click();
      await new Promise((r) => setTimeout(r, 150));
      return true;
    }
    return false;
  }

  public checkDomHealth(): DomHealthReport {
    const hasInput = this.getInputElement() !== null;
    const hasSubmitOrStop = this.getSubmitButton() !== null || this.isStreaming();
    const hasResponseContainer =
      this.queryFirst<HTMLElement>(this.profile.responseContainerSelector) !== null;
    const hasFileOrDrop =
      this.getFileInput() !== null || this.getDropZone() !== null || hasInput;
    const hasNewChat = this.queryFirst<HTMLElement>(this.profile.newChatButtonSelector) !== null;

    const checked_anchors: Record<string, boolean> = {
      input: hasInput,
      submit_or_stop: hasSubmitOrStop,
      response_container: hasResponseContainer,
      file_upload_or_paste: hasFileOrDrop,
      new_chat: hasNewChat,
    };

    const missing_anchors: string[] = [];
    for (const [key, ok] of Object.entries(checked_anchors)) {
      // new_chat and submit_or_stop are advisory on fresh empty Gemini chats (Send mounts after text input)
      if (!ok && key !== "new_chat" && key !== "submit_or_stop") {
        missing_anchors.push(key);
      }
    }

    return {
      ok: missing_anchors.length === 0,
      missing_anchors,
      checked_anchors,
    };
  }

  public detectAlertCondition(): AlertCondition | null {
    const captchaEl = this.queryFirst(this.profile.captchaSelector);
    if (captchaEl) {
      return {
        reason: "NEEDS_HUMAN",
        detail: "Human verification / CAPTCHA / Turnstile challenge detected in DOM",
      };
    }

    const sessionEl = this.queryFirst(this.profile.sessionExpiredSelector);
    if (sessionEl) {
      return {
        reason: "SESSION_EXPIRED",
        detail: "Session expired / authentication prompt detected in DOM",
      };
    }

    const rateEl = this.queryFirst(this.profile.rateLimitSelector);
    if (rateEl) {
      return {
        reason: "RATE_LIMITED",
        detail: "Rate limit banner detected in DOM",
      };
    }

    // Only inspect dedicated alert banners/dialogs/overlays — NEVER scan assistant code responses!
    const banners = this.doc.querySelectorAll<HTMLElement>(this.profile.alertBannerSelector);
    for (const banner of banners) {
      const txt = (banner.textContent ?? "").toLowerCase();
      if (txt.includes("verify you are human") || txt.includes("cf-turnstile")) {
        return {
          reason: "NEEDS_HUMAN",
          detail: "Human verification banner detected",
        };
      }
      if (txt.includes("too many requests") || txt.includes("rate limit exceeded")) {
        return {
          reason: "RATE_LIMITED",
          detail: "Rate limit banner detected",
        };
      }
      if (txt.includes("sign in") || txt.includes("đăng nhập") || txt.includes("session expired")) {
        return {
          reason: "SESSION_EXPIRED",
          detail: "Authentication dialog detected",
        };
      }
    }

    return null;
  }

  private queryFirst<T extends Element>(selectorList: string): T | null {
    if (!selectorList.trim()) return null;
    try {
      return this.doc.querySelector<T>(selectorList);
    } catch {
      // Fallback per-selector if one CSS selector isn't supported by an older DOM implementation
      for (const s of selectorList.split(",")) {
        const trimmed = s.trim();
        if (!trimmed) continue;
        try {
          const hit = this.doc.querySelector<T>(trimmed);
          if (hit) return hit;
        } catch {
          // ignore invalid individual selector
        }
      }
      return null;
    }
  }
}
