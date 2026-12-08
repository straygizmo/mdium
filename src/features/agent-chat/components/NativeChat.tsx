import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { marked } from "marked";
import DOMPurify from "dompurify";
import type { AgentProvider, AgentSessionSummary } from "@/shared/types/agent-runner";
import { chatKey, emptyChat, useAgentChatStore, type ChatEntry } from "../agent-chat-store";
import "@/features/claude-config/components/ClaudePanel.css";
// Chat layout and message styles are shared with the opencode chat so every provider looks the same.
import "@/features/opencode-config/components/OpencodeChat.css";

interface Props {
  folder: string;
  provider: AgentProvider;
  /** Config badges (MCP, skills, ...) shown under the toolbar, like the opencode chat. */
  badges?: ReactNode;
}

const ERROR_KEYS: Record<string, string> = {
  RUNNER_EXITED: "errorRunnerExited",
  TIMEOUT: "errorTimeout",
  CODEX_NOT_FOUND: "errorNotFound",
  COPILOT_NOT_FOUND: "errorNotFound",
  COPILOT_DISCONNECTED: "errorCopilotDisconnected",
  RUNNER_START_TIMEOUT: "errorRunnerStartTimeout",
  SESSION_CLOSED: "errorSessionUnavailable",
  SESSION_EXISTS: "errorSessionUnavailable",
  NO_SESSION: "errorSessionUnavailable",
  TURN_IN_PROGRESS: "errorSessionUnavailable",
  LIST_UNSUPPORTED: "errorSessionUnavailable",
};

function EntryView({ entry }: { entry: ChatEntry }) {
  const { t } = useTranslation("agent-chat");
  if (entry.role === "error") {
    const key = ERROR_KEYS[entry.text];
    return <div className="claude-chat__error">{key ? t(key) : t("errorGeneric", { message: entry.text })}</div>;
  }
  if (entry.role === "tool") {
    return (
      <div className="claude-chat__text agent-chat__tool">
        {entry.text}
        {entry.ok === false && <span className="agent-chat__tool-failed"> ({t("toolFailed")})</span>}
      </div>
    );
  }
  if (entry.role === "assistant") return <AssistantMessage text={entry.text} />;
  return (
    <div className="oc-chat__msg oc-chat__msg--user">
      <div className="oc-chat__msg-content">{entry.text}</div>
    </div>
  );
}

/** Assistant reply rendered as Markdown, like the opencode chat. */
function AssistantMessage({ text }: { text: string }) {
  const html = useMemo(() => DOMPurify.sanitize(marked.parse(text, { async: false }) as string), [text]);
  return (
    <div className="oc-chat__msg oc-chat__msg--assistant">
      <div className="oc-chat__msg-content" dangerouslySetInnerHTML={{ __html: html }} />
    </div>
  );
}

