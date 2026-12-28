import { beforeEach, describe, expect, it, vi } from "vitest";
import type { QuestionSnapshot, QuizTarget, RuntimeMessage } from "../src/types";
import { reserveUsage as importReserve, updateReservationStatus } from "../src/run-budget";
import { makeMemoryEntry } from "../src/answer-memory";

function area() {
  let data: Record<string, unknown> = {};
  return {
    get: vi.fn(async (keys: string | string[]) => Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map((key) => [key, data[key]]))),
    set: vi.fn(async (value: Record<string, unknown>) => { data = { ...data, ...value }; }),
    remove: vi.fn(async (key: string) => { delete data[key]; }),
    clear: vi.fn(async () => { data = {}; }),
    getBytesInUse: vi.fn(async () => JSON.stringify(data).length),
    setAccessLevel: vi.fn(async () => undefined)
  };
}
const pageUrl = "https://tnu.aum.edu.vn/mod/quiz/attempt.php?attempt=11&cmid=123";
const target: QuizTarget = { id: "1:123", url: "https://tnu.aum.edu.vn/mod/quiz/view.php?id=123", courseId: "1", courseName: "Môn", category: "", week: "1", name: "Bài", assessmentKind: "practice", source: "auto" };
const question: QuestionSnapshot = { id: "q1", number: "1", type: "single", prompt: "2+2?", images: [], options: [{ id: "option_0", label: "3", selected: false }, { id: "option_1", label: "4", selected: false }] };
const ui = { id: "test", url: "chrome-extension://test/sidepanel.html" } as Browser.runtime.MessageSender;
const tnu = { url: pageUrl, tab: { id: 7 } } as Browser.runtime.MessageSender;
let local: ReturnType<typeof area>;
let session: ReturnType<typeof area>;
let requests: string[];
let delayedResponse: Promise<Response> | undefined;
let generateStarted: (() => void) | undefined;
let lastExternalPrompt = "";
let dispatch: typeof import("../entrypoints/background").dispatchMessage;
let getRun: typeof import("../src/storage").getRun;
let getSettings: typeof import("../src/storage").getSettings;
let mutateRun: typeof import("../src/storage").mutateRun;

beforeEach(async () => {
  vi.resetModules();
  local = area(); session = area(); requests = []; delayedResponse = undefined; generateStarted = undefined; lastExternalPrompt = "";
  vi.stubGlobal("defineBackground", (fn: unknown) => fn);
  vi.stubGlobal("browser", {
    runtime: { id: "test", getURL: (path: string) => `chrome-extension://test/${path.startsWith("/") ? path.slice(1) : path}` },
    storage: { local, session },
    tabs: { get: vi.fn(async () => ({ id: 7, url: pageUrl })), query: vi.fn(async () => [{ id: 7, url: pageUrl }]), sendMessage: vi.fn(async () => ({ ok: true })), update: vi.fn(async () => undefined) }
  });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input); requests.push(url);
    if (url.startsWith("https://api.openai.com/") || url.startsWith("https://api.anthropic.com/")) {
      const anthropic = url.includes("anthropic.com");
      if (url.includes("/models")) return new Response(JSON.stringify({ data: [{ id: anthropic ? "claude-model" : "openai-model" }], has_more: false }));
      const body = JSON.parse(String(init?.body));
      const prompt = anthropic ? body.messages[0].content[0].text : body.input[0].content[0].text;
      lastExternalPrompt = prompt;
      generateStarted?.();
      if (delayedResponse) return delayedResponse;
      const requestId = prompt.match(/Mã yêu cầu: ([\w-]+)/)[1];
      const questionId = prompt.match(/Câu hỏi ID: ([\w-]+)/)[1];
      const value = JSON.stringify({ requestId, questionId, selectedOptionIds: ["option_1"], confidence: 0.9, reason: "4", needsHumanReview: false });
      return new Response(JSON.stringify(anthropic ? { stop_reason: "end_turn", usage: { input_tokens: 12, output_tokens: 8 }, content: [{ type: "text", text: value }] } : { status: "completed", usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 }, output: [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: value }] }] }));
    }
    if (url.includes(":generateContent")) {
      generateStarted?.();
      if (delayedResponse) return delayedResponse;
      return new Response(JSON.stringify({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify({ selectedOptionIds: ["option_1"], confidence: 0.9, reason: "4", needsHumanReview: false }) }] } }], usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 5, totalTokenCount: 17 } }), { status: 200 });
    }
    return new Response(JSON.stringify({ models: ["a", "b"].map((id) => ({ name: `models/gemini-${id}`, supportedGenerationMethods: ["generateContent"] })) }), { status: 200 });
  }));
  ({ dispatchMessage: dispatch } = await import("../entrypoints/background"));
  ({ getRun, getSettings, mutateRun } = await import("../src/storage"));
});

const call = (message: RuntimeMessage, sender = ui) => dispatch(message, sender);
async function setKey(provider: "gemini_api" | "openai_api" | "anthropic_api", value: string) {
  const { token } = (await call({ type: "BEGIN_CREDENTIAL_CHANGE", provider })).data as { token: string };
  const key = provider === "gemini_api" ? "geminiApiKey" : provider === "openai_api" ? "openaiApiKey" : "anthropicApiKey";
  await local.set({ [key]: value });
  await call({ type: "COMPLETE_CREDENTIAL_CHANGE", provider, token });
}
function mockWebAnswers(replies: Array<(request: import("../src/web-adapter").AIRequest) => string | Error>, provider: import("../src/types").WebProviderId = "chatgpt_web") {
  const tnuTab = { id: 7, windowId: 1, url: pageUrl };
  const aiTab = { id: 8, windowId: 2, url: { chatgpt_web: "https://chatgpt.com/", gemini_web: "https://gemini.google.com/", claude_web: "https://claude.ai/", deepseek_web: "https://chat.deepseek.com/" }[provider] };
  let conversation = 0;
  let responseId = "";
  let current: import("../src/web-adapter").AIRequest;
  const sent: string[] = [];
  Object.assign(browser.tabs, {
    query: vi.fn(async () => [tnuTab, aiTab]),
    get: vi.fn(async (id: number) => id === 8 ? aiTab : tnuTab),
    sendMessage: vi.fn(async (id: number, message: { type: string; request?: import("../src/web-adapter").AIRequest; requestId?: string }) => {
      if (id !== 8) return { ok: true };
      if (message.type === "WEB_LIVE_STATUS") return { ok: true, status: { providerId: provider, state: "ready", canAutomate: true, supportsImages: true, message: "ready" }, conversationIdentity: "chat-" + conversation, latestResponseIdentity: responseId };
      if (message.type === "WEB_LIVE_NEW_CONVERSATION") { conversation++; responseId = ""; return { ok: true }; }
      if (message.type === "WEB_LIVE_PREPARE") { current = message.request!; return { ok: true }; }
      if (message.type === "WEB_LIVE_SUBMIT") { sent.push(message.requestId!); return { ok: true, dispatched: true }; }
      if (message.type === "WEB_LIVE_WAIT") {
        const content = replies.shift()?.(current);
        if (content instanceof Error) throw content;
        responseId = "response-" + sent.length;
        return { ok: true, response: { requestId: current.requestId, questionId: current.questionId, executionEpoch: current.executionEpoch, conversationIdentity: current.conversationIdentity, responseIdentity: responseId, role: "assistant", complete: true, content } };
      }
      return { ok: true };
    })
  });
  return { sent, conversation: () => conversation };
}

function validWebReply(request: import("../src/web-adapter").AIRequest): string {
  return JSON.stringify({ requestId: request.requestId, questionId: request.questionId, selectedOptionIds: ["option_1"], confidence: .97, reason: "ok", needsHumanReview: false });
}

const start = () => call({ type: "START_RUN", target, mode: "from_current", memorySourceQuizKeys: [], reviewEveryAnswer: false, knowledgeMaterialIds: [], tnuTabId: 7 });
const setPending = async (runId: string, executionEpoch: string, decision: import("../src/types").AnswerDecision) => call({ type: "UPDATE_RUN", runId, executionEpoch, patch: { status: "awaiting_user", currentQuestionSnapshot: question, pendingDecision: { question, decision } } }, tnu);

