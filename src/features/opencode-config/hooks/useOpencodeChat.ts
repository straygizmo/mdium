import { useCallback, useEffect, useRef } from "react";
import { create } from "zustand";
import { createOpencodeClient } from "@opencode-ai/sdk/v2/client";
import type {
  Message,
  Part,
  Event as OcEvent,
  TextPartInput,
  FilePartInput,
} from "@opencode-ai/sdk/v2/client";
import { invoke } from "@tauri-apps/api/core";
import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import { marked } from "marked";
import i18n from "@/shared/i18n";
import { useOpencodeServerStore } from "@/stores/opencode-server-store";
import { useOpencodeUsageStore } from "@/stores/opencode-usage-store";
import { sessionTotalsFromMessageInfos } from "@/stores/opencode-usage-core";
import { ensureCommand, OPENCODE_INSTALL_URL } from "@/shared/lib/ensureCommand";
import { useSettingsStore } from "@/stores/settings-store";
import { useTabStore } from "@/stores/tab-store";
import { stripMdiumContext, wrapWithMdiumContext } from "../lib/mdium-context";
import { BUILTIN_AGENTS, BUILTIN_CUSTOM_TOOLS } from "../lib/builtin-registry";
import { TOOL_VERSION_RE, buildSkillMd, builtinVersion, shouldWriteBuiltinFile, shouldWriteBuiltinSkill } from "../lib/builtin-install";
import { removeLegacyVbaMcpServer } from "../lib/legacy-cleanup";
import { BUILTIN_SKILLS } from "../lib/builtin-skills";
import { resetVbaRunBudgetForSession } from "../lib/vba-run-budget";
import { isAzureRefusal, isAzureProviderActive } from "../lib/provider-detection";
import { evaluateStall, STALL_TICK_MS } from "./stall-watchdog";
import { applyForward, applyReverse } from "@/shared/lib/replacement";
import { createCompatClient, type OpencodeClientLike } from "../lib/opencode-v2/compat-client";
import { buildV2PluginFiles, V2_PLUGIN_DIR_NAME } from "../lib/opencode-v2/plugin-files";
import {
  basicAuthHeader,
  generateServerPassword,
  isPortInUse,
  isServerReady,
  protocolFromVersion,
  serverEnv,
  type ServerProtocol,
} from "../lib/opencode-server-protocol";

export interface OpencodeMessage {
  role: "user" | "assistant";
  content: string;
  parts?: Part[];
  completed?: boolean;
  isAutoReply?: boolean;
}

export interface QuestionOption {
  label: string;
  description?: string;
}

export interface PendingQuestion {
  question: string;
  header?: string;
  options: QuestionOption[];
  /** Allow selecting more than one option (opencode question.asked `multiple`). */
  multiple?: boolean;
  /** Allow typing a free-text answer (opencode question.asked `custom`, default true). */
  custom?: boolean;
}

export interface OpencodeSessionInfo {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
}

export interface ImageAttachment {
  mime: string;
  dataUrl: string;
  filename: string;
}

interface UseOpencodeChatResult {
  connected: boolean;
  connecting: boolean;
  error: string | null;
  messages: OpencodeMessage[];
  loading: boolean;
  stallNotice: boolean;
  sessions: OpencodeSessionInfo[];
  currentSessionId: string | null;
  pendingQuestions: PendingQuestion[] | null;
  selectedAgent: string | null;
  setSelectedAgent: (value: string | null) => void;
  availableAgents: { name: string; description: string }[];
  useMdContext: boolean;
  setUseMdContext: (value: boolean) => void;
  connect: () => Promise<void>;
  disconnect: () => void;
  abortSession: () => Promise<void>;
  sendMessage: (text: string, agent?: string, images?: ImageAttachment[]) => Promise<void>;
  answerQuestions: (answers: string[][]) => Promise<void>;
  rejectQuestions: () => Promise<void>;
  executeCommand: (commandName: string, args?: string) => Promise<void>;
  createNewSession: () => Promise<void>;
  loadSession: (sessionId: string) => Promise<void>;
  deleteSession: (sessionId: string) => Promise<void>;
  getSessionHistory: () => Promise<void>;
}

/** Expose the module-level SDK client for use by completion hooks */
export function getOpencodeClient(): OpencodeClientLike | null {
  return _client;
}

/** Current replacement (masking) settings, read at call time. */
function replacementSettings() {
  return useSettingsStore.getState().replacement;
}

/**
 * Write the local HTTP bridge port/token to a sidecar the rag_search opencode
 * tool reads (~/.config/opencode/.mdium-bridge.json). Port/token change every
 * mdium run, so refresh it on each successful connection.
 */
export async function syncRagBridgeSidecar(): Promise<void> {
  const bridge = await invoke<{ port: number; token: string } | null>(
    "get_http_bridge_info"
  ).catch(() => null);
  if (!bridge) return;
  const home = await invoke<string>("get_home_dir");
  const sep = home.includes("\\") ? "\\" : "/";
  const path = `${home}${sep}.config${sep}opencode${sep}.mdium-bridge.json`;
  await invoke("write_text_file_with_dirs", {
    path,
    content: JSON.stringify({ port: bridge.port, token: bridge.token }, null, 2),
  });
}

/** Get and clear the pending video output path (consumed once) */
export function consumePendingVideoOutput(): string | null {
  const path = _pendingVideoOutput;
  _pendingVideoOutput = null;
  return path;
}

/** Set the pending video output path (for auto-open after generation) */
export function setPendingVideoOutput(path: string | null) {
  _pendingVideoOutput = path;
}

// ─── Module-level connection state (persists across mount/unmount) ───
let _client: OpencodeClientLike | null = null;
let _abort: AbortController | null = null;
let _connectedFolder: string | undefined;
// Active opencode `question.asked` request id awaiting a /reply (null when the
// pending questions came from the legacy question tool / inline JSON, which are
// answered as a normal prompt instead).
let _pendingQuestionRequestId: string | null = null;
let _connectLock = false;
let _currentSessionId: string | null = null;
/** Pending folder path requested while a connection was in progress */
let _pendingFolder: { path: string | undefined } | null = null;
/** Output path to auto-open when a generate-video-scenario command completes */
let _pendingVideoOutput: string | null = null;
let _lastEventAt = 0;
let _watchdogTimer: ReturnType<typeof setInterval> | null = null;
let _watchdogGeneration = 0;
// The legacy mdium-vba MCP entry is removed once per app run, on the first connect.
let _legacyMcpCleanupDone = false;

// ─── Zustand store for UI state (persists across mount/unmount) ───
interface OpencodeChatUIState {
  connected: boolean;
  connecting: boolean;
  error: string | null;
  messages: OpencodeMessage[];
  loading: boolean;
  sessions: OpencodeSessionInfo[];
  currentSessionId: string | null;
  pendingQuestions: PendingQuestion[] | null;
  selectedAgent: string | null;
  availableAgents: { name: string; description: string }[];
  useMdContext: boolean;
  chatInput: string;
  aborted: boolean;
  chatSplitRatio: number;
  azureAutoRetryCount: number;
  stallNotice: boolean;
}

export const useChatUIStore = create<OpencodeChatUIState>()(() => ({
  connected: false,
  connecting: false,
  error: null,
  messages: [],
  loading: false,
  sessions: [],
  currentSessionId: null,
  pendingQuestions: null,
  selectedAgent: "build",
  availableAgents: [],
  useMdContext: false,
  chatInput: "",
  aborted: false,
  chatSplitRatio: 75,
  azureAutoRetryCount: 0,
  stallNotice: false,
}));

/**
 * Try to extract a questions array from text that contains JSON with a
 * `"questions"` field. Returns the parsed questions or null.
 */
