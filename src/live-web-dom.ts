import type { WebProviderId } from "./types";
import { classifyWebFailure, correlatedJsonObjects } from "./web-adapter";

export interface LiveWebDomProfile {
  editorSelectors: readonly string[];
  sendSelectors: readonly string[];
  stopSelectors: readonly string[];
  assistantSelectors: readonly string[];
  userSelectors: readonly string[];
  newChatSelectors: readonly string[];
  fileInputSelectors: readonly string[];
}

export const LIVE_WEB_DOM_PROFILES: Record<WebProviderId, LiveWebDomProfile> = {
  gemini_web: {
    editorSelectors: [
      '[contenteditable="true"][role="textbox"][aria-label*="Gemini" i]',
      '.ql-editor[contenteditable="true"][role="textbox"]'
    ],
    sendSelectors: ['button[aria-label*="Gửi" i]', 'button[aria-label*="Send" i]', 'button.send-button'],
    stopSelectors: ['button[aria-label*="Dừng" i]', 'button[aria-label*="Stop" i]', 'button.stop-button'],
    assistantSelectors: ['model-response'],
    userSelectors: ['user-query'],
    newChatSelectors: ['a[href="/app"]', 'a[href^="/app?"]', 'button[aria-label*="Cuộc trò chuyện mới" i]', 'button[aria-label*="New chat" i]'],
    fileInputSelectors: ['input[type="file"][accept*="image"]', 'input[type="file"]']
  },
  chatgpt_web: {
    editorSelectors: ['#prompt-textarea', '[contenteditable="true"][role="textbox"][data-composer-markdown]', '[contenteditable="true"][role="textbox"][aria-label*="ChatGPT" i]'],
    sendSelectors: ['button[data-testid="send-button"]', 'button[aria-label*="Send" i]', 'button[aria-label*="Gửi" i]'],
    stopSelectors: ['button[data-testid="stop-button"]', 'button[aria-label*="Stop" i]', 'button[aria-label*="Dừng" i]'],
    assistantSelectors: ['[data-message-author-role="assistant"]', '[data-turn="assistant"]'],
    userSelectors: ['[data-message-author-role="user"]', '[data-turn="user"]'],
    newChatSelectors: ['a[data-testid="create-new-chat-button"]', 'a[href="/"]', 'button[aria-label*="New chat" i]', 'button[aria-label*="Trò chuyện mới" i]'],
    fileInputSelectors: ['input[type="file"][accept*="image"]', 'input[type="file"]']
  },
  claude_web: {
    editorSelectors: ['[contenteditable="true"][role="textbox"]', 'div.ProseMirror[contenteditable="true"]', 'textarea[placeholder*="Claude" i]'],
    sendSelectors: ['button[aria-label*="Send" i]', 'button[aria-label*="Gửi" i]', 'button[data-testid="send-button"]'],
    stopSelectors: ['button[aria-label*="Stop" i]', 'button[aria-label*="Dừng" i]', 'button[data-testid*="stop" i]'],
    assistantSelectors: ['[data-testid="assistant-message"]', '[data-message-author-role="assistant"]', '.font-claude-response', '[data-is-streaming]'],
    userSelectors: ['[data-testid="user-message"]', '[data-message-author-role="user"]'],
    newChatSelectors: ['a[href="/new"]', 'button[aria-label*="New chat" i]', 'button[aria-label*="Trò chuyện mới" i]'],
    fileInputSelectors: ['input[type="file"][accept*="image"]', 'input[type="file"]']
  },
  deepseek_web: {
    // DeepSeek currently uses a native textarea. Prefer semantic attributes and
    // stable design-system classes; hashed bundle classes are intentionally avoided.
    editorSelectors: ['textarea[placeholder*="DeepSeek" i]', 'textarea[name="search"][autocomplete="off"]'],
    sendSelectors: ['[role="button"].ds-button--primary.ds-button--filled.ds-button--circle:not(.ds-button--disabled)'],
    stopSelectors: ['[role="button"].ds-button--primary.ds-button--filled.ds-button--circle:not(.ds-button--disabled)'],
    assistantSelectors: ['.ds-message:has(.ds-assistant-message-main-content)', '.ds-assistant-message-main-content'],
    userSelectors: ['.ds-user-message', '.ds-message:has(.ds-collapsible-text):not(:has(.ds-assistant-message-main-content))'],
    // On the current responsive DeepSeek header the new-chat control is the
    // 44px XL icon button with an explicit min-width. The generic M buttons
    // include off-canvas sidebar controls and can silently click the wrong UI.
    newChatSelectors: ['a[aria-label*="New chat" i]', 'button[aria-label*="New chat" i]', '[role="button"].ds-button--xl[style*="min-width"]'],
    fileInputSelectors: ['input[type="file"][accept*="image"]', 'input[type="file"]']
  }
};