export function NativeChat({ folder, provider, badges }: Props) {
  const { t, i18n } = useTranslation("agent-chat");
  const chat = useAgentChatStore((s) => s.chats[chatKey(folder, provider)] ?? emptyChat);
  const { send, cancel, newSession, respondPermission, listSessions } = useAgentChatStore.getState();
  const [input, setInput] = useState("");
  const [history, setHistory] = useState<AgentSessionSummary[] | null>(null);
  const [historyError, setHistoryError] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);

  const pendingPermission = chat.pendingPermissions[0];

  useEffect(() => {
    bottomRef.current?.scrollIntoView?.({ block: "end" });
  }, [chat.entries, pendingPermission]);

  const busy = chat.status !== "idle";
  const submit = () => {
    const text = input.trim();
    if (!text || busy) return;
    // Keep the text in the input until the send actually succeeds, so a
    // failed send (e.g. the runner is unavailable) leaves it in place for
    // the user to retry instead of silently discarding it.
    void send(folder, provider, text).then((ok) => {
      if (ok) setInput("");
    });
  };

  return (
    <div className="oc-chat">
      <div className="oc-chat__toolbar">
        <button type="button" className="oc-chat__toolbar-btn" onClick={() => void newSession(folder, provider)} disabled={busy} title={t("newSession")} aria-label={t("newSession")}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
            <polyline points="14 2 14 8 20 8" />
            <line x1="12" y1="18" x2="12" y2="12" />
            <line x1="9" y1="15" x2="15" y2="15" />
          </svg>
        </button>
        {provider === "copilot" && (
          <button
            type="button"
            className="oc-chat__toolbar-btn"
            disabled={busy}
            title={t("history")}
            aria-label={t("history")}
            onClick={() => {
              setHistoryError(false);
              void listSessions(folder, provider)
                .then(setHistory)
                .catch(() => {
                  setHistoryError(true);
                  setHistory([]);
                });
            }}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="10" />
              <polyline points="12 6 12 12 16 14" />
            </svg>
          </button>
        )}
        {chat.status === "starting" && <span className="agent-chat__status">{t("starting")}</span>}
        {chat.status === "running" && <span className="agent-chat__status">{t("running")}</span>}
      </div>

      {badges}

      <div className="oc-chat__messages agent-chat__messages">
        {chat.entries.map((entry) => <EntryView key={entry.id} entry={entry} />)}
        {pendingPermission && (
          <div className="claude-permission">
            <div className="claude-permission__title">{t("permissionTitle")}</div>
            <div className="claude-permission__tool">{t(`permissionKind_${pendingPermission.request.kind}`)}</div>
            <pre className="claude-permission__input">{pendingPermission.request.summary}</pre>
            <div className="claude-permission__actions">
              <button type="button" className="claude-permission__btn claude-permission__btn--allow" onClick={() => void respondPermission(folder, provider, true)}>
                {t("allow")}
              </button>
              <button type="button" className="claude-permission__btn" onClick={() => void respondPermission(folder, provider, false)}>
                {t("deny")}
              </button>
            </div>
          </div>
        )}
        <div ref={bottomRef} />
      </div>

      <div className="oc-chat__input-area agent-chat__input-area">
        <div className="oc-chat__input-wrapper">
          <textarea
            className="oc-chat__input"
            aria-label={t("placeholder")}
            placeholder={t("placeholder")}
            rows={2}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                submit();
              }
            }}
          />
          <div className="oc-chat__input-actions">
            {chat.status === "running" ? (
              <button type="button" className="oc-chat__send" onClick={() => void cancel(folder, provider)} title={t("stop")} aria-label={t("stop")}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                  <rect x="6" y="6" width="12" height="12" rx="1" />
                </svg>
              </button>
            ) : (
              <button type="button" className="oc-chat__send" onClick={submit} disabled={busy || !input.trim()} title={t("send")} aria-label={t("send")}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="m14 10l-3 3m9.288-9.969a.535.535 0 0 1 .68.681l-5.924 16.93a.535.535 0 0 1-.994.04l-3.219-7.242a.54.54 0 0 0-.271-.271l-7.242-3.22a.535.535 0 0 1 .04-.993z"/>
                </svg>
              </button>
            )}
          </div>
        </div>
      </div>

      {history && (
        <div className="claude-chat__overlay" onClick={() => setHistory(null)}>
          <div className="claude-chat__dialog" onClick={(e) => e.stopPropagation()}>
            <div className="claude-chat__dialog-header">
              <span>{t("history")}</span>
              <button type="button" className="claude-chat__dialog-close" onClick={() => setHistory(null)} aria-label={t("close")}>×</button>
            </div>
            {historyError ? (
              <div className="claude-chat__history-empty">{t("historyError")}</div>
            ) : history.length === 0 ? (
              <div className="claude-chat__history-empty">{t("noHistory")}</div>
            ) : (
              <ul className="claude-chat__history-list">
                {history.map((s) => (
                  <li key={s.nativeSessionId}>
                    <button
                      type="button"
                      className="claude-chat__history-item"
                      onClick={() => { setHistory(null); void newSession(folder, provider, s.nativeSessionId); }}
                    >
                      <div className="claude-chat__history-title">{s.title ?? s.nativeSessionId}</div>
                      {s.updatedAt && <div className="claude-chat__history-meta">{new Date(s.updatedAt).toLocaleString(i18n.language)}</div>}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