function tryParseQuestions(text: string): PendingQuestion[] | null {
  const trimmed = text.trim();
  if (!trimmed.includes('"questions"')) return null;
  // Need at least one closing brace for valid JSON
  if (!trimmed.includes('}')) return null;

  const validate = (obj: unknown): PendingQuestion[] | null => {
    if (
      obj &&
      typeof obj === "object" &&
      Array.isArray((obj as any).questions) &&
      (obj as any).questions.length > 0 &&
      (obj as any).questions.every(
        (q: any) => typeof q.question === "string" && Array.isArray(q.options)
      )
    ) {
      return (obj as any).questions as PendingQuestion[];
    }
    return null;
  };

  // Try to parse the whole text as JSON
  try {
    const result = validate(JSON.parse(trimmed));
    if (result) return result;
  } catch {
    // Not valid JSON as-is — try other strategies
  }

  // Try to extract JSON from a fenced code block
  const fenced = trimmed.match(/```(?:json)?\s*\n?([\s\S]*?)```/);
  if (fenced) {
    try {
      const result = validate(JSON.parse(fenced[1].trim()));
      if (result) return result;
    } catch {
      // not valid
    }
  }

  // Fallback: extract the outermost JSON object from surrounding text
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const result = validate(JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)));
      if (result) return result;
    } catch {
      // not valid
    }
  }

  return null;
}

/**
 * Format a session/message error object (as returned by opencode SSE events
 * or AssistantMessage.error) into a user-facing string.
 *
 * The opencode SDK surfaces these shapes:
 *   - ApiError (HTTP errors from the provider, e.g. 429 rate limit)
 *   - ProviderAuthError
 *   - MessageOutputLengthError
 *   - MessageAbortedError
 *   - UnknownError
 */
/**
 * Describe a failed SDK request (`{ error, response }`) for the UI: the HTTP
 * status plus the server's message. With the SDK v2 client, network failures
 * also come back as `error` instead of throwing.
 */
export function describeRequestError(res: { error?: unknown; response?: { status?: number } }): string {
  const err = res.error as any;
  let message = "";
  if (err instanceof Error) message = err.message;
  else if (typeof err === "string") message = err;
  else if (err && typeof err === "object") {
    message =
      (typeof err.data?.message === "string" && err.data.message) ||
      (typeof err.message === "string" && err.message) ||
      (typeof err.name === "string" && err.name) ||
      (typeof err._tag === "string" && err._tag) ||
      JSON.stringify(err);
  }
  const status = res.response?.status;
  const parts = [status ? `HTTP ${status}` : "", message].filter(Boolean);
  return parts.length > 0 ? parts.join(": ") : "no response";
}

function formatSessionError(err: unknown): string {
  if (!err || typeof err !== "object") {
    return i18n.t("ocChatErrorUnknown", { ns: "opencode-config" });
  }
  const e = err as { name?: string; data?: any };
  const ns = "opencode-config" as const;
  switch (e.name) {
    case "APIError": {
      const status = e.data?.statusCode;
      const message = typeof e.data?.message === "string" ? e.data.message : "";
      if (status === 429) {
        return message
          ? `${i18n.t("ocChatErrorRateLimit", { ns })} (${message})`
          : i18n.t("ocChatErrorRateLimit", { ns });
      }
      const head = i18n.t("ocChatErrorApi", { ns });
      const parts = [head];
      if (status !== undefined) {
        parts.push(i18n.t("ocChatErrorStatus", { ns, status }));
      }
      if (message) parts.push(message);
      return parts.join(" — ");
    }
    case "ProviderAuthError": {
      const provider = e.data?.providerID ?? "?";
      const head = i18n.t("ocChatErrorProviderAuth", { ns, provider });
      const message = typeof e.data?.message === "string" ? e.data.message : "";
      return message ? `${head} — ${message}` : head;
    }
    case "MessageOutputLengthError":
      return i18n.t("ocChatErrorOutputLength", { ns });
    case "MessageAbortedError":
      return i18n.t("ocChatErrorAborted", { ns });
    case "UnknownError": {
      const message = typeof e.data?.message === "string" ? e.data.message : "";
      const head = i18n.t("ocChatErrorUnknown", { ns });
      return message ? `${head} — ${message}` : head;
    }
    default: {
      const message = typeof e.data?.message === "string" ? e.data.message : "";
      const head = e.name
        ? `${i18n.t("ocChatErrorUnknown", { ns })} (${e.name})`
        : i18n.t("ocChatErrorUnknown", { ns });
      return message ? `${head} — ${message}` : head;
    }
  }
}

/**
 * Finalize the UI when a session-level error arrives. Clears the pending
 * empty assistant bubble, unlocks the loading spinner, and sets the error
 * state so the error banner is rendered.
 *
 * Treats MessageAbortedError as a user-initiated abort (no error banner).
 */
function applySessionError(err: unknown) {
  const name = (err as { name?: string } | null | undefined)?.name;
  const isAbort = name === "MessageAbortedError";
  // Provider error messages may echo back masked text (e.g. from the prompt);
  // unmask before it is stored/displayed.
  const errorText = isAbort
    ? null
    : applyReverse(formatSessionError(err), replacementSettings());

  useChatUIStore.setState((s) => {
    // Drop the trailing empty assistant placeholder if no content was rendered
    const last = s.messages[s.messages.length - 1];
    const messages =
      last?.role === "assistant" && !last.content && (!last.parts || last.parts.length === 0)
        ? s.messages.slice(0, -1)
        : s.messages;
    return {
      messages,
      loading: false,
      pendingQuestions: null,
      error: errorText,
    };
  });
}

/** Start (or restart) the stall watchdog for a freshly-sent turn. */
function startWatchdog() {
  _watchdogGeneration++;
  _lastEventAt = Date.now();
  if (_watchdogTimer) clearInterval(_watchdogTimer);
  _watchdogTimer = setInterval(watchdogTick, STALL_TICK_MS);
}

/** Stop the stall watchdog. */
function stopWatchdog() {
  if (_watchdogTimer) {
    clearInterval(_watchdogTimer);
    _watchdogTimer = null;
  }
}

/** Periodic check: surface a notice, give up, or self-stop. */
function watchdogTick() {
  const s = useChatUIStore.getState();
  if (!s.loading) {
    stopWatchdog();
    return;
  }
  const action = evaluateStall({
    now: Date.now(),
    lastEventAt: _lastEventAt,
    loading: s.loading,
    aborted: s.aborted,
    noticeShown: s.stallNotice,
  });
  if (action === "notice") {
    useChatUIStore.setState({ stallNotice: true });
  } else if (action === "giveup") {
    stopWatchdog();
    void triggerStallGiveup();
  }
}

/**
 * Give up after prolonged silence: cancel the in-flight turn on the opencode
 * side, unlock the UI, and show a timeout error banner. `aborted: true`
 * suppresses normal-completion handling of any session.idle that arrives after
 * the cancel; the banner still renders because `error` is set explicitly.
 */
async function triggerStallGiveup() {
  // Capture the turn's generation; if a new turn starts during the abort
  // round-trip below, bail out so we don't stomp its fresh state.
  const generation = _watchdogGeneration;
  if (_client && _currentSessionId) {
    try {
      await _client.session.abort({ sessionID: _currentSessionId });
    } catch (e: any) {
      console.error("[opencode] stall give-up abort failed:", e);
    }
  }
  if (_watchdogGeneration !== generation) return;
  useChatUIStore.setState((s) => {
    const last = s.messages[s.messages.length - 1];
    const messages =
      last?.role === "assistant" && !last.content && (!last.parts || last.parts.length === 0)
        ? s.messages.slice(0, -1)
        : s.messages;
    return {
      messages,
      loading: false,
      stallNotice: false,
      pendingQuestions: null,
      aborted: true,
      error: i18n.t("ocChatErrorTimeout", { ns: "opencode-config" }),
    };
  });
}