function chatGptTurnFromHeading(heading: Element, role: "assistant" | "user"): HTMLElement | undefined {
  const label = (heading.textContent || "").replace(/\s+/g, " ").trim();
  const matches = role === "assistant"
    ? /^(?:chatgpt|assistant)\s*(?:đã nói|said)\s*:?$/i.test(label)
    : /^(?:bạn|you)\s*(?:đã nói|said)\s*:?$/i.test(label);
  if (!matches) return undefined;
  return heading.closest<HTMLElement>('article, [data-testid^="conversation-turn-"], [data-turn]')
    ?? heading.parentElement?.parentElement
    ?? heading.parentElement
    ?? undefined;
}

function chatGptSemanticTurns(role: "assistant" | "user", root: ParentNode): HTMLElement[] {
  const turns: HTMLElement[] = [];
  for (const heading of root.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"], [class*="sr-only"], [class*="visually-hidden"]')) {
    const turn = chatGptTurnFromHeading(heading, role);
    if (turn && !turns.includes(turn)) turns.push(turn);
  }
  return turns;
}

function isUserOrEditor(element: HTMLElement, provider: WebProviderId): boolean {
  return Boolean(element.closest([...LIVE_WEB_DOM_PROFILES[provider].userSelectors, ...LIVE_WEB_DOM_PROFILES[provider].editorSelectors, '[data-message-author-role="user"]', '[data-turn="user"]'].join(",")));
}

export function liveResponseCandidates(element: HTMLElement): string[] {
  const values = new Set<string>();
  for (const node of [element, ...element.querySelectorAll<HTMLElement>('pre, code, [data-raw], [data-raw-json], [data-json], [data-code]')]) {
    for (const attribute of ['data-raw', 'data-raw-json', 'data-json', 'data-code']) {
      const value = node.getAttribute(attribute); if (value) values.add(value.trim());
    }
    const raw = node.textContent?.trim(); if (raw) values.add(raw);
    const rendered = liveResponseText(node); if (rendered) values.add(rendered);
  }
  return [...values];
}

export function findCorrelatedLiveResponse(provider: WebProviderId, requestId: string, questionId: string, root: ParentNode = document): { element: HTMLElement; content: string } | undefined {
  const known = liveAssistantMessages(provider, root);
  // Role-less fallback is limited to response-like markup, never the general page/user composer.
  const fallback = provider === "chatgpt_web" || provider === "deepseek_web" ? [...root.querySelectorAll<HTMLElement>('main [class~="markdown"], main [class*="markdown"], main pre, main code, .ds-assistant-message-main-content, .ds-markdown')] : [];
  const candidates = [...new Set([...known, ...fallback])].filter(element => !isUserOrEditor(element, provider));
  const matched = new Map<string, HTMLElement>();
  for (const element of candidates) {
    for (const text of liveResponseCandidates(element)) {
      if (!text.includes(requestId) || !text.includes(questionId) || !text.includes("selectedOptionIds")) continue;
      for (const content of correlatedJsonObjects(text, requestId, questionId)) if (!matched.has(content)) matched.set(content, element);
    }
  }
  if (matched.size !== 1) return undefined;
  const [content, element] = matched.entries().next().value!;
  return { element, content };
}

export interface LiveProviderNotice { element: HTMLElement; text: string; inline: boolean; }

export function findLiveProviderFailures(provider: WebProviderId, root: ParentNode = document): LiveProviderNotice[] {
  const alerts = [...root.querySelectorAll<HTMLElement>('[role="alert"], [aria-live="assertive"], [data-testid*="error" i]')];
  const visible = (element: HTMLElement) => !element.closest('[hidden], [aria-hidden="true"]') && element.getClientRects().length > 0 && !isUserOrEditor(element, provider);
  const notices: LiveProviderNotice[] = [];
  // Some providers render an error as plain text without a message role or alert.
  // Only consider short, standalone notices, not arbitrary words inside a response.
  const inlinePattern = /^(?:messages? (?:are )?too frequent|requests? (?:are )?too frequent|too many (?:messages|requests)|rate[ -]?limit|sending (?:messages|requests) too (?:fast|quickly)|request frequency|server (?:is )?busy|something went wrong|temporarily unavailable|unable to load|failed to load|daily (?:limit|quota)|quota (?:exceeded|exhausted)|usage limit)/i;
  for (const element of root.querySelectorAll<HTMLElement>('div, p, span, [role="status"]')) {
    if (element.childElementCount || element.closest('pre, code, button, [role="button"], nav, aside') || !visible(element)) continue;
    const text = liveResponseText(element);
    if (text.length <= 260 && inlinePattern.test(text) && classifyWebFailure(text)) notices.push({ element, text, inline: true });
  }
  for (const element of alerts) {
    if (!visible(element)) continue;
    const text = liveResponseText(element);
    if (!classifyWebFailure(text)) continue;
    // Prefer the actual alert container for global blocks; assistant notices are historical after completion.
    const inline = liveAssistantMessages(provider, root).some(message => message.contains(element) || element.contains(message));
    for (let i = notices.length - 1; i >= 0; i--) if (element.contains(notices[i]!.element)) notices.splice(i, 1);
    notices.push({ element, text, inline });
  }
  return notices;
}

