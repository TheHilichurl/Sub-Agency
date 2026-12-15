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
    return extractResponsePreservingCode(last);
  }

  public clickNewChat(): boolean {
    const btn = this.queryFirst<HTMLElement>(this.profile.newChatButtonSelector);
    if (!btn) return false;
    btn.click();
    return true;
  }

  private findModelPickerButton(): HTMLElement | null {
    const direct = this.queryFirst<HTMLElement>(this.profile.modelPickerSelector);
    if (direct) return direct;

    // Fallback: scan visible Gemini 4 mode/model pill buttons near composer or header
    const candidates = this.doc.querySelectorAll<HTMLElement>(
      'button[aria-haspopup="menu"], bard-mode-switcher button, .input-area-container button, header button'
    );
    for (const btn of candidates) {
      const txt = (btn.textContent ?? btn.getAttribute("aria-label") ?? "")
        .replace(/\s+/g, " ")
        .trim();
      if (
        txt.length > 0 &&
        txt.length <= 64 &&
        /^(auto|everyday help|deeper analysis|4?\s*hydrogen|4?\s*neon|fast|pro|thinking|2\.5)/i.test(
          txt
        )
      ) {
        return btn;
      }
    }
    return null;
  }

  private findMenuOptionItems(): HTMLElement[] {
    const selectors = [
      this.profile.modelOptionSelector,
      '.cdk-overlay-container [role="menuitem"]',
      '.cdk-overlay-container [role="menuitemradio"]',
      '.cdk-overlay-container [role="option"]',
      ".cdk-overlay-container button",
      ".cdk-overlay-container .mat-mdc-menu-item",
    ]
      .filter((s) => s.trim().length > 0)
      .join(", ");
    const seen = new Set<HTMLElement>();
    const out: HTMLElement[] = [];
    for (const el of this.doc.querySelectorAll<HTMLElement>(selectors)) {
      if (!seen.has(el)) {
        seen.add(el);
        out.push(el);
      }
    }
    return out;
  }

  public getActiveModelName(): string | null {
    const picker = this.findModelPickerButton();
    if (!picker) return null;
    const raw = (picker.textContent ?? picker.getAttribute("aria-label") ?? "")
      .replace(/\s+/g, " ")
      .trim();
    return raw || null;
  }

  public async selectModel(targetModel: string): Promise<boolean> {
    const cleanTarget = targetModel.trim();
    if (!cleanTarget) {
      return true;
    }

    const t = cleanTarget.toLowerCase();
    let baseKind: "auto" | "hydrogen" | "neon" | "carbon" | "flash" | "thinking" | "pro" | "raw" =
      "raw";
    let effort: "low" | "medium" | "high" | null = null;

    if (t === "auto") {
      baseKind = "auto";
    } else if (t.includes("hydrogen") || t.includes("everyday")) {
      baseKind = "hydrogen";
    } else if (t.includes("neon") || t.includes("deeper")) {
      baseKind = "neon";
      if (t.includes("high")) effort = "high";
      else if (t.includes("medium")) effort = "medium";
      else if (t.includes("low")) effort = "low";
    } else if (t.includes("carbon")) {
      baseKind = "carbon";
    } else if (t.includes("flash")) {
      baseKind = "flash";
    } else if (t.includes("thinking")) {
      baseKind = "thinking";
    } else if (t.includes("pro")) {
      baseKind = "pro";
    }

    const scoreBaseCandidate = (candidate: string): number => {
      const c = candidate.toLowerCase().replace(/\s+/g, " ").trim();
      if (!c || c.includes("thinking level") || c.includes("mức độ")) return 0;
      if (c === t) return 100;
      if (baseKind === "auto") {
        if (c === "auto" || (c.includes("auto") && c.includes("adapts"))) return 98;
        return 0;
      }
      if (baseKind === "hydrogen") {
        if (c.includes("hydrogen") || c.includes("everyday help")) return 96;
        return 0;
      }
      if (baseKind === "neon") {
        if (effort && c.includes("neon")) {
          if (c.includes(effort)) return 98;
          if (c.includes("low") || c.includes("medium") || c.includes("high")) return 70;
          return 94;
        }
        if (c.includes("4 neon") || c.includes("deeper analysis") || c.includes("neon")) return 94;
        return 0;
      }
      if (baseKind === "carbon") return c.includes("carbon") ? 92 : 0;
      if (baseKind === "flash") return c.includes("flash") || c.includes("nhanh") ? 85 : 0;
      if (baseKind === "thinking") return c.includes("thinking") || c.includes("suy luận") ? 85 : 0;
      if (baseKind === "pro") return c.includes("pro") ? 80 : 0;
      return c.includes(t) ? 90 : 0;
    };

    const scoreEffortCandidate = (
      candidate: string,
      level: "low" | "medium" | "high"
    ): number => {
      const c = candidate.toLowerCase().replace(/\s+/g, " ").trim();
      if (!c || c.includes("thinking level")) return 0;
      if (level === "low") {
        return c.startsWith("low") || c.includes("fast and efficient") ? 98 : c.includes("low") ? 85 : 0;
      }
      if (level === "medium") {
        return c.startsWith("medium") || c.includes("balanced depth") ? 98 : c.includes("medium") ? 85 : 0;
      }
      return c.startsWith("high") || c.includes("extra thorough") ? 98 : c.includes("high") ? 85 : 0;
    };

    const picker = this.findModelPickerButton();
    if (!picker) return false;

    const current = (picker.textContent ?? picker.getAttribute("aria-label") ?? "").trim();
    const alreadyExactBase = current && scoreBaseCandidate(current) >= 94;

    if (!alreadyExactBase) {
      picker.click();
      await new Promise((r) => setTimeout(r, 240));
      const options = this.findMenuOptionItems();
      let bestOpt: HTMLElement | null = null;
      let bestScore = 0;
      for (const opt of options) {
        const txt = (opt.textContent ?? opt.getAttribute("aria-label") ?? "").trim();
        const s = scoreBaseCandidate(txt);
        if (s > bestScore) {
          bestScore = s;
          bestOpt = opt;
        }
      }
      if (!bestOpt) {
        return false;
      }
      bestOpt.click();
      await new Promise((r) => setTimeout(r, 220));
    }

    // Step 2: Select Thinking level (Low / Medium / High) if requested
    if (effort) {
      let menuItems = this.findMenuOptionItems();
      let thinkingItem = menuItems.find((el) => {
        const txt = (el.textContent ?? el.getAttribute("aria-label") ?? "").toLowerCase();
        return txt.includes("thinking level") || txt.includes("mức độ tư duy") || txt.includes("mức độ suy nghĩ");
      });

      if (!thinkingItem) {
        // Re-open the mode menu (some versions close menu on model click)
        const p2 = this.findModelPickerButton() ?? picker;
        p2.click();
        await new Promise((r) => setTimeout(r, 240));
        menuItems = this.findMenuOptionItems();
        thinkingItem = menuItems.find((el) => {
          const txt = (el.textContent ?? el.getAttribute("aria-label") ?? "").toLowerCase();
          return txt.includes("thinking level") || txt.includes("mức độ tư duy") || txt.includes("mức độ suy nghĩ");
        });
      }

      if (thinkingItem) {
        // Check if submenu level is not already shown inside items
        let effortOpt = this.findBestEffortOption(this.findMenuOptionItems(), effort, scoreEffortCandidate);
        if (!effortOpt) {
          thinkingItem.click();
          await new Promise((r) => setTimeout(r, 220));
          effortOpt = this.findBestEffortOption(this.findMenuOptionItems(), effort, scoreEffortCandidate);
        }
        if (effortOpt) {
          effortOpt.click();
          await new Promise((r) => setTimeout(r, 150));
          return true;
        }
      }
    }

    return true;
  }

  private findBestEffortOption(
    options: HTMLElement[],
    effort: "low" | "medium" | "high",
    scorer: (c: string, lvl: "low" | "medium" | "high") => number
  ): HTMLElement | null {
    let best: HTMLElement | null = null;
    let bestScore = 0;
    for (const opt of options) {
      const txt = (opt.textContent ?? opt.getAttribute("aria-label") ?? "").trim();
      const s = scorer(txt, effort);
      if (s > bestScore) {
        bestScore = s;
        best = opt;
      }
    }
    return best;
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

export function extractResponsePreservingCode(root: HTMLElement): string {
  const TEXT_NODE = 3;
  const ELEMENT_NODE = 1;
  const BLOCK_TAGS = new Set([
    "P",
    "DIV",
    "LI",
    "UL",
    "OL",
    "H1",
    "H2",
    "H3",
    "H4",
    "H5",
    "H6",
    "BLOCKQUOTE",
    "SECTION",
    "ARTICLE",
  ]);

  let out = "";
  const walk = (node: Node): void => {
    if (node.nodeType === TEXT_NODE) {
      out += node.textContent ?? "";
      return;
    }
    if (node.nodeType !== ELEMENT_NODE) return;

    const el = node as HTMLElement;
    const tag = el.tagName?.toUpperCase() ?? "";

    if (tag === "BR") {
      out += "\n";
      return;
    }

    if (tag === "PRE") {
      const codeEl = el.querySelector("code");
      const rawCode = (codeEl ? codeEl.textContent : el.textContent) ?? "";
      if (!out.endsWith("\n") && out.length > 0) out += "\n";
      out += rawCode;
      if (!out.endsWith("\n")) out += "\n";
      return;
    }

    const isBlock = BLOCK_TAGS.has(tag);
    if (isBlock && out.length > 0 && !out.endsWith("\n")) {
      out += "\n";
    }
    for (const child of Array.from(el.childNodes)) {
      walk(child);
    }
    if (isBlock && !out.endsWith("\n")) {
      out += "\n";
    }
  };

  walk(root);
  return out.trim();
}