// ─── Helper: process SSE event stream (runs in background) ───
function processSSEStream(stream: AsyncIterable<unknown>) {
  (async () => {
    try {
      for await (const event of stream) {
        const ev = event as OcEvent;
        // Watchdog: any event proves opencode is alive — reset the silence
        // timer and clear a shown stall notice so the UI recovers on its own.
        _lastEventAt = Date.now();
        if (useChatUIStore.getState().stallNotice) {
          useChatUIStore.setState({ stallNotice: false });
        }
        // TEMP DIAGNOSTIC (rate-limit hang investigation): log every incoming
        // event type, and for the error-bearing events dump the sessionID (vs
        // the active one) and the error payload. This tells us whether a 429
        // arrives as session.error / message.updated.error at all, whether its
        // sessionID matches _currentSessionId (the :648 filter would drop it),
        // or whether opencode stays silent while retrying. Remove once resolved.
        if (ev.type === "session.error" || ev.type === "message.updated") {
          const p = (ev as any).properties ?? {};
          // eslint-disable-next-line no-console
          console.warn("[opencode][diag]", ev.type, {
            sessionID: p.sessionID ?? p.info?.sessionID,
            currentSessionId: _currentSessionId,
            error: p.error ?? p.info?.error,
          });
        } else {
          // eslint-disable-next-line no-console
          console.debug("[opencode][diag]", ev.type);
        }
        if (ev.type === "message.part.updated") {
          const part = ev.properties.part;
          if (part.sessionID !== _currentSessionId) continue;

          if (part.type === "text") {
            // opencode also streams the prompt back as a text part. Drop our
            // context wrapper so the echo-strip in OpencodeChat can match it
            // against the user text (otherwise `active_file="..."` leaks).
            const textPart = { ...part, text: stripMdiumContext((part as any).text ?? "") };
            useChatUIStore.setState((s) => {
              const last = s.messages[s.messages.length - 1];
              if (last && last.role === "assistant") {
                const updated = [...s.messages];
                const existingParts = (last.parts ?? []).filter(
                  (p) => !(p.type === "text" && (p as any).id === (part as any).id)
                );
                const newParts = [...existingParts, textPart];
                const textContent = newParts
                  .filter((p) => p.type === "text")
                  .map((p) => (p as any).text ?? "")
                  .join("");
                // Unmask for display; parts keep the raw (masked) SDK payload.
                const displayContent = applyReverse(textContent, replacementSettings());
                updated[updated.length - 1] = {
                  ...last,
                  content: displayContent,
                  parts: newParts,
                };

                // Detect questions JSON and unlock loading
                const questions = tryParseQuestions(displayContent);
                if (questions) {
                  updated[updated.length - 1] = { ...updated[updated.length - 1], content: "" };
                  return { messages: updated, pendingQuestions: questions, loading: false };
                }

                return { messages: updated };
              }
              return s;
            });
          } else if (part.type === "reasoning") {
            useChatUIStore.setState((s) => {
              const last = s.messages[s.messages.length - 1];
              if (last && last.role === "assistant") {
                const updated = [...s.messages];
                const existingParts = (last.parts ?? []).filter(
                  (p) => !(p.type === "reasoning" && (p as any).id === (part as any).id)
                );
                updated[updated.length - 1] = {
                  ...last,
                  parts: [...existingParts, part],
                };
                return { messages: updated };
              }
              return s;
            });
          } else if (part.type === "tool") {
            const toolPart = part as Extract<Part, { type: "tool" }>;

            // Opencode built-in "question" tool: render as QuestionsCard instead of a JSON bubble.
            // https://opencode.ai/docs/en/tools/#question
            if (toolPart.tool === "question") {
              const status = toolPart.state.status;
              const input = toolPart.state.input as any;
              useChatUIStore.setState((s) => {
                // Drop the question tool part from the assistant message so it never renders as a tool bubble
                let messages = s.messages;
                const last = s.messages[s.messages.length - 1];
                if (last && last.role === "assistant" && last.parts?.some(
                  (p) => p.type === "tool" && (p as any).callID === toolPart.callID,
                )) {
                  const filteredParts = (last.parts ?? []).filter(
                    (p) => !(p.type === "tool" && (p as any).callID === toolPart.callID),
                  );
                  messages = [...s.messages];
                  messages[messages.length - 1] = { ...last, parts: filteredParts };
                }

                // Only show the card while the tool is still awaiting an answer
                if (
                  (status === "pending" || status === "running") &&
                  input &&
                  typeof input.question === "string"
                ) {
                  const rawOptions = input.options;
                  const options: QuestionOption[] = Array.isArray(rawOptions)
                    ? rawOptions
                        .map((o: any): QuestionOption => {
                          if (typeof o === "string") return { label: o };
                          if (o && typeof o === "object") {
                            return {
                              label: String(o.label ?? o.value ?? ""),
                              description:
                                typeof o.description === "string" ? o.description : undefined,
                            };
                          }
                          return { label: String(o) };
                        })
                        .filter((o) => o.label)
                    : [];
                  const newQ: PendingQuestion = {
                    question: input.question,
                    header: typeof input.header === "string" ? input.header : undefined,
                    options,
                  };
                  const existing = s.pendingQuestions ?? [];
                  // Dedup by header+question in case the same call fires multiple updates
                  const idx = existing.findIndex(
                    (q) => q.question === newQ.question && q.header === newQ.header,
                  );
                  const nextQuestions =
                    idx >= 0
                      ? existing.map((q, i) => (i === idx ? newQ : q))
                      : [...existing, newQ];
                  return { messages, pendingQuestions: nextQuestions, loading: false };
                }

                return { messages };
              });
              continue;
            }

            useChatUIStore.setState((s) => {
              const last = s.messages[s.messages.length - 1];
              if (last && last.role === "assistant") {
                const updated = [...s.messages];
                updated[updated.length - 1] = {
                  ...last,
                  parts: [
                    ...(last.parts ?? []).filter(
                      (p) => !(p.type === "tool" && (p as any).callID === toolPart.callID)
                    ),
                    part,
                  ],
                };
                return { messages: updated };
              }
              return s;
            });
          }
        } else if (ev.type === "session.idle") {
          if (ev.properties.sessionID === _currentSessionId) {
            const state = useChatUIStore.getState();

            // If the session was aborted, skip — don't show "Done" toast
            if (state.aborted) {
              continue;
            }

            // If questions are pending, the user is interacting — don't reset loading
            if (state.pendingQuestions) {
              continue;
            }

            // Convert final assistant message content to HTML via marked
            // Strip echoed user question before converting
            const last = state.messages[state.messages.length - 1];
            if (last && last.role === "assistant") {
              // Skip spurious session.idle fired when a session is first created
              // (before any prompt response has arrived).
              // Only skip when we are NOT actively waiting for a response.
              if (!state.loading && !last.content && (!last.parts || last.parts.length === 0)) {
                continue;
              }
              let rawText = last.content;
              // Find previous user message to strip echo
              const prevIdx = state.messages.length - 2;
              if (prevIdx >= 0) {
                const prevUser = state.messages[prevIdx];
                if (prevUser?.role === "user" && prevUser.content && last.parts) {
                  const rs = replacementSettings();
                  const userText = prevUser.content.trim();
                  const textParts = last.parts.filter((p) => p.type === "text");
                  // Part texts are the raw masked payload — unmask before
                  // comparing against the (original) user echo text.
                  const firstText =
                    textParts.length > 0
                      ? applyReverse(((textParts[0] as any).text ?? ""), rs)
                      : "";
                  if (firstText.trim().startsWith(userText)) {
                    const stripped = firstText.trim().slice(userText.length).trimStart();
                    const restParts = textParts
                      .slice(1)
                      .map((p) => applyReverse((p as any).text ?? "", rs))
                      .join("");
                    rawText = stripped + restParts;
                  }
                }
              }

              // === Azure auto-continue on content-filter refusal ===
              const isRefusal = isAzureRefusal(rawText);

              if (isRefusal && state.azureAutoRetryCount === 0) {
                const isAzure = await isAzureProviderActive();
                if (isAzure) {
                  // Finalize the current assistant message in UI first
                  const refusalHtml = rawText ? await marked(rawText) : "";
                  useChatUIStore.setState((s) => {
                    const updated = [...s.messages];
                    updated[updated.length - 1] = {
                      ...updated[updated.length - 1],
                      content: refusalHtml,
                      completed: true,
                    };
                    return {
                      messages: updated,
                      loading: false,
                      azureAutoRetryCount: 1,
                    };
                  });
                  // Re-check aborted: the user may have clicked abort during
                  // the async isAzureProviderActive() call or between the
                  // finalize setState and this send. doSendMessage
                  // unconditionally clears aborted, so we must guard here.
                  if (!useChatUIStore.getState().aborted) {
                    // Send the auto-reply. Awaiting is safe: promptAsync
                    // schedules the prompt and returns before the model
                    // response arrives. Awaiting also guarantees the new
                    // messages are in the store before the next SSE event.
                    await doSendMessage("続けてください", undefined, undefined, { isAutoReply: true });
                  }
                  continue;
                }
              }

              // Reset counter on a genuine normal response (non-refusal + non-empty)
              if (!isRefusal && rawText.trim()) {
                useChatUIStore.setState({ azureAutoRetryCount: 0 });
              }
              // === end Azure auto-continue ===

              // Try to detect questions in the final text before converting to HTML
              const questionsFromIdle = tryParseQuestions(rawText);
              if (questionsFromIdle) {
                useChatUIStore.setState((s) => {
                  const updated = [...s.messages];
                  updated[updated.length - 1] = {
                    ...updated[updated.length - 1],
                    content: "",
                    completed: true,
                  };
                  return { messages: updated, pendingQuestions: questionsFromIdle, loading: false };
                });
                continue;
              }

              const html = rawText ? await marked(rawText) : "";
              useChatUIStore.setState((s) => {
                const updated = [...s.messages];
                updated[updated.length - 1] = {
                  ...updated[updated.length - 1],
                  content: html,
                  completed: true,
                };
                return { messages: updated, loading: false };
              });
            } else {
              useChatUIStore.setState({ loading: false });
            }
          }
        } else if ((ev as any).type === "question.asked") {
          // opencode (>=1.2.x) asks interactive questions via a dedicated
          // `question.asked` bus event carrying a QuestionRequest:
          //   { id, sessionID, questions: QuestionInfo[], tool? }
          // Older servers may send question payloads that differ from the SDK
          // types, so the properties are read defensively. Without this branch the UI would stay on
          // "Thinking..." forever (no part/idle event ever clears `loading`).
          const props = (ev as any).properties ?? {};
          if (props.sessionID && props.sessionID !== _currentSessionId) continue;
          const rs = replacementSettings();
          const questions: PendingQuestion[] = Array.isArray(props.questions)
            ? props.questions
                .map((q: any): PendingQuestion => ({
                  question: applyReverse(String(q?.question ?? ""), rs),
                  header: typeof q?.header === "string" ? applyReverse(q.header, rs) : undefined,
                  options: Array.isArray(q?.options)
                    ? q.options
                        .map((o: any): QuestionOption => {
                          if (typeof o === "string") return { label: applyReverse(o, rs) };
                          return {
                            label: applyReverse(String(o?.label ?? o?.value ?? ""), rs),
                            description:
                              typeof o?.description === "string"
                                ? applyReverse(o.description, rs)
                                : undefined,
                          };
                        })
                        .filter((o: QuestionOption) => o.label)
                    : [],
                  multiple: q?.multiple === true,
                  custom: q?.custom !== false,
                }))
                .filter((q: PendingQuestion) => q.question)
            : [];
          if (questions.length > 0) {
            _pendingQuestionRequestId =
              typeof props.id === "string" ? props.id : null;
            useChatUIStore.setState({ pendingQuestions: questions, loading: false });
          }
        } else if (
          (ev as any).type === "question.replied" ||
          (ev as any).type === "question.rejected"
        ) {
          // The question was answered/rejected (possibly out-of-band, e.g. via
          // the opencode TUI). Clear our pending card so it doesn't linger; the
          // assistant turn resumes and session.idle will settle `loading`.
          const props = (ev as any).properties ?? {};
          if (props.sessionID && props.sessionID !== _currentSessionId) continue;
          _pendingQuestionRequestId = null;
          if (useChatUIStore.getState().pendingQuestions) {
            useChatUIStore.setState({ pendingQuestions: null });
          }
        } else if (ev.type === "session.error") {
          // Provider/API-level errors (rate limits, auth, etc.) that opencode
          // surfaces out-of-band. Without this handler the UI would stay in
          // the "Thinking..." state forever when session.idle is suppressed.
          const props = (ev as any).properties ?? {};
          if (props.sessionID && props.sessionID !== _currentSessionId) continue;
          applySessionError(props.error);
        } else if (ev.type === "message.updated") {
          // Completion (loading: false) is handled exclusively by session.idle
          // to avoid premature "Done" toast when intermediate messages complete
          // before the full agent loop finishes.
          //
          // However, populate assistant message content from message.updated in
          // case message.part.updated events were not fired (e.g. LLM refusal
          // or very short responses).
          const msgInfo = (ev.properties as any).info;
          // Usage accounting: record cost/tokens for ANY assistant message on
          // this stream (not only the displayed session) so background
          // sessions are counted too. Guarded so a usage bug can never break
          // chat handling. Repeated events for the same message are deduped
          // by upsert inside recordUsage.
          try {
            if (msgInfo && msgInfo.role === "assistant" && msgInfo.id && msgInfo.sessionID && msgInfo.tokens) {
              useOpencodeUsageStore.getState().recordUsage({
                messageID: msgInfo.id,
                sessionID: msgInfo.sessionID,
                providerID: msgInfo.providerID ?? "unknown",
                modelID: msgInfo.modelID ?? "unknown",
                cost: msgInfo.cost ?? 0,
                tokens: msgInfo.tokens,
              });
            }
          } catch (e) {
            console.warn("[opencode][usage] recordUsage failed:", e);
          }
          if (
            msgInfo &&
            msgInfo.role === "assistant" &&
            msgInfo.sessionID === _currentSessionId
          ) {
            // If the assistant message carries an error (e.g. 429 rate limit,
            // provider auth failure), surface it immediately — session.idle
            // may not fire in this case.
            if (msgInfo.error) {
              applySessionError(msgInfo.error);
              continue;
            }
            useChatUIStore.setState((s) => {
              const last = s.messages[s.messages.length - 1];
              if (last && last.role === "assistant" && !last.content && (!last.parts || last.parts.length === 0)) {
                // Extract text from the message's parts array
                const msgParts: any[] = msgInfo.parts ?? [];
                const textContent = msgParts
                  .filter((p: any) => p.type === "text")
                  .map((p: any) => p.text ?? "")
                  .join("");
                if (textContent) {
                  // Unmask for display; parts keep the raw (masked) SDK payload.
                  const displayContent = applyReverse(textContent, replacementSettings());

                  // Detect questions JSON and unlock loading
                  const questions = tryParseQuestions(displayContent);
                  if (questions) {
                    const updated = [...s.messages];
                    updated[updated.length - 1] = {
                      ...last,
                      content: "",
                      parts: msgParts,
                    };
                    return { messages: updated, pendingQuestions: questions, loading: false };
                  }

                  const updated = [...s.messages];
                  updated[updated.length - 1] = {
                    ...last,
                    content: displayContent,
                    parts: msgParts,
                  };
                  return { messages: updated };
                }
              }
              return s;
            });
          }
        }
      }
    } catch (e) {
      console.log("[opencode] SSE stream ended:", e);
    }
  })();
}