function firstVisible<T extends Element>(selectors: readonly string[], root: ParentNode = document): T | undefined {
  for (const selector of selectors) {
    for (const candidate of root.querySelectorAll<T>(selector)) {
      const element = candidate as unknown as HTMLElement;
      if (!element.hidden && element.getAttribute("aria-hidden") !== "true" && element.getClientRects().length) return candidate;
    }
  }
  return undefined;
}

export function findLiveEditor(provider: WebProviderId, root: ParentNode = document): HTMLElement | undefined {
  return firstVisible<HTMLElement>(LIVE_WEB_DOM_PROFILES[provider].editorSelectors, root);
}

export function findLiveSendButton(provider: WebProviderId, root: ParentNode = document): HTMLElement | undefined {
  return firstVisible<HTMLElement>(LIVE_WEB_DOM_PROFILES[provider].sendSelectors, root);
}

export function findLiveStopButton(provider: WebProviderId, root: ParentNode = document): HTMLElement | undefined {
  if (provider === "deepseek_web") {
    const editor = findLiveEditor(provider, root);
    if (editor instanceof HTMLTextAreaElement && editor.value.trim()) return undefined;
    // The shared circle is also the idle Send arrow, including in nonempty chats.
    const candidate = firstVisible<HTMLElement>(LIVE_WEB_DOM_PROFILES[provider].stopSelectors, root);
    if (!candidate || candidate.getAttribute("aria-disabled") === "true") return undefined;
    const label = [candidate.getAttribute("aria-label"), candidate.getAttribute("title"), candidate.getAttribute("data-testid"), candidate.textContent].filter(Boolean).join(" ");
    if (/stop|cancel generation/i.test(label)) return candidate;
    if (/send|submit/i.test(label)) return undefined;
    if (candidate.querySelector("svg rect") || liveAssistantMessages(provider, root).some(message => message.matches('[aria-busy="true"], [data-is-streaming="true"], .streaming') || message.querySelector('[aria-busy="true"], [data-is-streaming="true"], .streaming'))) return candidate;
    return undefined;
  }
  return firstVisible<HTMLElement>(LIVE_WEB_DOM_PROFILES[provider].stopSelectors, root);
}

export function findLiveFileInput(provider: WebProviderId, root: ParentNode = document): HTMLInputElement | undefined {
  for (const selector of LIVE_WEB_DOM_PROFILES[provider].fileInputSelectors) {
    const input = root.querySelector<HTMLInputElement>(selector);
    if (input && !input.disabled) return input;
  }
  return undefined;
}

export function liveAssistantMessages(provider: WebProviderId, root: ParentNode = document): HTMLElement[] {
  const seen = new Set<HTMLElement>();
  const result: HTMLElement[] = [];
  for (const selector of LIVE_WEB_DOM_PROFILES[provider].assistantSelectors) {
    for (const item of root.querySelectorAll<HTMLElement>(selector)) {
      const nestedInKnown = result.some((known) => known.contains(item));
      if (seen.has(item) || nestedInKnown) continue;
      seen.add(item); result.push(item);
    }
  }
  if (provider === "chatgpt_web") {
    for (const item of chatGptSemanticTurns("assistant", root)) {
      if (seen.has(item) || result.some((known) => known.contains(item) || item.contains(known))) continue;
      seen.add(item); result.push(item);
    }
  }
  return result;
}

export function liveUserMessageCount(provider: WebProviderId, root: ParentNode = document): number {
  const selectors = LIVE_WEB_DOM_PROFILES[provider].userSelectors.join(",");
  const explicit = selectors ? [...root.querySelectorAll<HTMLElement>(selectors)] : [];
  if (provider !== "chatgpt_web") return explicit.length;
  const semantic = chatGptSemanticTurns("user", root);
  const unique = [...explicit];
  for (const item of semantic) {
    if (!unique.some((known) => known === item || known.contains(item) || item.contains(known))) unique.push(item);
  }
  return unique.length;
}

export function liveResponseText(element: HTMLElement): string {
  return (element.innerText || element.textContent || "").replace(/\u00a0/g, " ").trim();
}

export function isLiveGenerating(provider: WebProviderId, response?: HTMLElement, root: ParentNode = document): boolean {
  if (findLiveStopButton(provider, root)) return true;
  if (response?.matches('[aria-busy="true"], [data-is-streaming="true"], .streaming')) return true;
  return Boolean(response?.querySelector('[aria-busy="true"], [data-is-streaming="true"], .streaming'));
}

export function findNewChatControl(provider: WebProviderId, root: ParentNode = document): HTMLElement | undefined {
  const profile = LIVE_WEB_DOM_PROFILES[provider];
  for (const selector of profile.newChatSelectors) {
    const matches = [...root.querySelectorAll<HTMLElement>(selector)];
    if (provider === "deepseek_web" && matches.length) return matches[0];
    const named = matches.find((item) => /new chat|trò chuyện mới|đoạn chat mới/i.test([item.getAttribute("aria-label"), item.getAttribute("title"), item.textContent].filter(Boolean).join(" ")));
    if (named) return named;
    if (matches.length === 1 && (selector.includes('href="/"') || selector.includes('href="/app"') || selector.includes('href="/new"'))) return matches[0];
  }
  return undefined;
}

