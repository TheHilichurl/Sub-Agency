import { AlertReason } from "../shared/protocol";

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
}

export const DEFAULT_SELECTOR_PROFILE: DomSelectorProfile = {
  inputSelector:
    'textarea[data-blindbox-input], div[contenteditable="true"][role="textbox"], textarea',
  submitSelector:
    'button[data-blindbox-submit], button[data-testid="send-button"], button[type="submit"]',
  fileInputSelector: 'input[type="file"]',
  dropZoneSelector: '[data-blindbox-dropzone], form, main',
  streamingIndicatorSelector:
    '[data-blindbox-streaming="true"], button[data-testid="stop-button"], button[aria-label*="Stop"]',
  responseContainerSelector: '[data-blindbox-responses], main, body',
  responseItemSelector: '[data-blindbox-message="assistant"], [data-message-author-role="assistant"], .assistant-message',
  newChatButtonSelector: 'button[data-blindbox-new-chat], a[data-testid="create-new-chat-button"]',
  captchaSelector:
    '[data-blindbox-alert="NEEDS_HUMAN"], iframe[src*="challenges.cloudflare.com"], iframe[src*="recaptcha"], .cf-turnstile',
  sessionExpiredSelector: '[data-blindbox-alert="SESSION_EXPIRED"], [data-testid="login-button"]',
  rateLimitSelector: '[data-blindbox-alert="RATE_LIMITED"]',
};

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
}

export class DefaultDomAdapter implements WorkerDomAdapter {
  constructor(
    private readonly doc: Document = document,
    private readonly profile: DomSelectorProfile = DEFAULT_SELECTOR_PROFILE
  ) {}

  public getInputElement(): HTMLElement | null {
    return this.doc.querySelector<HTMLElement>(this.profile.inputSelector);
  }

  public getSubmitButton(): HTMLButtonElement | null {
    return this.doc.querySelector<HTMLButtonElement>(this.profile.submitSelector);
  }

  public getFileInput(): HTMLInputElement | null {
    return this.doc.querySelector<HTMLInputElement>(this.profile.fileInputSelector);
  }

  public getDropZone(): HTMLElement | null {
    return this.doc.querySelector<HTMLElement>(this.profile.dropZoneSelector);
  }

  public getResponseContainer(): HTMLElement {
    return (
      this.doc.querySelector<HTMLElement>(this.profile.responseContainerSelector) ??
      this.doc.body
    );
  }

  public isStreaming(): boolean {
    return this.doc.querySelector(this.profile.streamingIndicatorSelector) !== null;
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
    const btn = this.doc.querySelector<HTMLElement>(this.profile.newChatButtonSelector);
    if (!btn) return false;
    btn.click();
    return true;
  }

  public detectAlertCondition(): AlertCondition | null {
    const captchaEl = this.doc.querySelector(this.profile.captchaSelector);
    if (captchaEl) {
      return {
        reason: "NEEDS_HUMAN",
        detail: "Human verification / CAPTCHA / Turnstile challenge detected in DOM",
      };
    }

    const sessionEl = this.doc.querySelector(this.profile.sessionExpiredSelector);
    if (sessionEl) {
      return {
        reason: "SESSION_EXPIRED",
        detail: "Session expired / authentication prompt detected in DOM",
      };
    }

    const rateEl = this.doc.querySelector(this.profile.rateLimitSelector);
    if (rateEl) {
      return {
        reason: "RATE_LIMITED",
        detail: "Rate limit banner detected in DOM",
      };
    }

    const bodyText = (this.doc.body?.textContent ?? "").toLowerCase();
    if (
      bodyText.includes("verify you are human") ||
      bodyText.includes("cf-turnstile")
    ) {
      return {
        reason: "NEEDS_HUMAN",
        detail: "Human verification text detected",
      };
    }
    if (bodyText.includes("too many requests") || bodyText.includes("rate limit exceeded")) {
      return {
        reason: "RATE_LIMITED",
        detail: "Rate limit text detected",
      };
    }

    return null;
  }
}