/**
 * Custom fetch for the opencode SDK and the connect probes.
 *
 * The WebView's global fetch() obeys the Windows system/WinINET proxy. In
 * proxy environments that routes requests to the local opencode server
 * (127.0.0.1) through an authenticating proxy that never answers a loopback
 * request, so the awaited fetch hangs forever and the UI is stuck on
 * "Connecting...". Tauri's HTTP plugin runs on reqwest, which honors NO_PROXY
 * (loopback is forced direct in the Rust entrypoint) and ignores the WinINET
 * proxy — so every opencode call, including the SSE event stream, connects
 * directly. connectTimeout also guarantees we surface an error instead of
 * hanging if the local server is unreachable.
 */
function opencodeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  // The SDK always passes a Request; other inputs are wrapped for the fetch signature.
  const req = input instanceof Request ? input : new Request(input, init);
  return tauriFetch(req, { connectTimeout: 15000 });
}

/** Loopback probe fetch (reqwest-backed, bypasses the system proxy). */
function probeFetch(url: string): Promise<Response> {
  return tauriFetch(url, { method: "GET", connectTimeout: 8000 });
}

// ─── ensureOpencodeServer ───

/** A started opencode server MDium can connect to. */
interface OpencodeServerHandle {
  baseUrl: string;
  protocol: ServerProtocol;
  password: string;
}