describe("provider switching through background and storage", () => {
  it("persists SCORM controls and restores the latest frame status", async () => {
    await call({ type: "SCORM_CONTROL", settings: { scormEnabled: true, scormPlaybackRate: 8, scormAutoNext: true, scormNextDelayMs: 750, scormPauseOnInteraction: true } });
    expect(await getSettings()).toMatchObject({ scormEnabled: true, scormPlaybackRate: 8, scormAutoNext: true, scormNextDelayMs: 750 });
    const frameUrl = "https://tnu.aum.edu.vn/pluginfile.php/1/mod_scorm/content/1/res/index.html";
    await call({ type: "SCORM_STATUS_UPDATE", status: { frameUrl, detected: true, enabled: true, state: "playing", playbackRate: 8, mediaKind: "audio", currentTime: 2, duration: 20, message: "Đang phát ở 8×.", updatedAt: new Date().toISOString() } }, { url: frameUrl, tab: { id: 7 } } as Browser.runtime.MessageSender);
    const state = await call({ type: "GET_STATE" });
    expect((state.data as import("../src/types").AppState).scormStatus).toMatchObject({ tabId: 7, state: "playing", playbackRate: 8 });
  });
  it.each([10, 15, 20, 30, 40, 50])("persists and forwards the selected %sx SCORM rate", async (rate) => {
    const settings = { scormEnabled: true, scormPlaybackRate: rate, scormAutoNext: true, scormNextDelayMs: 750, scormPauseOnInteraction: true };
    expect(await call({ type: "SCORM_CONTROL", settings })).toMatchObject({ ok: true, data: { ...settings, frameAcknowledged: true } });
    expect(await getSettings()).toMatchObject(settings);
    expect(browser.tabs.sendMessage).toHaveBeenCalledWith(7, { type: "SCORM_APPLY_SETTINGS", settings });
  });
  it("reports waiting for a lecture frame without discarding the saved settings", async () => {
    vi.mocked(browser.tabs.sendMessage).mockRejectedValueOnce(new Error("No receiving end"));
    const settings = { scormEnabled: true, scormPlaybackRate: 15, scormAutoNext: true, scormNextDelayMs: 750, scormPauseOnInteraction: true };
    expect(await call({ type: "SCORM_CONTROL", settings })).toMatchObject({ ok: true, data: { ...settings, frameAcknowledged: false } });
    expect(await getSettings()).toMatchObject(settings);
  });
  it("reports waiting when no lecture tab is open", async () => {
    vi.mocked(browser.tabs.query as (query: { url: string }) => Promise<Browser.tabs.Tab[]>).mockResolvedValueOnce([]);
    const settings = { scormEnabled: true, scormPlaybackRate: 10, scormAutoNext: false, scormNextDelayMs: 750, scormPauseOnInteraction: true };
    expect(await call({ type: "SCORM_CONTROL", settings })).toMatchObject({ ok: true, data: { ...settings, frameAcknowledged: false } });
    expect(browser.tabs.sendMessage).not.toHaveBeenCalled();
  });
  it("retries a malformed completed Web response in a verified fresh chat outside full-score mode", async () => {
    const web = mockWebAnswers([() => "Tree: malformed", validWebReply]);
    await call({ type: "SWITCH_PROVIDER", provider: "chatgpt_web" });
    await start();
    const run = (await getRun())!;
    expect(run.practiceAutomation).toBeUndefined();
    const result = await call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question }, tnu);
    expect(result.data).toMatchObject({ selectedOptionIds: ["option_1"], executionRequestId: web.sent[0] });
    expect(web.sent).toHaveLength(2);
    expect(new Set(web.sent).size).toBe(2);
    expect(web.conversation()).toBe(2);
    expect((await getRun())?.activeExecution?.status).toBe("completed");
  });
  it.each([false, true])("retries past five failures with no attempt cap (independent=%s)", async independent => {
    const malformed = Array.from({ length: 7 }, () => () => "malformed JSON");
    const web = mockWebAnswers([...(independent ? [validWebReply] : []), ...malformed, validWebReply]);
    await call({ type: "SWITCH_PROVIDER", provider: "chatgpt_web" });
    // An old persisted limit must not affect the new policy.
    await call({ type: "SAVE_SETTINGS", settings: { ...await getSettings(), practiceFullScoreEnabled: !independent, ...{ webAutoRetryCount: 0 } } });
    await start();
    const run = (await getRun())!;
    if (independent) {
      const answer = await call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question }, tnu);
      await setPending(run.id, run.executionEpoch!, answer.data as import("../src/types").AnswerDecision);
    }
    vi.useFakeTimers();
    try {
      const result = independent ? call({ type: "VERIFY_QUESTION" }) : call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question }, tnu);
      await vi.waitFor(async () => expect((await getRun())?.message).toContain("1 sau"));
      await vi.advanceTimersByTimeAsync(60_000);
      expect((await result).data).toMatchObject({ selectedOptionIds: ["option_1"], ...(independent ? { verification: { status: "agreed" } } : {}) });
      expect(web.sent).toHaveLength(independent ? 9 : 8);
      expect(new Set(web.sent).size).toBe(web.sent.length);
      expect(web.conversation()).toBe(independent ? 9 : 8);
    } finally { vi.useRealTimers(); }
  });
  it("stops an unlimited retry loop during a long provider cooldown", async () => {
    const web = mockWebAnswers([validWebReply, () => "Rate limit. Try again in 10 minutes.", validWebReply]);
    await call({ type: "SWITCH_PROVIDER", provider: "chatgpt_web" });
    await start();
    const run = (await getRun())!;
    const answer = await call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question }, tnu);
    await setPending(run.id, run.executionEpoch!, answer.data as import("../src/types").AnswerDecision);
    vi.useFakeTimers();
    try {
      const result = call({ type: "VERIFY_QUESTION" });
      const rejection = expect(result).rejects.toThrow();
      await vi.waitFor(async () => expect((await getRun())?.message).toContain("600"));
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await getRun())?.message).toContain("570");
      expect(web.sent).toHaveLength(2);
      await call({ type: "STOP_RUN" });
      await rejection;
      await vi.advanceTimersByTimeAsync(600_000);
      expect(web.sent).toHaveLength(2);
      expect(web.conversation()).toBe(2);
      expect((await getRun())?.status).toBe("paused");
      expect((await getRun())?.webUnknownRequestId).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });
  it("honors a provider cooldown longer than the former two-minute cap", async () => {
    const web = mockWebAnswers([() => "Rate limit. Try again in 10 minutes.", validWebReply]);
    await call({ type: "SWITCH_PROVIDER", provider: "chatgpt_web" });
    await start();
    const run = (await getRun())!;
    vi.useFakeTimers();
    try {
      const result = call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question }, tnu);
      await vi.waitFor(async () => expect((await getRun())?.message).toContain("600"));
      await vi.advanceTimersByTimeAsync(599_000);
      expect(web.sent).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect((await result).data).toMatchObject({ selectedOptionIds: ["option_1"] });
      expect(web.sent).toHaveLength(2);
      expect(web.conversation()).toBe(1);
    } finally { vi.useRealTimers(); }
  });
  it.each([
    { label: "from_start", mode: "from_start", kind: "practice", dryRunLimit: undefined, full: false, batch: false },
    { label: "dry run", mode: "from_current", kind: "practice", dryRunLimit: 1, full: false, batch: false },
    { label: "graded", mode: "from_current", kind: "graded", dryRunLimit: undefined, full: false, batch: false },
    { label: "full score", mode: "from_start", kind: "practice", dryRunLimit: undefined, full: true, batch: false },
    { label: "batch", mode: "from_start", kind: "practice", dryRunLimit: undefined, full: true, batch: true }
  ] as const)("retries on $label without changing the run mode", async ({ mode, kind, dryRunLimit, full, batch }) => {
    const web = mockWebAnswers([() => "malformed JSON", validWebReply]);
    await call({ type: "SWITCH_PROVIDER", provider: "chatgpt_web" });
    await call({ type: "SAVE_SETTINGS", settings: { ...await getSettings(), practiceFullScoreEnabled: full } });
    const selected = { ...target, assessmentKind: kind };
    await call({ type: "START_RUN", target: selected, mode, memorySourceQuizKeys: [], reviewEveryAnswer: kind === "graded", knowledgeMaterialIds: [], tnuTabId: 7, dryRunLimit,
      ...(batch ? { batchTargets: [selected, { ...selected, id: "1:124", url: "https://tnu.aum.edu.vn/mod/quiz/view.php?id=124" }] } : {}) });
    const run = (await getRun())!;
    vi.useFakeTimers();
    try {
      const result = call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question }, tnu);
      await vi.waitFor(async () => expect((await getRun())?.message).toContain("1 sau"));
      await vi.advanceTimersByTimeAsync(1000);
      expect((await result).data).toMatchObject({ selectedOptionIds: ["option_1"], executionRequestId: web.sent[0] });
      expect(web.sent).toHaveLength(2);
      expect(web.conversation()).toBe(2);
      expect(await getRun()).toMatchObject({ mode, target: selected, activeExecution: { status: "completed" } });
    } finally { vi.useRealTimers(); }
  });
  it.each(["chatgpt_web", "gemini_web", "claude_web", "deepseek_web"] as const)("retries independent verification on %s with a fresh chat and request ID", async (provider) => {
    const web = mockWebAnswers([validWebReply, () => "broken tree", validWebReply], provider);
    await call({ type: "SWITCH_PROVIDER", provider });
    await start();
    const run = (await getRun())!;
    const answer = await call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question }, tnu);
    await setPending(run.id, run.executionEpoch!, answer.data as import("../src/types").AnswerDecision);
    const verified = await call({ type: "VERIFY_QUESTION" });
    expect(verified.data).toMatchObject({ selectedOptionIds: ["option_1"], verification: { status: "agreed" }, executionRequestId: web.sent[1] });
    expect(new Set(web.sent).size).toBe(3);
    expect(web.conversation()).toBe(3);
    expect(await getRun()).toMatchObject({ status: "awaiting_user", activeExecution: { status: "completed" }, webCompletedCount: 1 });
  });
  it("does not leave a failed verification stuck in waiting; allows the next verification", async () => {
    const web = mockWebAnswers([validWebReply, () => "Daily quota exhausted. Upgrade your plan.", validWebReply]);
    await call({ type: "SWITCH_PROVIDER", provider: "chatgpt_web" });
    await start();
    const run = (await getRun())!;
    const answer = await call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question }, tnu);
    await setPending(run.id, run.executionEpoch!, answer.data as import("../src/types").AnswerDecision);
    await expect(call({ type: "VERIFY_QUESTION" })).rejects.toThrow(/quota/);
    expect(await getRun()).toMatchObject({ status: "awaiting_user", pendingDecision: { decision: answer.data } });
    expect((await getRun())?.activeExecution).toBeUndefined();
    expect(web.sent).toHaveLength(2);
    expect((await call({ type: "VERIFY_QUESTION" })).data).toMatchObject({ verification: { status: "agreed" } });
  });
  it("waits before retrying an independent verification rate limit", async () => {
    const web = mockWebAnswers([validWebReply, () => "Too many requests. Try again in 45 seconds.", validWebReply]);
    await call({ type: "SWITCH_PROVIDER", provider: "chatgpt_web" });
    await start();
    const run = (await getRun())!;
    const answer = await call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question }, tnu);
    await setPending(run.id, run.executionEpoch!, answer.data as import("../src/types").AnswerDecision);
    vi.useFakeTimers();
    try {
      const result = call({ type: "VERIFY_QUESTION" });
      await vi.waitFor(async () => expect((await getRun())?.message).toContain("45"));
      expect(web.sent).toHaveLength(2);
      expect(web.conversation()).toBe(2);
      await vi.advanceTimersByTimeAsync(45_000);
      expect((await result).data).toMatchObject({ verification: { status: "agreed" } });
      expect(web.conversation()).toBe(2);
      expect(new Set(web.sent).size).toBe(3);
    } finally { vi.useRealTimers(); }
  });
  it.each([false, true])("rotates an unknown request after recovery fails (independent=%s)", async independent => {
    const web = mockWebAnswers([...(independent ? [validWebReply] : []), () => new Error("transport timeout"), validWebReply]);
    await call({ type: "SWITCH_PROVIDER", provider: "chatgpt_web" });
    await start();
    const run = (await getRun())!;
    if (independent) {
      const answer = await call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question }, tnu);
      await setPending(run.id, run.executionEpoch!, answer.data as import("../src/types").AnswerDecision);
    }
    vi.useFakeTimers();
    try {
      const result = independent ? call({ type: "VERIFY_QUESTION" }) : call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question }, tnu);
      await vi.waitFor(async () => expect((await getRun())?.message).toContain("1 sau"));
      await vi.advanceTimersByTimeAsync(1000);
      expect((await result).data).toMatchObject({ selectedOptionIds: ["option_1"], ...(independent ? { verification: { status: "agreed" } } : {}) });
      expect(web.sent).toHaveLength(independent ? 3 : 2);
      expect(new Set(web.sent).size).toBe(web.sent.length);
      expect(web.conversation()).toBe(independent ? 3 : 2);
      expect((await getRun())?.activeExecution?.status).toBe("completed");
      expect((await getRun())?.webUnknownRequestId).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });
  it("uses a correlated recovered answer without sending again", async () => {
    const web = mockWebAnswers([() => new Error("transport timeout")]);
    const bridge = vi.mocked(browser.tabs.sendMessage).getMockImplementation()!;
    let old: import("../src/web-adapter").AIRequest;
    vi.mocked(browser.tabs.sendMessage).mockImplementation(async (id, message) => {
      const req = message as { type: string; request?: import("../src/web-adapter").AIRequest };
      if (req.type === "WEB_LIVE_PREPARE") old = req.request!;
      if (req.type === "WEB_LIVE_RECOVER") return { ok: true, response: { ...old, responseIdentity: "late-valid", role: "assistant", complete: true, content: validWebReply(old) } };
      return Reflect.apply(bridge, browser.tabs, [id, message]);
    });
    await call({ type: "SWITCH_PROVIDER", provider: "chatgpt_web" });
    await start();
    const run = (await getRun())!;
    expect((await call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question }, tnu)).data).toMatchObject({ selectedOptionIds: ["option_1"], executionRequestId: web.sent[0] });
    expect(web.sent).toHaveLength(1);
    expect(web.conversation()).toBe(1);
  });
  it("retries unverified new chat creation and preparation without submitting prematurely", async () => {
    const web = mockWebAnswers([() => new Error("timeout"), validWebReply]);
    const bridge = vi.mocked(browser.tabs.sendMessage).getMockImplementation()!;
    let failChat = true, failInput = true;
    vi.mocked(browser.tabs.sendMessage).mockImplementation(async (id, message) => {
      const type = (message as { type: string }).type;
      if (web.sent.length && type === "WEB_LIVE_NEW_CONVERSATION" && failChat) { failChat = false; return { ok: true }; }
      if (web.sent.length && type === "WEB_LIVE_PREPARE" && failInput) { failInput = false; return { ok: false, error: "editor temporarily unavailable" }; }
      return Reflect.apply(bridge, browser.tabs, [id, message]);
    });
    await call({ type: "SWITCH_PROVIDER", provider: "chatgpt_web" });
    await start();
    const run = (await getRun())!;
    vi.useFakeTimers();
    try {
      const result = call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question }, tnu);
      await vi.waitFor(async () => expect((await getRun())?.message).toContain("1 sau"));
      await vi.advanceTimersByTimeAsync(20_000);
      expect((await result).data).toMatchObject({ selectedOptionIds: ["option_1"] });
      expect(web.sent).toHaveLength(2);
      expect(web.conversation()).toBe(3);
    } finally { vi.useRealTimers(); }
  });
  it("stops during timeout recovery without opening a new conversation", async () => {
    const web = mockWebAnswers([() => new Error("timeout"), validWebReply]);
    const bridge = vi.mocked(browser.tabs.sendMessage).getMockImplementation()!;
    vi.mocked(browser.tabs.sendMessage).mockImplementation(async (id, message) => {
      if ((message as { type: string }).type === "WEB_LIVE_RECOVER") return new Promise(() => {});
      return Reflect.apply(bridge, browser.tabs, [id, message]);
    });
    await call({ type: "SWITCH_PROVIDER", provider: "chatgpt_web" });
    await start();
    const run = (await getRun())!;
    vi.useFakeTimers();
    try {
      const result = call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question }, tnu);
      const rejected = expect(result).rejects.toThrow();
      await vi.waitFor(() => expect(browser.tabs.sendMessage).toHaveBeenCalledWith(8, expect.objectContaining({ type: "WEB_LIVE_RECOVER" })));
      await call({ type: "STOP_RUN" });
      await vi.advanceTimersByTimeAsync(20_000);
      await rejected;
      expect(web.sent).toHaveLength(1);
      expect(web.conversation()).toBe(1);
      expect((await getRun())?.status).toBe("paused");
    } finally { vi.useRealTimers(); }
  });
  it("waits for a temporary rate limit and retries the same chat with a fresh request ID", async () => {
    const web = mockWebAnswers([() => "Messages too frequent. Try again later.", validWebReply]);
    await call({ type: "SWITCH_PROVIDER", provider: "chatgpt_web" });
    await start();
    const run = (await getRun())!;
    vi.useFakeTimers();
    try {
      const result = call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question }, tnu);
      await vi.waitFor(async () => expect((await getRun())?.activeExecution?.status).toBe("waiting"));
      await vi.waitFor(async () => expect((await getRun())?.message).toContain("30"));
      const retrying = (await getRun())!;
      expect(retrying.webRetryProgress).toMatchObject({ attempt: 1, executionEpoch: run.executionEpoch, requestId: retrying.activeExecution?.requestId });
      expect(retrying.webRetryProgress!.retryAt - Date.now()).toBeGreaterThan(28_000);
      expect(web.sent).toHaveLength(1);
      expect(web.conversation()).toBe(1);
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await result).data).toMatchObject({ selectedOptionIds: ["option_1"] });
      expect((await getRun())?.webRetryProgress).toBeUndefined();
      expect(web.sent).toHaveLength(2);
      expect(new Set(web.sent).size).toBe(2);
      expect(web.conversation()).toBe(1);
    } finally { vi.useRealTimers(); }
  });
  it("stops on a provider quota without attempting a new chat", async () => {
    const web = mockWebAnswers([() => "Daily quota exhausted. Upgrade your plan."]);
    await call({ type: "SWITCH_PROVIDER", provider: "chatgpt_web" });
    await start();
    const run = (await getRun())!;
    await expect(call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question }, tnu)).rejects.toThrow(/quota/);
    expect(web.sent).toHaveLength(1);
    expect(web.conversation()).toBe(1);
    expect((await getRun())?.status).toBe("paused");
  });
  it("keeps credentials out of TNU state and prevents TNU from changing keys", async () => {
    await setKey("openai_api", "isolated-secret");
    await expect(call({ type: "BEGIN_CREDENTIAL_CHANGE", provider: "anthropic_api" }, tnu)).rejects.toThrow("Trang TNU");
    const state = await call({ type: "GET_STATE" }, tnu);
    expect(JSON.stringify(state)).not.toContain("isolated-secret");
    expect((await local.get("anthropicApiKey")).anthropicApiKey).toBeUndefined();
  });
  it("keeps a key-change lease across worker restart and blocks API work until commit", async () => {
    const begin = await call({ type: "BEGIN_CREDENTIAL_CHANGE", provider: "gemini_api" });
    const token = (begin.data as { token: string }).token;
    await local.set({ geminiApiKey: "restart-secret" });
    const hostileSender = { url: "https://evil.example/page" } as Browser.runtime.MessageSender;
    await expect(call({ type: "SAVE_SETTINGS", settings: await getSettings() }, hostileSender)).rejects.toThrow("Nguồn thông điệp");
    vi.resetModules();
    ({ dispatchMessage: dispatch } = await import("../entrypoints/background"));
    ({ getRun, getSettings, mutateRun } = await import("../src/storage"));
    await expect(start()).rejects.toThrow("Đang thay API key");
    await call({ type: "COMPLETE_CREDENTIAL_CHANGE", provider: "gemini_api", token });
    expect((await local.get("modelCapabilities")).modelCapabilities).toEqual([]);
    await start();
    expect((await getRun())?.status).toBe("preparing");
  });
  it("probes a chosen model with synthetic text and image without leaking keys", async () => {
    await setKey("openai_api", "openai-only-secret");
    await call({ type: "SELECT_PROVIDER_MODEL", provider: "openai_api", model: "openai-model" });
    const baseFetch = globalThis.fetch;
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => { calls.push({ url: String(input), init }); return baseFetch(input, init); }));
    const text = await call({ type: "TEST_API_CAPABILITY", provider: "openai_api", image: false });
    const image = await call({ type: "TEST_API_CAPABILITY", provider: "openai_api", image: true });
    expect(text.data).toMatchObject({ model: "openai-model", image: false, schemaValid: true, answerMatchesFixture: true });
    expect(image.data).toMatchObject({ image: true, answerMatchesFixture: true });
    expect(JSON.stringify(image)).not.toContain("openai-only-secret");
    const sent = calls.filter((item) => item.url.endsWith("/responses"));
    expect(sent).toHaveLength(2);
    expect(JSON.parse(String(sent[1]!.init?.body)).input[0].content[1].type).toBe("input_image");
    expect((sent[1]!.init?.headers as Record<string, string>).Authorization).toBe("Bearer openai-only-secret");
    expect((await call({ type: "GET_STATE" })).data).toMatchObject({ modelCapabilities: [{ provider: "openai_api", model: "openai-model", textVerifiedAt: expect.any(String), imageVerifiedAt: expect.any(String) }] });
    await setKey("openai_api", "replacement-secret");
    expect((await call({ type: "GET_STATE" })).data).toMatchObject({ modelCapabilities: [] });
    await expect(call({ type: "TEST_API_CAPABILITY", provider: "openai_api", image: false }, tnu)).rejects.toThrow("không được phép");
  });

  it.each([["gemini_api", "openai_api"], ["openai_api", "anthropic_api"]] as const)("falls back only after a confirmed 429: %s to %s", async (primary, fallback) => {
    await setKey("gemini_api", "gemini-key");
    await call({ type: "SELECT_GEMINI_MODEL", model: "gemini-a" });
    for (const provider of ["openai_api", "anthropic_api"] as const) {
      await setKey(provider, `${provider}-secret`);
      await call({ type: "SELECT_PROVIDER_MODEL", provider, model: provider === "openai_api" ? "openai-model" : "claude-model" });
    }
    await local.set({ modelCapabilities: [{ provider: fallback, model: fallback === "openai_api" ? "openai-model" : "claude-model", textVerifiedAt: new Date().toISOString() }] });
    const current = await getSettings();
    await call({ type: "SAVE_SETTINGS", settings: { ...current, retryCount: 0, fallbackEnabled: true, fallbackOrder: primary === "gemini_api" ? ["openai_api", "gemini_api", "anthropic_api"] : ["anthropic_api", "openai_api", "gemini_api"], fallbackMax: 1 } });
    if (primary !== "gemini_api") await call({ type: "SWITCH_PROVIDER", provider: primary });
    const baseFetch = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (primary === "gemini_api" ? url.includes(":generateContent") : url.endsWith("/responses")) return new Response(JSON.stringify(primary === "gemini_api" ? { error: { code: 429, status: "RESOURCE_EXHAUSTED", details: [{ reason: "RATE_LIMIT_EXCEEDED" }] } } : { error: { type: "rate_limit_error", code: "rate_limit_exceeded" } }), { status: 429 });
      return baseFetch(input, init);
    }));
    await start();
    const run = (await getRun())!;
    const response = await call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question }, tnu);
    expect(response.data).toMatchObject({ source: fallback === "openai_api" ? "openai" : "anthropic", selectedOptionIds: ["option_1"] });
    expect(await getRun()).toMatchObject({ provider: primary, activeExecution: { providerId: fallback, status: "completed" }, usage: { requests: 2 } });
  });

  it("stops at the request budget before sending a second question", async () => {
    await setKey("openai_api", "secret");
    await call({ type: "SELECT_PROVIDER_MODEL", provider: "openai_api", model: "openai-model" });
    await call({ type: "SWITCH_PROVIDER", provider: "openai_api" });
    await call({ type: "SAVE_SETTINGS", settings: { ...await getSettings(), maxRequests: 1 } });
    await start();
    const run = (await getRun())!;
    await call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question }, tnu);
    const before = requests.filter((url) => url.endsWith("/responses")).length;
    await expect(call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question: { ...question, id: "q2" } }, tnu)).rejects.toThrow("giới hạn số yêu cầu");
    expect(requests.filter((url) => url.endsWith("/responses"))).toHaveLength(before);
  });
  it("blocks before API dispatch when projected spending exceeds the session limit", async () => {
    await setKey("openai_api", "secret");
    await call({ type: "SELECT_PROVIDER_MODEL", provider: "openai_api", model: "openai-model" });
    await call({ type: "SWITCH_PROVIDER", provider: "openai_api" });
    const price = { provider: "openai_api" as const, model: "openai-model", inputUsdPerMillion: 1, outputUsdPerMillion: 1, checkedOn: new Date().toISOString().slice(0, 10), sourceUrl: "https://developers.openai.com/api/docs/pricing" };
    await call({ type: "SAVE_SETTINGS", settings: { ...await getSettings(), modelPrices: [price], maxCostUsd: 0.00001 } });
    await start();
    const run = (await getRun())!;
    const before = requests.filter((url) => url.endsWith("/responses")).length;
    await expect(call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question }, tnu)).rejects.toThrow("Ngân sách chi phí ước tính không đủ");
    expect(requests.filter((url) => url.endsWith("/responses"))).toHaveLength(before);
    expect((await getRun())?.usage).toBeUndefined();
  });
  it("serializes concurrent budget reservations so only one projected request can fit", async () => {
    await call({ type: "SAVE_SETTINGS", settings: { ...await getSettings(), maxRequests: 5, maxTokens: 100 } });
    await start();
    const run = (await getRun())!;
    const reserve = (id: string) => mutateRun((current) => current?.id === run.id ? {
      ...current,
      usage: importReserve(current.usage, current.settingsSnapshot!, "openai_api", "openai-model", { inputTokens: 50, outputTokens: 50 }, id)
    } : undefined);
    const results = await Promise.allSettled([reserve("race-a"), reserve("race-b")]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect((await getRun())?.usage).toMatchObject({ requests: 1, pending: [{ inputTokens: 50, outputTokens: 50 }] });
    expect(requests.filter((url) => url.endsWith("/responses"))).toHaveLength(0);
  });

  it("does not fall back on an uncertain server error", async () => {
    await setKey("openai_api", "secret");
    await call({ type: "SELECT_PROVIDER_MODEL", provider: "openai_api", model: "openai-model" });
    await call({ type: "SWITCH_PROVIDER", provider: "openai_api" });
    await call({ type: "SAVE_SETTINGS", settings: { ...await getSettings(), retryCount: 0, fallbackEnabled: true } });
    const baseFetch = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => String(input).endsWith("/responses") ? new Response("{}", { status: 500 }) : baseFetch(input, init)));
    await start();
    const run = (await getRun())!;
    await expect(call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question }, tnu)).rejects.toThrow("500");
    expect((await getRun())?.usage?.requests).toBe(1);
    expect((await getRun())).toMatchObject({ status: "paused", activeExecution: undefined, usage: { unknownUsageRequests: 1, pending: [{ status: "unknown", provider: "openai_api" }] } });
  });
  it("recovers an in-flight request after a worker restart without releasing or duplicating its reservation", async () => {
    await setKey("openai_api", "secret");
    await call({ type: "SELECT_PROVIDER_MODEL", provider: "openai_api", model: "openai-model" });
    await call({ type: "SWITCH_PROVIDER", provider: "openai_api" });
    await start();
    const run = (await getRun())!;
    const reservation = "restart-reservation";
    await mutateRun((current) => current?.id === run.id ? {
      ...current,
      activeExecution: { requestId: "restart-request", executionEpoch: run.executionEpoch!, questionId: question.id, providerId: "openai_api", modelId: "openai-model", status: "waiting" },
      usage: updateReservationStatus(importReserve(current.usage, current.settingsSnapshot!, "openai_api", "openai-model", { inputTokens: 100, outputTokens: 50 }, reservation, Date.now(), "restart-request", question.id), reservation, "in_flight")
    } : undefined);
    const checkpoints = await import("../src/request-checkpoint");
    const checkpoint = await checkpoints.beginCheckpoint(run.id, question.id, { requestId: "restart-request", executionEpoch: run.executionEpoch!, providerId: "openai_api", modelId: "openai-model" });
    await checkpoints.updateCheckpoint(checkpoint.requestId, "reserved", { reservationId: reservation });
    await checkpoints.updateCheckpoint(checkpoint.requestId, "dispatching");
    await checkpoints.updateCheckpoint(checkpoint.requestId, "in_flight");

    vi.resetModules();
    ({ dispatchMessage: dispatch } = await import("../entrypoints/background"));
    ({ getRun, getSettings, mutateRun } = await import("../src/storage"));
    await call({ type: "GET_STATE" });
    const recovered = (await getRun())!;
    expect(recovered).toMatchObject({ status: "paused", usage: { requests: 1, unknownUsageRequests: 1, pending: [{ id: reservation, requestId: "restart-request", questionId: "q1", status: "unknown" }] } });
    await expect(call({ type: "RESUME_RUN" })).rejects.toThrow("usage");
    await call({ type: "RESOLVE_UNKNOWN_USAGE", requestId: "restart-request", resolution: "count_estimate" });
    expect((await getRun())?.processedQuestionIds).toContain(question.id);
    expect((await getRun())?.usage).toMatchObject({ requests: 1, unknownUsageRequests: 0, pending: [{ id: reservation, status: "estimated" }] });
    await call({ type: "RESUME_RUN" });
    expect((await getRun())?.processedQuestionIds).toContain(question.id);
  });
  it("does not dispatch when persisting the budget reservation fails and leaves the run recoverable", async () => {
    await setKey("openai_api", "secret");
    await call({ type: "SELECT_PROVIDER_MODEL", provider: "openai_api", model: "openai-model" });
    await call({ type: "SWITCH_PROVIDER", provider: "openai_api" });
    await start();
    const run = (await getRun())!;
    const originalSet = session.set.getMockImplementation()!;
    let writes = 0;
    session.set.mockImplementation(async (value) => {
      writes++;
      if (writes === 3) throw new Error("session storage unavailable");
      return originalSet(value);
    });
    await expect(call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question }, tnu)).rejects.toThrow("session storage unavailable");
    expect(requests.filter((url) => url.endsWith("/responses"))).toHaveLength(0);
    const checkpoint = await (await import("../src/request-checkpoint")).getCheckpoint();
    expect(checkpoint).toBeUndefined();
    expect((await getRun())).toMatchObject({ status: "paused", activeExecution: undefined });
    await call({ type: "RESUME_RUN" });
    expect((await getRun())?.status).toBe("answering");
  });
  it("does not retry or fall back for prepaid-credit or spend-limit 429 errors", async () => {
    await setKey("openai_api", "openai-key");
    await setKey("anthropic_api", "claude-key");
    await call({ type: "SELECT_PROVIDER_MODEL", provider: "openai_api", model: "openai-model" });
    await call({ type: "SELECT_PROVIDER_MODEL", provider: "anthropic_api", model: "claude-model" });
    await call({ type: "SWITCH_PROVIDER", provider: "openai_api" });
    await call({ type: "SAVE_SETTINGS", settings: { ...await getSettings(), retryCount: 2, fallbackEnabled: true, fallbackOrder: ["anthropic_api", "openai_api", "gemini_api"], fallbackMax: 1 } });
    await local.set({ modelCapabilities: [{ provider: "anthropic_api", model: "claude-model", textVerifiedAt: new Date().toISOString() }] });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input).endsWith("/responses")
      ? new Response(JSON.stringify({ error: { message: "private account detail", type: "insufficient_quota", code: "credit_balance_exhausted" } }), { status: 429 })
      : String(input).includes("api.anthropic.com") ? new Response(JSON.stringify({ data: [{ id: "claude-model" }], has_more: false })) : new Response(JSON.stringify({ data: [{ id: "openai-model" }] }))));
    await start();
    const run = (await getRun())!;
    await expect(call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question }, tnu)).rejects.toThrow("bổ sung tín dụng");
    expect((await getRun())?.usage).toMatchObject({ requests: 1, pending: [], unknownUsageRequests: 0, fallbackCount: 0 });
  });
  it("does not send the fallback request after Stop during model discovery", async () => {
    for (const provider of ["openai_api", "anthropic_api"] as const) {
      await setKey(provider, "fixture-key");
      await call({ type: "SELECT_PROVIDER_MODEL", provider, model: provider === "openai_api" ? "openai-model" : "claude-model" });
    }
    await local.set({ modelCapabilities: [{ provider: "anthropic_api", model: "claude-model", textVerifiedAt: new Date().toISOString() }] });
    await call({ type: "SWITCH_PROVIDER", provider: "openai_api" });
    await call({ type: "SAVE_SETTINGS", settings: { ...await getSettings(), retryCount: 0, fallbackEnabled: true, fallbackOrder: ["anthropic_api", "openai_api", "gemini_api"], fallbackMax: 1 } });
    const baseFetch = globalThis.fetch;
    let release!: (response: Response) => void;
    let notify!: () => void;
    const waiting = new Promise<void>((resolve) => { notify = resolve; });
    const blocked = new Promise<Response>((resolve) => { release = resolve; });
    let fallbackPosts = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/responses")) return new Response(JSON.stringify({ error: { type: "rate_limit_error", code: "rate_limit_exceeded" } }), { status: 429 });
      if (url.startsWith("https://api.anthropic.com/") && url.includes("/models")) { notify(); return blocked; }
      if (url.endsWith("/messages")) fallbackPosts++;
      return baseFetch(input, init);
    }));
    await start();
    const run = (await getRun())!;
    const result = call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question }, tnu).then(() => "accepted", () => "rejected");
    await waiting;
    await call({ type: "STOP_RUN" });
    release(new Response(JSON.stringify({ data: [{ id: "claude-model" }], has_more: false })));
    expect(await result).toBe("rejected");
    expect(fallbackPosts).toBe(0);
    expect((await getRun())?.status).toBe("paused");
  });
  it("sends selected documents on a practice run without forcing manual review", async () => {
    const material = { id: "doc", courseId: "1", courseName: "Môn", week: "1", name: "Phép cộng", url: "https://tnu.aum.edu.vn/doc.pdf", kind: "slide" };
    await local.set({ knowledgeIndexes: { "1": { courseId: "1", courseName: "Môn", indexedAt: "now", materials: [material], chunks: [{ id: "chunk", courseId: "1", materialId: "doc", materialName: material.name, materialUrl: material.url, week: "1", kind: "slide", text: "Phép cộng cho kết quả bốn." }], failedMaterials: [] } } });
    await setKey("openai_api", "fixture-key");
    await call({ type: "SELECT_PROVIDER_MODEL", provider: "openai_api", model: "openai-model" });
    await call({ type: "SWITCH_PROVIDER", provider: "openai_api" });
    await call({ type: "START_RUN", target, mode: "from_current", memorySourceQuizKeys: [], reviewEveryAnswer: false, knowledgeMaterialIds: ["doc"], tnuTabId: 7 });
    const run = (await getRun())!;
    expect(run.reviewEveryAnswer).toBe(false);
    const result = await call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question: { ...question, prompt: "Phép cộng 2+2?" } }, tnu);
    expect(result.data).toMatchObject({ source: "openai" });
    expect(lastExternalPrompt).toContain("Phép cộng cho kết quả bốn.");
  });
  it("stores review answers even when the run is paused and an earlier empty capture marked the page", async () => {
    await start();
    const run = (await getRun())!;
    await mutateRun((current) => current?.id === run.id ? { ...current, status: "paused" } : undefined);
    const reviewUrl = "https://tnu.aum.edu.vn/mod/quiz/review.php?attempt=11&cmid=123";
    await session.set({ reviewCaptures: { [reviewUrl]: true } });
    const entry = makeMemoryEntry(target, question, ["4"], reviewUrl);
    const result = await call({ type: "SAVE_REVIEW_ANSWERS", runId: run.id, executionEpoch: run.executionEpoch!, target, entries: [entry], sourceUrl: reviewUrl, reviewComplete: true }, { url: reviewUrl, tab: { id: 7 } } as Browser.runtime.MessageSender);
    const { getAnswerMemory } = await import("../src/storage");
    expect(result.data).toMatchObject({ saved: 1 });
    expect(await getAnswerMemory()).toHaveLength(1);
    expect((await getRun())?.message).toContain("Đã lưu 1 đáp án đúng");
  });
  it("stores review answers when no active run survives the review page", async () => {
    const reviewUrl = "https://tnu.aum.edu.vn/mod/quiz/review.php?attempt=12&cmid=123";
    const entry = makeMemoryEntry(target, question, ["4"], reviewUrl);
    const result = await call({ type: "SAVE_REVIEW_ANSWERS", target, entries: [entry], sourceUrl: reviewUrl, reviewComplete: true }, { url: reviewUrl, tab: { id: 7 } } as Browser.runtime.MessageSender);
    const { getAnswerMemory } = await import("../src/storage");
    expect(result.data).toMatchObject({ saved: 1, total: 1 });
    expect(await getAnswerMemory()).toHaveLength(1);
  });
  it("loops a full-score practice through review cache and stops at the maximum score", async () => {
    await call({ type: "SAVE_SETTINGS", settings: { ...await getSettings(), practiceFullScoreEnabled: true, practiceAutoSubmit: true, practiceMaxAttempts: 3 } });
    await start();
    const first = (await getRun())!;
    expect(first.practiceAutomation).toMatchObject({ enabled: true, autoSubmit: true, attemptNumber: 1, maxAttempts: 3 });
    const reviewUrl = "https://tnu.aum.edu.vn/mod/quiz/review.php?attempt=21&cmid=123";
    const entry = makeMemoryEntry(target, question, ["4"], reviewUrl);
    const retry = await call({ type: "SAVE_REVIEW_ANSWERS", runId: first.id, executionEpoch: first.executionEpoch!, target, entries: [entry], sourceUrl: reviewUrl, reviewComplete: true, score: { earned: 9, maximum: 10, full: false, label: "9/10" } }, { url: reviewUrl, tab: { id: 7 } } as Browser.runtime.MessageSender);
    expect(retry.data).toMatchObject({ retryingPractice: true, nextTarget: target, navigationEpoch: expect.any(String) });
    const second = (await getRun())!;
    expect(second).toMatchObject({ status: "preparing", practiceAutomation: { attemptNumber: 2, scoreHistory: [{ full: false }] } });
    expect(second.executionEpoch).not.toBe(first.executionEpoch);
    expect(second.memorySourceQuizKeys.length).toBeGreaterThan(0);
    await call({ type: "SAVE_REVIEW_ANSWERS", runId: second.id, executionEpoch: second.executionEpoch!, target, entries: [entry], sourceUrl: reviewUrl, reviewComplete: true, score: { earned: 9, maximum: 10, full: false, label: "9/10" } }, { url: reviewUrl, tab: { id: 7 } } as Browser.runtime.MessageSender);
    expect(await getRun()).toMatchObject({ practiceAutomation: { attemptNumber: 2, scoreHistory: [{ full: false }] } });
    await call({ type: "SAVE_REVIEW_ANSWERS", runId: second.id, executionEpoch: second.executionEpoch!, target, entries: [entry], sourceUrl: `${reviewUrl}&page=1`, reviewComplete: true, score: { earned: 10, maximum: 10, full: true, label: "10/10" } }, { url: `${reviewUrl}&page=1`, tab: { id: 7 } } as Browser.runtime.MessageSender);
    expect(await getRun()).toMatchObject({ status: "completed", practiceAutomation: { attemptNumber: 2, scoreHistory: [{ full: false }, { full: true }] } });
  });
  it("applies saved full-score and auto-submit settings to an active practice run", async () => {
    await start();
    expect((await getRun())?.practiceAutomation).toBeUndefined();
    await call({ type: "SAVE_SETTINGS", settings: { ...await getSettings(), practiceFullScoreEnabled: true, practiceAutoSubmit: true, practiceMaxAttempts: 7 } });
    expect(await getRun()).toMatchObject({
      practiceAutomation: { enabled: true, autoSubmit: true, attemptNumber: 1, maxAttempts: 7, submitPhase: "idle" },
      settingsSnapshot: { practiceFullScoreEnabled: true, practiceAutoSubmit: true, practiceMaxAttempts: 7 }
    });
  });
  it("enables full-score auto-submit for a multi-practice batch", async () => {
    const secondTarget = { ...target, id: "1:124", url: "https://tnu.aum.edu.vn/mod/quiz/view.php?id=124", name: "Bài 2" };
    await call({ type: "SAVE_SETTINGS", settings: { ...await getSettings(), practiceFullScoreEnabled: true, practiceAutoSubmit: true, practiceMaxAttempts: 4 } });
    await call({ type: "START_RUN", target, mode: "from_start", memorySourceQuizKeys: [], reviewEveryAnswer: false, knowledgeMaterialIds: [], batchTargets: [target, secondTarget], tnuTabId: 7 });
    const firstRun = (await getRun())!;
    expect(firstRun).toMatchObject({
      practiceBatch: { currentIndex: 0, targets: [target, secondTarget] },
      practiceAutomation: { enabled: true, autoSubmit: true, attemptNumber: 1, maxAttempts: 4, submitPhase: "idle" }
    });
    const firstReview = "https://tnu.aum.edu.vn/mod/quiz/review.php?attempt=31&cmid=123";
    const firstEntry = makeMemoryEntry(target, question, ["4"], firstReview);
    const moved = await call({ type: "SAVE_REVIEW_ANSWERS", runId: firstRun.id, executionEpoch: firstRun.executionEpoch!, target, entries: [firstEntry], sourceUrl: firstReview, reviewComplete: true, score: { earned: 10, maximum: 10, full: true, label: "10/10" } }, { url: firstReview, tab: { id: 7 } } as Browser.runtime.MessageSender);
    expect(moved.data).toMatchObject({ nextTarget: secondTarget, navigationEpoch: expect.any(String) });
    const secondRun = (await getRun())!;
    expect(secondRun).toMatchObject({ target: secondTarget, status: "preparing", practiceBatch: { currentIndex: 1 }, practiceAutomation: { attemptNumber: 1, scoreHistory: [] } });
    const secondReview = "https://tnu.aum.edu.vn/mod/quiz/review.php?attempt=32&cmid=124";
    const secondEntry = makeMemoryEntry(secondTarget, question, ["4"], secondReview);
    await call({ type: "SAVE_REVIEW_ANSWERS", runId: secondRun.id, executionEpoch: secondRun.executionEpoch!, target: secondTarget, entries: [secondEntry], sourceUrl: secondReview, reviewComplete: true, score: { earned: 10, maximum: 10, full: true, label: "10/10" } }, { url: secondReview, tab: { id: 7 } } as Browser.runtime.MessageSender);
    expect(await getRun()).toMatchObject({ status: "completed", target: secondTarget, practiceBatch: { currentIndex: 1 }, practiceAutomation: { scoreHistory: [{ full: true }] } });
  });
  it.each([false, true])("runs A to B and back to A with isolated course sources (full score=%s)", async (full) => {
    const web = mockWebAnswers([validWebReply, validWebReply]);
    const second = { ...target, id: "2:124", courseId: "2", courseName: "Course B", name: "B1", url: "https://tnu.aum.edu.vn/mod/quiz/view.php?id=124" };
    const third = { ...target, id: "1:125", name: "A2", url: "https://tnu.aum.edu.vn/mod/quiz/view.php?id=125" };
    const oldFirst = { ...target, id: "1:120", url: "https://tnu.aum.edu.vn/mod/quiz/view.php?id=120" };
    const extraSecond = { ...second, id: "2:126", url: "https://tnu.aum.edu.vn/mod/quiz/view.php?id=126" };
    const aCache = makeMemoryEntry(oldFirst, question, ["4"], "https://tnu.aum.edu.vn/mod/quiz/review.php?attempt=10&cmid=120")!;
    const bCache = makeMemoryEntry(second, question, ["4"], "https://tnu.aum.edu.vn/mod/quiz/review.php?attempt=11&cmid=124")!;
    const extraCache = makeMemoryEntry(extraSecond, question, ["3"], "https://tnu.aum.edu.vn/mod/quiz/review.php?attempt=15&cmid=126")!;
    const makeIndex = (courseId: string, materialId: string, text: string) => ({ courseId, courseName: courseId, indexedAt: "now", materials: [], failedMaterials: [], chunks: [{ id: materialId, courseId, materialId, materialName: materialId, materialUrl: "https://tnu.aum.edu.vn/doc.pdf", week: "1", kind: "slide", text }] });
    await local.set({ answerMemory: [aCache, bCache, extraCache], knowledgeIndexes: { "1": makeIndex("1", "doc-a", "addition 2+2 course A material"), "2": makeIndex("2", "doc-b", "addition 2+2 course B material") } });
    await call({ type: "SWITCH_PROVIDER", provider: "chatgpt_web" });
    await call({ type: "SAVE_SETTINGS", settings: { ...await getSettings(), cacheMode: "ai", useCourseKnowledgeForAnswers: true, practiceFullScoreEnabled: full, manualRotationEvery: 0 } });
    await call({ type: "START_RUN", target, mode: "from_start", memorySourceQuizKeys: [aCache.quizKey], reviewEveryAnswer: false, knowledgeMaterialIds: ["doc-a"], batchTargets: [target, second, third], tnuTabId: 7 });
    const first = (await getRun())!;
    expect(first).toMatchObject({ memorySourceQuizKeys: [aCache.quizKey], knowledgeMaterialIds: ["doc-a"] });
    const score = { earned: 10, maximum: 10, full: true, label: "10/10" };
    const review = async (run: typeof first, chosen: QuizTarget, cmid: number) => {
      const url = `https://tnu.aum.edu.vn/mod/quiz/review.php?attempt=${cmid}&cmid=${cmid}`;
      return call({ type: "SAVE_REVIEW_ANSWERS", runId: run.id, executionEpoch: run.executionEpoch!, target: chosen, entries: [makeMemoryEntry(chosen, question, ["4"], url)!], sourceUrl: url, reviewComplete: true, score }, { url, tab: { id: 7 } } as Browser.runtime.MessageSender);
    };
    const firstMove = await review(first, target, 123);
    const mid = (await getRun())!;
    expect(firstMove.data).toMatchObject({ nextTarget: second, navigationEpoch: mid.executionEpoch });
    expect(mid.executionEpoch).not.toBe(first.executionEpoch);
    expect(mid).toMatchObject({ target: second, practiceBatch: { currentIndex: 1 }, memorySourceQuizKeys: [bCache.quizKey], knowledgeMaterialIds: ["doc-b"], webNewChatRequired: true, status: "preparing" });
    const secondAnswer = await call({ type: "ANSWER_QUESTION", runId: mid.id, executionEpoch: mid.executionEpoch!, question: { ...question, prompt: "addition 2+2?" } }, { url: "https://tnu.aum.edu.vn/mod/quiz/attempt.php?attempt=12&cmid=124", tab: { id: 7 } } as Browser.runtime.MessageSender);
    expect(secondAnswer.data).toMatchObject({ selectedOptionIds: ["option_1"] });
    expect(web.conversation()).toBe(2);
    const prepareCalls = vi.mocked(browser.tabs.sendMessage).mock.calls.filter(args => (args[1] as { type?: string })?.type === "WEB_LIVE_PREPARE");
    const prompt = (prepareCalls.at(-1)?.[1] as {request: {prompt: string}}).request.prompt;
    expect(prompt).toContain("course B material");
    expect(prompt).not.toContain("course A material");
    expect((await getRun())?.webNewChatRequired).toBe(false);
    const secondMove = await review(mid, second, 124);
    const last = (await getRun())!;
    expect(secondMove.data).toMatchObject({ nextTarget: third, navigationEpoch: last.executionEpoch });
    expect(last).toMatchObject({ target: third, memorySourceQuizKeys: [aCache.quizKey, "1:cmid:123"], knowledgeMaterialIds: ["doc-a"], webNewChatRequired: true, practiceBatch: { currentIndex: 2 } });
    expect(last.activeExecution).toBeUndefined();
    expect(last.webCompletedResponse).toBeUndefined();
    expect((await review(last, third, 125)).data).toMatchObject({ batchCompleted: true });
    expect((await getRun())?.status).toBe("completed");
  });
  it("advances past an already-full practice to a different course instead of ending the batch", async () => {
    const second = { ...target, id: "2:124", courseId: "2", courseName: "Course B", url: "https://tnu.aum.edu.vn/mod/quiz/view.php?id=124" };
    await call({ type: "SAVE_SETTINGS", settings: { ...await getSettings(), practiceFullScoreEnabled: true, practiceCollectCacheWhenFull: false } });
    await call({ type: "START_RUN", target, mode: "from_start", memorySourceQuizKeys: [], reviewEveryAnswer: false, knowledgeMaterialIds: [], batchTargets: [target, second], tnuTabId: 7 });
    const first = (await getRun())!;
    const score = { earned: 10, maximum: 10, full: true, label: "10/10" };
    const skipped = await call({ type: "SKIP_COMPLETED_PRACTICE", runId: first.id, executionEpoch: first.executionEpoch!, score }, { url: target.url, tab: { id: 7 } } as Browser.runtime.MessageSender);
    const next = (await getRun())!;
    expect(skipped.data).toMatchObject({ nextTarget: second, navigationEpoch: next.executionEpoch });
    expect(next).toMatchObject({ target: second, status: "preparing", practiceBatch: { currentIndex: 1 } });
    await expect(call({ type: "SKIP_COMPLETED_PRACTICE", runId: first.id, executionEpoch: first.executionEpoch!, score }, { url: target.url, tab: { id: 7 } } as Browser.runtime.MessageSender)).rejects.toThrow();
    const last = await call({ type: "SKIP_COMPLETED_PRACTICE", runId: next.id, executionEpoch: next.executionEpoch!, score }, { url: second.url, tab: { id: 7 } } as Browser.runtime.MessageSender);
    expect(last.data).toMatchObject({ batchCompleted: true });
    expect((await getRun())?.status).toBe("completed");
  });
  it("pauses instead of blindly retrying when a non-perfect review exposes no correct answers", async () => {
    await call({ type: "SAVE_SETTINGS", settings: { ...await getSettings(), practiceFullScoreEnabled: true, practiceAutoSubmit: true, practiceMaxAttempts: 3 } });
    await start();
    const run = (await getRun())!;
    const reviewUrl = "https://tnu.aum.edu.vn/mod/quiz/review.php?attempt=22&cmid=123";
    await call({ type: "SAVE_REVIEW_ANSWERS", runId: run.id, executionEpoch: run.executionEpoch!, target, entries: [], sourceUrl: reviewUrl, reviewComplete: true, score: { earned: 8, maximum: 10, full: false, label: "8/10" } }, { url: reviewUrl, tab: { id: 7 } } as Browser.runtime.MessageSender);
    expect(await getRun()).toMatchObject({ status: "paused", practiceAutomation: { attemptNumber: 1, scoreHistory: [] } });
    expect((await getRun())?.message).toContain("Không đọc được điểm");
  });
  it("never allows the practice submit command for a graded target", async () => {
    await call({ type: "SAVE_SETTINGS", settings: { ...await getSettings(), practiceFullScoreEnabled: true, practiceAutoSubmit: true } });
    await start();
    const run = (await getRun())!;
    await mutateRun((current) => current?.id === run.id ? { ...current, status: "awaiting_user", target: { ...current.target, assessmentKind: "graded" }, practiceAutomation: current.practiceAutomation && { ...current.practiceAutomation, submitPhase: "ready" } } : undefined);
    await expect(call({ type: "SUBMIT_PRACTICE", executionEpoch: run.executionEpoch })).rejects.toThrow("không ở trạng thái");
    expect((browser.tabs.sendMessage as ReturnType<typeof vi.fn>)).not.toHaveBeenCalledWith(7, expect.objectContaining({ type: "SUBMIT_PRACTICE" }));
  });
  it("rejects a late OpenAI response after stop and switch to Claude", async () => {
    for (const provider of ["openai_api", "anthropic_api"] as const) {
      await setKey(provider, "fixture-key");
      await call({ type: "SELECT_PROVIDER_MODEL", provider, model: provider === "openai_api" ? "openai-model" : "claude-model" });
    }
    await call({ type: "SWITCH_PROVIDER", provider: "openai_api" });
    await start();
    const old = (await getRun())!;
    let release!: (response: Response) => void;
    delayedResponse = new Promise<Response>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { generateStarted = resolve; });
    const pending = call({ type: "ANSWER_QUESTION", runId: old.id, executionEpoch: old.executionEpoch!, question }, tnu).then(() => "accepted", () => "rejected");
    await started;
    const requestId = lastExternalPrompt.match(/Mã yêu cầu: ([\w-]+)/)![1];
    await call({ type: "STOP_RUN" });
    await call({ type: "SWITCH_PROVIDER", provider: "anthropic_api" });
    await expect(call({ type: "RESUME_RUN" })).rejects.toThrow("usage");
    const usage = (await getRun())?.usage?.pending.find((item) => item.status === "unknown");
    expect(usage?.requestId).toBeTruthy();
    await call({ type: "RESOLVE_UNKNOWN_USAGE", requestId: usage!.requestId!, resolution: "not_charged" });
    await call({ type: "RESUME_RUN" });
    delayedResponse = undefined;
    const current = (await getRun())!;
    const fresh = await call({ type: "ANSWER_QUESTION", runId: current.id, executionEpoch: current.executionEpoch!, question }, tnu);
    expect(fresh.data).toMatchObject({ source: "anthropic" });
    const value = JSON.stringify({ requestId, questionId: "q1", selectedOptionIds: ["option_0"], confidence: 0.9, reason: "old", needsHumanReview: false });
    release(new Response(JSON.stringify({ status: "completed", output: [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: value }] }] })));
    expect(await pending).toBe("rejected");
    expect((await getRun())?.provider).toBe("anthropic_api");
  });
  it("invalidates the active epoch when the TNU tab reloads and rejects its late answer", async () => {
    await setKey("openai_api", "fixture-key");
    await call({ type: "SELECT_PROVIDER_MODEL", provider: "openai_api", model: "openai-model" });
    await call({ type: "SWITCH_PROVIDER", provider: "openai_api" });
    await start();
    const run = (await getRun())!;
    let release!: (response: Response) => void;
    delayedResponse = new Promise<Response>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { generateStarted = resolve; });
    const result = call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question }, tnu).then(() => "accepted", () => "rejected");
    await started;
    const oldId = lastExternalPrompt.match(/Mã yêu cầu: ([\w-]+)/)?.[1];
    const { handleTnuTabLifecycleEvent } = await import("../entrypoints/background");
    await handleTnuTabLifecycleEvent(7, "reloaded");
    const paused = (await getRun())!;
    expect(paused).toMatchObject({ status: "paused", usage: { unknownUsageRequests: 1, pending: [{ status: "unknown", requestId: oldId }] } });
    release(new Response(JSON.stringify({ status: "completed", usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 }, output: [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: JSON.stringify({ requestId: oldId, questionId: "q1", selectedOptionIds: ["option_1"], confidence: 0.9, reason: "late", needsHumanReview: false }) }] }] })));
    expect(await result).toBe("rejected");
    const afterLateResponse = (await getRun())!;
    expect(afterLateResponse).toMatchObject({ status: "paused", executionEpoch: paused.executionEpoch });
    expect(afterLateResponse.pendingDecision).toBeUndefined();
  });
  it("runs OpenAI then switches to Claude after stop and recovers settings after worker restart", async () => {
    await setKey("gemini_api", "gemini-secret");
    await setKey("openai_api", "openai-secret");
    await setKey("anthropic_api", "claude-secret");
    await call({ type: "SELECT_PROVIDER_MODEL", provider: "openai_api", model: "openai-model" });
    await call({ type: "SELECT_PROVIDER_MODEL", provider: "anthropic_api", model: "claude-model" });
    await call({ type: "SWITCH_PROVIDER", provider: "openai_api" });
    await start();
    const run = (await getRun())!;
    const first = await call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question }, tnu);
    expect(first.data).toMatchObject({ source: "openai", selectedOptionIds: ["option_1"] });
    await expect(call({ type: "SWITCH_PROVIDER", provider: "anthropic_api" })).rejects.toThrow("dừng phiên");
    await call({ type: "STOP_RUN" });
    vi.resetModules();
    ({ dispatchMessage: dispatch } = await import("../entrypoints/background"));
    ({ getRun, getSettings } = await import("../src/storage"));
    await call({ type: "SWITCH_PROVIDER", provider: "anthropic_api" });
    await call({ type: "RESUME_RUN" });
    const resumed = (await getRun())!;
    expect(resumed).toMatchObject({ provider: "anthropic_api", settingsSnapshot: { openaiModel: "openai-model", anthropicModel: "claude-model" } });
    await expect(call({ type: "UPDATE_RUN", runId: run.id, executionEpoch: run.executionEpoch, patch: { status: "completed" } }, tnu)).rejects.toThrow();
    const second = await call({ type: "ANSWER_QUESTION", runId: resumed.id, executionEpoch: resumed.executionEpoch!, question: { ...question, id: "q2" } }, tnu);
    expect(second.data).toMatchObject({ source: "anthropic", selectedOptionIds: ["option_1"] });
    expect(await local.get(["geminiApiKey", "openaiApiKey", "anthropicApiKey"])).toMatchObject({ geminiApiKey: "gemini-secret", openaiApiKey: "openai-secret", anthropicApiKey: "claude-secret" });
  });
  it("stops a manual request, switches to Gemini API, preserves settings and rejects the old response", async () => {
    await setKey("gemini_api", "secret");
    await call({ type: "SELECT_GEMINI_MODEL", model: "gemini-a" });
    await call({ type: "SWITCH_PROVIDER", provider: "chatgpt_manual" });
    await call({ type: "SAVE_SETTINGS", settings: { ...await getSettings(), manualPrompt: "prompt cần giữ", cacheMode: "ai", documentLimit: 8 } });
    await local.set({ answerMemory: [{ keep: "cache" }], knowledgeIndexes: { keep: "documents" } });
    await start();
    const run = (await getRun())!;
    const answer = await call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question }, tnu);
    const decision = answer.data as import("../src/types").AnswerDecision;
    await setPending(run.id, run.executionEpoch!, decision);
    await call({ type: "STOP_RUN" });
    await call({ type: "SELECT_GEMINI_MODEL", model: "gemini-b" });
    await call({ type: "SWITCH_PROVIDER", provider: "gemini_api" });
    await expect(call({ type: "SUBMIT_MANUAL_RESPONSE", runId: run.id, questionId: question.id, requestId: decision.manualRequestId!, response: "{}", imagesAttached: false, newChatConfirmed: true })).rejects.toThrow();
    await call({ type: "RESUME_RUN" });
    const resumed = (await getRun())!;
    expect(resumed).toMatchObject({ id: run.id, provider: "gemini_api", settingsSnapshot: { model: "gemini-b" }, currentQuestionSnapshot: { id: "q1" } });
    expect(resumed.settingsSnapshot).toMatchObject({ manualPrompt: "prompt cần giữ", cacheMode: "ai", documentLimit: 8 });
    expect(resumed.executionEpoch).not.toBe(run.executionEpoch);
    expect(resumed.pendingDecision).toBeUndefined();
    await expect(call({ type: "UPDATE_RUN", runId: run.id, executionEpoch: run.executionEpoch, patch: { status: "completed" } }, tnu)).rejects.toThrow();
    const result = await call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: resumed.executionEpoch!, question }, tnu);
    expect(result.data).toMatchObject({ selectedOptionIds: ["option_1"], source: "gemini" });
    expect(requests.some((url) => url.includes("gemini-b:generateContent"))).toBe(true);
    expect((await local.get(["geminiApiKey", "answerMemory", "knowledgeIndexes"]))).toMatchObject({ geminiApiKey: "secret", answerMemory: [{ keep: "cache" }], knowledgeIndexes: { keep: "documents" } });
  });

  it("blocks unknown delivery and rejects a late API response after switching", async () => {
    await setKey("gemini_api", "secret");
    await call({ type: "SELECT_GEMINI_MODEL", model: "gemini-a" });
    await start();
    const run = (await getRun())!;
    let resolveFetch!: (response: Response) => void;
    delayedResponse = new Promise<Response>((resolve) => { resolveFetch = resolve; });
    const started = new Promise<void>((resolve) => { generateStarted = resolve; });
    const oldResult = call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question }, tnu).then(() => "accepted", () => "rejected");
    await started;
    await call({ type: "STOP_RUN" });
    await call({ type: "SWITCH_PROVIDER", provider: "claude_manual" });
    await expect(call({ type: "RESUME_RUN" })).rejects.toThrow("usage");
    const pendingUsage = (await getRun())?.usage?.pending.find((item) => item.status === "unknown");
    await call({ type: "RESOLVE_UNKNOWN_USAGE", requestId: pendingUsage!.requestId!, resolution: "not_charged" });
    await call({ type: "RESUME_RUN" });
    const resumed = (await getRun())!;
    const nextAnswer = await call({ type: "ANSWER_QUESTION", runId: resumed.id, executionEpoch: resumed.executionEpoch!, question }, tnu);
    const nextDecision = nextAnswer.data as import("../src/types").AnswerDecision;
    await setPending(resumed.id, resumed.executionEpoch!, nextDecision);
    resolveFetch(new Response(JSON.stringify({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify({ selectedOptionIds: ["option_1"], confidence: 1, reason: "late", needsHumanReview: false }) }] } }] }), { status: 200 }));
    expect(await oldResult).toBe("rejected");
    expect((await getRun())).toMatchObject({ provider: "claude_manual", executionEpoch: resumed.executionEpoch, status: "awaiting_user", manualConversationCount: 0, pendingDecision: { decision: { manualRequestId: nextDecision.manualRequestId } } });
  });

  it("rejects invalid models and running switches, and restores selection after a worker restart", async () => {
    await setKey("gemini_api", "secret");
    await call({ type: "SELECT_GEMINI_MODEL", model: "gemini-a" });
    await expect(call({ type: "SELECT_GEMINI_MODEL", model: "removed" })).rejects.toThrow("không khả dụng");
    await call({ type: "SWITCH_PROVIDER", provider: "chatgpt_manual" });
    await start();
    await expect(call({ type: "SWITCH_PROVIDER", provider: "claude_manual" })).rejects.toThrow("dừng phiên");
    await call({ type: "STOP_RUN" });
    vi.resetModules();
    ({ dispatchMessage: dispatch } = await import("../entrypoints/background"));
    ({ getRun, getSettings } = await import("../src/storage"));
    await call({ type: "SWITCH_PROVIDER", provider: "gemini_web_manual" });
    await call({ type: "SWITCH_PROVIDER", provider: "claude_manual" });
    await call({ type: "SWITCH_PROVIDER", provider: "gemini_api" });
    await call({ type: "RESUME_RUN" });
    expect(await getRun()).toMatchObject({ provider: "gemini_api", settingsSnapshot: { model: "gemini-a" } });
    expect((await local.get("geminiApiKey")).geminiApiKey).toBe("secret");
  });

  it("uses model B after stopping model A without replaying the completed question", async () => {
    await setKey("gemini_api", "secret");
    await call({ type: "SELECT_GEMINI_MODEL", model: "gemini-a" });
    await start();
    const first = (await getRun())!;
    await call({ type: "ANSWER_QUESTION", runId: first.id, executionEpoch: first.executionEpoch!, question }, tnu);
    await call({ type: "UPDATE_RUN", runId: first.id, executionEpoch: first.executionEpoch, patch: { processedQuestionIds: [question.id] } }, tnu);
    await call({ type: "STOP_RUN" });
    await call({ type: "SELECT_GEMINI_MODEL", model: "gemini-b" });
    await call({ type: "RESUME_RUN" });
    const resumed = (await getRun())!;
    expect(resumed.processedQuestionIds).toContain(question.id);
    expect(resumed.settingsSnapshot?.model).toBe("gemini-b");
    await call({ type: "ANSWER_QUESTION", runId: resumed.id, executionEpoch: resumed.executionEpoch!, question: { ...question, id: "q2" } }, tnu);
    expect(requests.filter((url) => url.includes(":generateContent"))).toEqual(expect.arrayContaining([expect.stringContaining("gemini-a:"), expect.stringContaining("gemini-b:")]));
  });

  it("serializes switches and keeps the old selection if storage fails", async () => {
    await Promise.all([call({ type: "SWITCH_PROVIDER", provider: "chatgpt_manual" }), call({ type: "SWITCH_PROVIDER", provider: "claude_manual" })]);
    expect((await local.get("settings")).settings).toMatchObject({ provider: "claude_manual" });
    local.set.mockRejectedValueOnce(new Error("storage unavailable"));
    await expect(call({ type: "SWITCH_PROVIDER", provider: "gemini_web_manual" })).rejects.toThrow("storage unavailable");
    expect((await local.get("settings")).settings).toMatchObject({ provider: "claude_manual" });
    await call({ type: "SWITCH_PROVIDER", provider: "gemini_web_manual" });
    expect((await local.get("settings")).settings).toMatchObject({ provider: "gemini_web_manual" });
  });

  it("keeps selection unlocked when the TNU tab disappears during resume", async () => {
    await call({ type: "SWITCH_PROVIDER", provider: "chatgpt_manual" });
    await start();
    await call({ type: "STOP_RUN" });
    vi.mocked(browser.tabs.get).mockRejectedValueOnce(new Error("tab closed"));
    await expect(call({ type: "RESUME_RUN" })).rejects.toThrow("Tab TNU");
    expect((await getRun())?.status).toBe("paused");
    await call({ type: "SWITCH_PROVIDER", provider: "claude_manual" });
    expect((await local.get("settings")).settings).toMatchObject({ provider: "claude_manual" });
  });

  it("keeps the web selection when Gemini discovery fails and allows another switch", async () => {
    await setKey("gemini_api", "secret");
    await call({ type: "SELECT_GEMINI_MODEL", model: "gemini-a" });
    await call({ type: "SWITCH_PROVIDER", provider: "chatgpt_manual" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("unavailable", { status: 503 })));
    await expect(call({ type: "SWITCH_PROVIDER", provider: "gemini_api" })).rejects.toThrow("503");
    expect((await local.get("settings")).settings).toMatchObject({ provider: "chatgpt_manual", model: "gemini-a" });
    await call({ type: "SWITCH_PROVIDER", provider: "claude_manual" });
    expect((await local.get("settings")).settings).toMatchObject({ provider: "claude_manual", model: "gemini-a" });
  });

  it("records request identity and prevents a second dispatch of the same question", async () => {
    await setKey("gemini_api", "secret");
    await call({ type: "SELECT_GEMINI_MODEL", model: "gemini-a" });
    await start();
    const run = (await getRun())!;
    const answer = await call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question }, tnu);
    const decision = answer.data as import("../src/types").AnswerDecision;
    expect((await getRun())?.activeExecution).toMatchObject({ requestId: decision.executionRequestId, executionEpoch: run.executionEpoch, questionId: question.id, providerId: "gemini_api", modelId: "gemini-a", status: "completed" });
    await expect(call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question }, tnu)).rejects.toThrow("đã được xử lý");
    expect(requests.filter((url) => url.includes(":generateContent"))).toHaveLength(1);
  });

  it("retains the in-flight request lock through a worker restart", async () => {
    await call({ type: "SWITCH_PROVIDER", provider: "chatgpt_manual" });
    await start();
    const run = (await getRun())!;
    const first = await call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question }, tnu);
    const firstDecision = first.data as import("../src/types").AnswerDecision;
    vi.resetModules();
    ({ dispatchMessage: dispatch } = await import("../entrypoints/background"));
    ({ getRun } = await import("../src/storage"));
    await expect(call({ type: "ANSWER_QUESTION", runId: run.id, executionEpoch: run.executionEpoch!, question }, tnu)).rejects.toThrow("đang có yêu cầu");
    await call({ type: "STOP_RUN" });
    await call({ type: "RESUME_RUN" });
    const resumed = (await getRun())!;
    const second = await call({ type: "ANSWER_QUESTION", runId: resumed.id, executionEpoch: resumed.executionEpoch!, question }, tnu);
    const secondDecision = second.data as import("../src/types").AnswerDecision;
    expect(secondDecision.manualRequestId).not.toBe(firstDecision.manualRequestId);
    await setPending(resumed.id, resumed.executionEpoch!, secondDecision);
    await expect(call({ type: "SUBMIT_MANUAL_RESPONSE", runId: resumed.id, questionId: question.id, requestId: firstDecision.manualRequestId!, response: "{}", imagesAttached: false, newChatConfirmed: true })).rejects.toThrow("không còn hiệu lực");
    expect((await getRun())?.manualConversationCount).toBe(0);
  });

  it("does not create two manual executions for simultaneous requests", async () => {
    await call({ type: "SWITCH_PROVIDER", provider: "chatgpt_manual" });
    await start();
    const run = (await getRun())!;
    const message = { type: "ANSWER_QUESTION" as const, runId: run.id, executionEpoch: run.executionEpoch!, question };
    const results = await Promise.allSettled([call(message, tnu), call(message, tnu)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect((await getRun())?.activeExecution).toMatchObject({ questionId: question.id, providerId: "chatgpt_manual", status: "waiting" });
  });
});