/** Ports tried before giving up when the allocated ones are taken by other processes. */
const MAX_PORT_ATTEMPTS = 5;

/**
 * The installed opencode's generation, from `opencode --version`. Decided
 * before the server starts so that readiness is probed only on that
 * generation's API (see opencode-server-protocol.ts).
 */
async function detectInstalledProtocol(): Promise<ServerProtocol> {
  try {
    const output = await invoke<string>("get_command_version", { name: "opencode" });
    const protocol = protocolFromVersion(output);
    console.log("[opencode] installed version:", output, "->", protocol);
    return protocol;
  } catch (e) {
    console.warn("[opencode] could not read opencode --version, assuming 1.x:", e);
    return "v1";
  }
}

async function ensureOpencodeServer(cwd?: string): Promise<OpencodeServerHandle> {
  const store = useOpencodeServerStore.getState();
  const folderKey = cwd ?? "__default__";

  const existing = store.getServer(folderKey);
  if (existing) {
    const baseUrl = `http://127.0.0.1:${existing.port}`;
    if (
      existing.protocol &&
      existing.password &&
      (await isServerReady(baseUrl, existing.protocol, existing.password, probeFetch))
    ) {
      console.log("[opencode] server already running on", baseUrl);
      return { baseUrl, protocol: existing.protocol, password: existing.password };
    }
    console.warn("[opencode] stale server entry on", baseUrl);
    await store.removeServer(folderKey);
  }

  // The opencode CLI is required to launch the server. Without it, spawning via
  // `cmd /C opencode` would succeed but exit immediately, leaving the connect
  // flow to hang for ~10s. Pre-check and fail fast with a localized notice.
  const opencodeOk = await ensureCommand("opencode", {
    messageKey: "opencodeNotFound",
    promptKey: "openInstallGuide",
    installUrl: OPENCODE_INSTALL_URL,
  });
  if (!opencodeOk) {
    throw new Error(i18n.t("opencodeNotFound", { ns: "common" }));
  }
  const protocol = await detectInstalledProtocol();

  // Skip ports another process already listens on (e.g. a zombie server).
  let port = store.allocatePort(folderKey);
  for (let attempt = 1; attempt < MAX_PORT_ATTEMPTS; attempt++) {
    if (!(await isPortInUse(`http://127.0.0.1:${port}`, probeFetch))) break;
    console.warn("[opencode] port", port, "already occupied, reallocating...");
    await store.removeServer(folderKey);
    port = store.allocatePort(folderKey);
  }

  const baseUrl = `http://127.0.0.1:${port}`;
  const password = generateServerPassword();

  console.log("[opencode] starting server via Tauri... cwd:", cwd, "port:", port, "protocol:", protocol);
  try {
    const pid = await invoke<number>("spawn_background_process", {
      command: "opencode",
      args: ["serve", `--hostname=127.0.0.1`, `--port=${port}`],
      cwd: cwd ?? null,
      env: serverEnv(password),
    });
    console.log("[opencode] spawned server pid:", pid);
    store.registerServer(folderKey, port, pid, { protocol, password });
  } catch (e) {
    console.warn("[opencode] could not auto-start server:", e);
  }

  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (await isServerReady(baseUrl, protocol, password, probeFetch)) {
      console.log("[opencode] server started on", baseUrl, "cwd:", cwd);
      return { baseUrl, protocol, password };
    }
  }

  return { baseUrl, protocol, password };
}

/**
 * A client for the server's generation: the 1.x SDK client for opencode 1.x,
 * or the compat client that presents opencode 2.x through the same surface.
 * Both authenticate with the password MDium started the server with.
 */
function createServerClient(server: OpencodeServerHandle): OpencodeClientLike {
  const authorization = basicAuthHeader(server.password);
  if (server.protocol === "v2") {
    return createCompatClient({ baseUrl: server.baseUrl, authorization, fetch: opencodeFetch });
  }
  return createOpencodeClient({
    baseUrl: server.baseUrl,
    fetch: opencodeFetch,
    headers: { authorization },
  });
}

// ─── Module-level actions ───

function doDisconnect() {
  if (_abort) {
    _abort.abort();
    _abort = null;
  }
  _client = null;
  _connectedFolder = undefined;
  _currentSessionId = null;
  _connectLock = false;
  _pendingFolder = null;
  _pendingQuestionRequestId = null;
  useChatUIStore.setState({
    connected: false,
    connecting: false,
    messages: [],
    loading: false,
    sessions: [],
    currentSessionId: null,
    error: null,
    pendingQuestions: null,
    azureAutoRetryCount: 0,
  });
}

// ─── Auto-install builtin tools, skills and agents ───
async function ensureBuiltinFiles(): Promise<void> {
  const home = await invoke<string>("get_home_dir");
  const sep = home.includes("\\") ? "\\" : "/";
  const configDir = `${home}${sep}.config${sep}opencode`;
  const toolsDir = `${configDir}${sep}tools`;

  // Older versions registered an `mdium-vba` MCP server whose files are gone;
  // drop the entry before the server starts so opencode does not try to run it.
  if (!_legacyMcpCleanupDone) {
    _legacyMcpCleanupDone = true;
    try {
      if (await removeLegacyVbaMcpServer()) console.log("[opencode] removed legacy mdium-vba MCP entry");
    } catch (e) {
      console.warn("[opencode] failed to remove legacy mdium-vba MCP entry:", e);
    }
  }

  // Builtin tools carry a `mdium-tool-version` marker; files without one are
  // user-authored and never touched.
  for (const entry of Object.values(BUILTIN_CUSTOM_TOOLS)) {
    const toolPath = `${toolsDir}${sep}${entry.fileName}`;
    const wanted = builtinVersion(entry.content, TOOL_VERSION_RE) ?? "0";
    const existing = await invoke<string>("read_text_file", { path: toolPath }).catch(() => null);
    if (!shouldWriteBuiltinFile(existing, wanted, TOOL_VERSION_RE)) continue;
    try {
      await invoke("write_tool_file", { baseDir: toolsDir, fileName: entry.fileName, content: entry.content });
      console.log(`[opencode] installed builtin tool: ${toolPath}`);
    } catch (e) {
      console.warn(`[opencode] failed to install tool ${entry.fileName}:`, e);
    }
  }

  // opencode 2.x loads tools only from plugins: the same builtin tools as a
  // plugin folder MDium owns (opencode 1.x ignores plugin folders). Rewrite a
  // file only when its content differs.
  const pluginDir = `${configDir}${sep}plugins${sep}${V2_PLUGIN_DIR_NAME}`;
  for (const file of buildV2PluginFiles(Object.values(BUILTIN_CUSTOM_TOOLS))) {
    const filePath = `${pluginDir}${sep}${file.path.split("/").join(sep)}`;
    const existing = await invoke<string>("read_text_file", { path: filePath }).catch(() => null);
    if (existing === file.content) continue;
    try {
      await invoke("write_text_file_with_dirs", { path: filePath, content: file.content });
      console.log(`[opencode] installed 2.x plugin file: ${filePath}`);
    } catch (e) {
      console.warn(`[opencode] failed to install 2.x plugin file ${file.path}:`, e);
    }
  }

  // Builtin skills: same marker rule (plus the old marker-less vba skill,
  // which is upgraded), and a user-disabled skill (SKILL.md.disabled) is
  // left alone entirely.
  for (const skill of Object.values(BUILTIN_SKILLS)) {
    const skillPath = `${configDir}${sep}skills${sep}${skill.name}${sep}SKILL.md`;
    const disabled = await invoke<string>("read_text_file", { path: `${skillPath}.disabled` }).catch(() => null);
    if (disabled !== null) continue;
    const existing = await invoke<string>("read_text_file", { path: skillPath }).catch(() => null);
    if (!shouldWriteBuiltinSkill(existing, String(skill.version))) continue;
    try {
      await invoke("write_skill", {
        baseDir: configDir,
        dirName: skill.name,
        content: buildSkillMd(skill.name, skill.description, skill.content, skill.version),
      });
      console.log(`[opencode] installed builtin skill: ${skillPath}`);
    } catch (e) {
      console.warn(`[opencode] failed to install skill ${skill.name}:`, e);
    }
  }

  for (const [name, entry] of Object.entries(BUILTIN_AGENTS)) {
    if (!entry.agentMd) continue;
    const agentPath = `${configDir}${sep}agents${sep}${name}.md`;
    // Overwrite when missing OR when the on-disk copy predates the current
    // builtin version (so existing users pick up the folder_glob/grep change).
    const versionMatch = entry.agentMd.match(/mdium-agent-version:\s*(\d+)/);
    const wantVersion = versionMatch ? versionMatch[1] : null;
    let needsWrite = false;
    try {
      const existing = await invoke<string>("read_text_file", { path: agentPath });
      const existingVersion = existing.match(/mdium-agent-version:\s*(\d+)/)?.[1] ?? null;
      needsWrite = wantVersion ? existingVersion !== wantVersion : false;
    } catch {
      needsWrite = true;
    }
    if (!needsWrite) continue;
    try {
      await invoke("write_text_file_with_dirs", { path: agentPath, content: entry.agentMd });
      console.log(`[opencode] wrote builtin agent file: ${agentPath}`);
    } catch (e) {
      console.warn(`[opencode] failed to write agent file ${name}.md:`, e);
    }
  }
}

export async function doConnect(folderPath?: string) {
  if (_connectLock) {
    // Save the latest requested folder so we can reconnect after the current attempt
    _pendingFolder = { path: folderPath };
    return;
  }

  if (_client && _connectedFolder === folderPath) {
    useChatUIStore.setState({ connected: true });
    return;
  }

  if (_client) {
    doDisconnect();
  }

  _connectLock = true;
  _pendingFolder = null;
  useChatUIStore.setState({ connecting: true, error: null });

  try {
    // Auto-register builtin agents before starting the server
    if (folderPath) {
      await ensureBuiltinFiles();
    }

    const server = await ensureOpencodeServer(folderPath);
    const baseUrl = server.baseUrl;
    const client = createServerClient(server);
    _client = client;
    _connectedFolder = folderPath;

    const testRes = await client.session.list();
    console.log("[opencode] session.list test:", testRes.data, testRes.error);
    if (testRes.error) {
      // A server that answers with errors is not usable; do not show "connected".
      throw new Error(`opencode server error: ${describeRequestError(testRes)}`);
    }
    useChatUIStore.setState({ connected: true });

    // Fetch available agents
    try {
      const agentsRes = await client.app.agents();
      const agents = (agentsRes.data as any) ?? [];
      useChatUIStore.setState({
        availableAgents: agents
          .filter((a: any) => {
            const mode = a.mode ?? "all";
            if (mode === "subagent") return false;
            if (a.hidden) return false;
            return true;
          })
          .map((a: any) => ({
            name: a.name,
            description: a.description ?? "",
          })),
      });
    } catch {
      // Non-critical — dropdown will show default options
    }

    console.log("[opencode] connected to", baseUrl, "for folder:", folderPath);

    // Write the HTTP bridge sidecar so the rag_search tool can call back into mdium.
    syncRagBridgeSidecar().catch((e) => {
      console.warn("[rag-bridge] sidecar write failed:", e);
    });

    // Subscribe to SSE events (await ensures connection is ready before returning)
    const ac = new AbortController();
    _abort = ac;
    const sseResult = await client.event.subscribe(undefined, { signal: ac.signal });
    processSSEStream(sseResult.stream);
  } catch (e: any) {
    console.error("[opencode] connect failed:", e);
    useChatUIStore.setState({
      error: e.message ?? String(e),
      connected: false,
    });
  } finally {
    useChatUIStore.setState({ connecting: false });
    _connectLock = false;

    // If a different folder was requested while we were connecting, reconnect now
    // (TypeScript can't track that _pendingFolder may be set by concurrent async calls)
    const pending = _pendingFolder as { path: string | undefined } | null;
    if (pending !== null) {
      _pendingFolder = null;
      doConnect(pending.path);
    }
  }
}

/**
 * Resolve once the client for `folderPath` is connected. doConnect returns
 * early while another connect is in flight, so callers that need the client
 * (e.g. loading a session) wait here instead of treating "no client yet" as a
 * failure. Aborting the signal stops waiting and resolves.
 */
export function waitForConnection(folderPath: string | undefined, signal?: AbortSignal): Promise<void> {
  const ready = () => !!_client && _connectedFolder === folderPath && useChatUIStore.getState().connected;
  if (ready() || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      unsubscribe();
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const unsubscribe = useChatUIStore.subscribe(() => {
      if (ready()) finish();
    });
    signal?.addEventListener("abort", finish);
  });
}

async function ensureSessionId(title: string): Promise<string | null> {
  if (_currentSessionId) return _currentSessionId;
  if (!_client) return null;

  try {
    // Mask before it leaves the app: the title is persisted server-side by opencode.
    const maskedTitle = applyForward(title.slice(0, 50), replacementSettings());
    const res = await _client.session.create({ title: maskedTitle });
    console.log("[opencode] session.create res:", res.data, res.error);
    if (res.error) {
      useChatUIStore.setState({ error: `Failed to create session: ${describeRequestError(res)}` });
      return null;
    }
    const data = res.data as any;
    let sessionId: string | null = null;
    if (data?.id) {
      sessionId = data.id;
    } else if (data && typeof data === "object") {
      const keys = Object.keys(data);
      for (const key of keys) {
        const val = data[key];
        if (typeof val === "string" && key.toLowerCase().includes("id")) {
          sessionId = val;
          break;
        }
        if (typeof val === "object" && val?.id) {
          sessionId = val.id;
          break;
        }
      }
    }
    if (!sessionId) {
      useChatUIStore.setState({ error: "Failed to create session" });
      console.error("[opencode] no session ID in:", data);
      return null;
    }
    _currentSessionId = sessionId;
    useChatUIStore.setState({ currentSessionId: sessionId });
    console.log("[opencode] created session:", sessionId);
    return sessionId;
  } catch (e: any) {
    console.error("[opencode] session.create failed:", e);
    useChatUIStore.setState({ error: e.message ?? String(e) });
    return null;
  }
}

interface SendOptions {
  isAutoReply?: boolean;
}

/**
 * Ensure the active opencode client is the one for the folder that is active
 * RIGHT NOW. The hook's auto-connect effect is debounced (500ms), so without
 * this a message sent immediately after a folder switch could be delivered to
 * the previous folder's server — and its tools (folder_glob/grep) would then
 * run against the wrong folder. Reconnecting here keeps the agent's server and
 * the active-folder scope consistent.
 */
async function ensureConnectedToActiveFolder(): Promise<void> {
  const active = useTabStore.getState().activeFolderPath || undefined;
  if (active && _connectedFolder !== active) {
    await doConnect(active);
  }
}

export async function doSendMessage(
  text: string,
  agentOverride?: string,
  images?: ImageAttachment[],
  options?: SendOptions,
) {
  if (!text.trim() && (!images || images.length === 0)) return;
  // A user message starts a fresh vba_run budget for the bound workbook. The
  // stall watchdog's automatic reply is not a new instruction, so it keeps it.
  if (!options?.isAutoReply) {
    await resetVbaRunBudgetForSession(useChatUIStore.getState().currentSessionId);
  }
  await ensureConnectedToActiveFolder();
  if (!_client) return;

  // A fresh prompt supersedes any pending question request.
  _pendingQuestionRequestId = null;

  // L1: inject active tab context into every user message payload (SDK call only)
  const wrappedText = applyForward(wrapWithMdiumContext(text, useTabStore.getState().getActiveTab()?.filePath), replacementSettings());

  useChatUIStore.setState({ error: null });
  const sessionId = await ensureSessionId(text || "image");
  if (!sessionId) return;

  // Build display text using original text (not wrapped) for clean UI echo
  const displayText = images && images.length > 0
    ? `${text}${text ? " " : ""}[${images.map((img) => img.filename).join(", ")}]`
    : text;

  useChatUIStore.setState((s) => ({
    messages: [
      ...s.messages,
      {
        role: "user" as const,
        content: displayText,
        isAutoReply: options?.isAutoReply ?? false,
      },
      { role: "assistant" as const, content: "", parts: [] },
    ],
    loading: true,
    pendingQuestions: null,
    aborted: false,
    stallNotice: false,
  }));
  startWatchdog();

  try {
    const agent = agentOverride ?? useChatUIStore.getState().selectedAgent ?? undefined;

    // Build parts array using wrappedText for the SDK payload
    const parts: Array<TextPartInput | FilePartInput> = [];
    if (wrappedText.trim()) {
      parts.push({ type: "text", text: wrappedText });
    }
    if (images) {
      for (const img of images) {
        parts.push({
          type: "file",
          mime: img.mime,
          url: img.dataUrl,
          filename: img.filename,
        });
      }
    }

    const res = await _client.session.promptAsync({
      sessionID: sessionId,
      ...(agent ? { agent } : {}),
      parts,
    });
    console.log("[opencode] promptAsync res:", res.data, res.error);
    if (res.error) {
      throw new Error(JSON.stringify(res.error));
    }
  } catch (e: any) {
    console.error("[opencode] prompt failed:", e);
    useChatUIStore.setState((s) => {
      const last = s.messages[s.messages.length - 1];
      const msgs =
        last?.role === "assistant" && !last.content
          ? s.messages.slice(0, -1)
          : s.messages;
      return { error: e.message ?? String(e), loading: false, messages: msgs };
    });
  }
}

export async function doAbortSession() {
  if (!_client || !_currentSessionId) return;
  // Set aborted BEFORE the API call so that the SSE session.idle handler
  // (which may fire before the await resolves) won't trigger a "Done" toast.
  useChatUIStore.setState({ aborted: true });
  try {
    await _client.session.abort({ sessionID: _currentSessionId });
  } catch (e: any) {
    console.error("[opencode] abort failed:", e);
  } finally {
    stopWatchdog();
    _pendingQuestionRequestId = null;
    useChatUIStore.setState({ loading: false, pendingQuestions: null, stallNotice: false });
  }
}

/**
 * Submit answers to a pending opencode question.
 *
 * `answers[i]` holds the selected option labels (or a single free-text entry)
 * for question `i`, in order. When the questions came from a `question.asked`
 * event we reply through `question.reply` (POST /question/{id}/reply); otherwise (legacy question tool or
 * inline-JSON questions) we fall back to sending the answer as a normal prompt.
 */
export async function doAnswerQuestions(answers: string[][]) {
  const reqId = _pendingQuestionRequestId;

  if (!reqId || !_client) {
    // Legacy fallback: no question request to reply to — send as a prompt.
    const flat = answers.map((a) => a.join(", ")).filter(Boolean);
    const text =
      flat.length <= 1
        ? (flat[0] ?? "")
        : flat.map((a, i) => `${i + 1}. ${a}`).join("\n");
    useChatUIStore.setState({ pendingQuestions: null });
    if (text.trim()) await doSendMessage(text);
    return;
  }

  _pendingQuestionRequestId = null;
  // Replying to a question is a user action: start a fresh vba_run budget.
  await resetVbaRunBudgetForSession(useChatUIStore.getState().currentSessionId);
  useChatUIStore.setState({
    pendingQuestions: null,
    loading: true,
    aborted: false,
    stallNotice: false,
  });
  startWatchdog();
  try {
    const res = await _client.question.reply({
      requestID: reqId,
      answers: answers.map((group) =>
        group.map((a) => applyForward(a, replacementSettings())),
      ),
    });
    if (res.error) {
      throw new Error(`question reply failed: ${res.response?.status ?? JSON.stringify(res.error)}`);
    }
  } catch (e: any) {
    console.error("[opencode] question reply failed:", e);
    stopWatchdog();
    useChatUIStore.setState({ loading: false, error: e?.message ?? String(e) });
  }
}

/**
 * Dismiss a pending opencode question without answering. For `question.asked`
 * requests this calls `question.reject` (POST /question/{id}/reject); legacy questions are simply
 * cleared from the UI.
 */
export async function doRejectQuestions() {
  const reqId = _pendingQuestionRequestId;
  _pendingQuestionRequestId = null;
  useChatUIStore.setState({ pendingQuestions: null });

  if (!reqId || !_client) return;

  useChatUIStore.setState({ loading: true, aborted: false, stallNotice: false });
  startWatchdog();
  try {
    const res = await _client.question.reject({ requestID: reqId });
    if (res.error) {
      throw new Error(`question reject failed: ${res.response?.status ?? JSON.stringify(res.error)}`);
    }
  } catch (e: any) {
    console.error("[opencode] question reject failed:", e);
    stopWatchdog();
    useChatUIStore.setState({ loading: false, error: e?.message ?? String(e) });
  }
}

export async function doExecuteCommand(commandName: string, args?: string) {
  await ensureConnectedToActiveFolder();
  if (!_client) return;

  useChatUIStore.setState({ error: null });
  const sessionId = await ensureSessionId(`/${commandName}`);
  if (!sessionId) return;

  const displayText = `/${commandName}${args ? ` ${args}` : ""}`;

  // Track generate-video-scenario output path for auto-open
  if (commandName === "generate-video-scenario" && args) {
    // Extract quoted paths or whitespace-separated tokens
    const quoted = [...args.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    if (quoted.length >= 2) {
      _pendingVideoOutput = quoted[quoted.length - 1];
    } else {
      const parts = args.trim().split(/\s+/);
      if (parts.length >= 2) {
        _pendingVideoOutput = parts[parts.length - 1];
      }
    }
  }

  useChatUIStore.setState((s) => ({
    messages: [
      ...s.messages,
      { role: "user" as const, content: displayText },
      { role: "assistant" as const, content: "", parts: [] },
    ],
    loading: true,
    pendingQuestions: null,
    aborted: false,
    stallNotice: false,
  }));
  startWatchdog();

  try {
    const res = await _client.session.command({
      sessionID: sessionId,
      command: commandName,
      arguments: args ? applyForward(args, replacementSettings()) : "",
    });
    console.log("[opencode] session.command res:", res.data, res.error);
    if (res.error) {
      throw new Error(JSON.stringify(res.error));
    }
  } catch (e: any) {
    console.error("[opencode] executeCommand failed:", e);
    useChatUIStore.setState((s) => {
      const last = s.messages[s.messages.length - 1];
      const msgs =
        last?.role === "assistant" && !last.content
          ? s.messages.slice(0, -1)
          : s.messages;
      return { error: e.message ?? String(e), loading: false, messages: msgs };
    });
  }
}

export async function doCreateNewSession() {
  _currentSessionId = null;
  _pendingQuestionRequestId = null;
  // A turn of the previous session may still be running; its spinner, stall
  // notice and watchdog must not carry over into the fresh session (the
  // generation bump also invalidates an in-flight stall give-up).
  stopWatchdog();
  _watchdogGeneration++;
  useChatUIStore.setState({
    messages: [],
    currentSessionId: null,
    error: null,
    pendingQuestions: null,
    azureAutoRetryCount: 0,
    loading: false,
    stallNotice: false,
  });
}

export async function doLoadSession(sessionId: string) {
  if (!_client) return;
  useChatUIStore.setState({ error: null, loading: true });
  try {
    const res = await _client.session.messages({ sessionID: sessionId });
    console.log("[opencode] session.messages res:", res.data);
    if (res.data) {
      const raw = res.data as any;
      const msgArray = Array.isArray(raw) ? raw : [];
      // Rebuild this session's usage totals for the toolbar readout.
      // Daily aggregates are NOT touched here — they accumulate from live
      // events only, so reloading history never double counts.
      try {
        useOpencodeUsageStore
          .getState()
          .setSessionTotals(
            sessionId,
            sessionTotalsFromMessageInfos(msgArray.map((m: any) => m.info ?? m)),
          );
      } catch (e) {
        console.warn("[opencode][usage] session totals rebuild failed:", e);
      }
      const loaded: OpencodeMessage[] = [];
      for (const msg of msgArray) {
        const info = (msg.info ?? msg) as Message;
        const parts = msg.parts ?? [];
        const textParts = parts.filter((p: any) => p.type === "text");
        const rs = replacementSettings();
        const textContent = applyReverse(
          textParts.map((p: any) => p.text ?? "").join(""),
          rs,
        );
        const html =
          info.role === "assistant"
            ? await marked(textContent)
            : stripMdiumContext(textContent);

        // Merge consecutive assistant messages so tool parts are grouped
        const prev = loaded[loaded.length - 1];
        if (info.role === "assistant" && prev?.role === "assistant") {
          prev.parts = [...(prev.parts ?? []), ...parts];
          // Append text content
          if (textContent) {
            const prevTextParts = (prev.parts ?? []).filter((p: any) => p.type === "text");
            const prevTextContent = applyReverse(
              prevTextParts.map((p: any) => p.text ?? "").join(""),
              rs,
            );
            prev.content = await marked(prevTextContent);
          }
        } else {
          loaded.push({ role: info.role, content: html, parts, completed: true });
        }
      }
      _currentSessionId = sessionId;
      _pendingQuestionRequestId = null;
      useChatUIStore.setState({
        messages: loaded,
        currentSessionId: sessionId,
        pendingQuestions: null,
        azureAutoRetryCount: 0,
      });
    }
  } catch (e: any) {
    console.error("[opencode] loadSession failed:", e);
    useChatUIStore.setState({ error: e.message ?? String(e) });
  } finally {
    useChatUIStore.setState({ loading: false });
  }
}

async function doDeleteSession(sessionId: string) {
  if (!_client) return;
  try {
    await _client.session.delete({ sessionID: sessionId });
    useChatUIStore.setState((s) => ({
      sessions: s.sessions.filter((ss) => ss.id !== sessionId),
    }));
    if (_currentSessionId === sessionId) {
      _currentSessionId = null;
      useChatUIStore.setState({
        messages: [],
        currentSessionId: null,
        azureAutoRetryCount: 0,
      });
    }
  } catch (e: any) {
    console.error("[opencode] deleteSession failed:", e);
    useChatUIStore.setState({ error: e.message ?? String(e) });
  }
}

async function doGetSessionHistory() {
  if (!_client) return;
  try {
    const res = await _client.session.list();
    const raw = res.data as any;
    console.log("[opencode] session.list raw:", raw);
    if (!raw) return;

    let sessionArray: any[];
    if (Array.isArray(raw)) {
      sessionArray = raw;
    } else if (typeof raw === "object") {
      sessionArray = Object.entries(raw).map(([key, val]) => {
        if (typeof val === "object" && val !== null && "id" in (val as any)) {
          return val;
        }
        return { id: key, ...(val as any) };
      });
    } else {
      sessionArray = [];
    }
    const rs = replacementSettings();
    const list: OpencodeSessionInfo[] = sessionArray
      .filter((s) => s && typeof s === "object")
      .map((s) => ({
        id: s.id ?? "",
        title: s.title
          ? applyReverse(s.title, rs)
          : s.id
            ? String(s.id).slice(0, 8)
            : "untitled",
        createdAt: s.time?.created ?? 0,
        updatedAt: s.time?.updated ?? 0,
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    useChatUIStore.setState({ sessions: list });
  } catch (e: any) {
    console.error("[opencode] getSessionHistory failed:", e);
    useChatUIStore.setState({ error: e.message ?? String(e) });
  }
}

// ─── React hook (thin wrapper) ───

export function useOpencodeChat(folderPath?: string): UseOpencodeChatResult {
  const {
    connected,
    connecting,
    error,
    messages,
    loading,
    stallNotice,
    sessions,
    currentSessionId,
    pendingQuestions,
    selectedAgent,
    availableAgents,
    useMdContext,
  } = useChatUIStore();

  const folderPathRef = useRef(folderPath);
  folderPathRef.current = folderPath;

  const connect = useCallback(async () => {
    await doConnect(folderPathRef.current);
  }, []);

  const disconnect = useCallback(() => {
    doDisconnect();
  }, []);

  const abortSession = useCallback(async () => {
    await doAbortSession();
  }, []);

  const sendMessage = useCallback(async (text: string, agent?: string, images?: ImageAttachment[]) => {
    await doSendMessage(text, agent, images);
  }, []);

  const answerQuestions = useCallback(async (answers: string[][]) => {
    await doAnswerQuestions(answers);
  }, []);

  const rejectQuestions = useCallback(async () => {
    await doRejectQuestions();
  }, []);

  const executeCommand = useCallback(async (commandName: string, args?: string) => {
    await doExecuteCommand(commandName, args);
  }, []);

  const createNewSession = useCallback(async () => {
    await doCreateNewSession();
  }, []);

  const loadSession = useCallback(async (sessionId: string) => {
    await doLoadSession(sessionId);
  }, []);

  const deleteSession = useCallback(async (sessionId: string) => {
    await doDeleteSession(sessionId);
  }, []);

  const getSessionHistory = useCallback(async () => {
    await doGetSessionHistory();
  }, []);

  const setSelectedAgent = useCallback((value: string | null) => {
    useChatUIStore.setState({ selectedAgent: value });
  }, []);

  const setUseMdContext = useCallback((value: boolean) => {
    useChatUIStore.setState({ useMdContext: value });
  }, []);

  // Auto-connect when folderPath changes (deferred to avoid render storm on folder switch)
  useEffect(() => {
    if (!folderPath) return;
    const timer = setTimeout(() => {
      doConnect(folderPath);
    }, 500);
    return () => clearTimeout(timer);
  }, [folderPath]);

  return {
    connected,
    connecting,
    error,
    messages,
    loading,
    stallNotice,
    sessions,
    currentSessionId,
    pendingQuestions,
    selectedAgent,
    setSelectedAgent,
    availableAgents,
    useMdContext,
    setUseMdContext,
    connect,
    disconnect,
    abortSession,
    sendMessage,
    answerQuestions,
    rejectQuestions,
    executeCommand,
    createNewSession,
    loadSession,
    deleteSession,
    getSessionHistory,
  };
}
