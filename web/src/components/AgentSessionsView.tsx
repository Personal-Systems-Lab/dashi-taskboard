import { useCallback, useEffect, useMemo, useState } from "react";

import {
  getAgyHistoryOverview,
  getAgyHistorySession,
  listAgyHistorySessions,
  listAgyHistoryTrash,
  listAgyTaskLogs,
  purgeAgyHistorySession,
  readAgyTaskLog,
  restoreAgyHistorySession,
  trashAgyHistorySession,
  type AgyHistoryEvent,
  type AgyHistoryOverview,
  type AgyHistorySession,
  type AgyHistorySessionDetail,
  type AgyHistoryStatus,
  type AgyHistoryTrashItem,
  type AgyTaskLogContent,
  type AgyTaskLogItem,
} from "../api";
import "./AgentSessionsView.css";

type Text = (chinese: string, english: string) => string;
type ViewTab = "sessions" | "trash";

function sessionKey(profile: string, id: string) {
  return profile + ":" + id;
}

function formatDate(value: string | null, locale: string) {
  if (!value) return "—";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return value;
  return new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function formatBytes(value: number) {
  if (!Number.isFinite(value) || value <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return size.toFixed(unit === 0 ? 0 : 1) + " " + units[unit];
}

function statusLabel(status: AgyHistoryStatus, text: Text) {
  switch (status) {
    case "Active": return text("运行中", "Active");
    case "Completed": return text("已完成", "Completed");
    case "Failed": return text("失败", "Failed");
    case "Interrupted": return text("已中断", "Interrupted");
    case "Stale / Unknown": return text("可能已中断", "Stale / Unknown");
    default: return text("未知", "Unknown");
  }
}

function statusClass(status: AgyHistoryStatus) {
  switch (status) {
    case "Active": return "active";
    case "Completed": return "completed";
    case "Failed": return "failed";
    case "Interrupted": return "interrupted";
    case "Stale / Unknown": return "stale";
    default: return "unknown";
  }
}

function EventItem({ event, text }: { event: AgyHistoryEvent; text: Text }) {
  const role = event.type === "USER_INPUT"
    ? text("用户", "User")
    : event.type === "PLANNER_RESPONSE"
      ? text("Agent", "Agent")
      : event.type === "GENERIC"
        ? text("工具", "Tool")
        : event.type === "ERROR_MESSAGE"
          ? text("错误", "Error")
          : text("系统", "System");
  return (
    <article className={"agy-event agy-event-" + event.type.toLowerCase()}>
      <div className="agy-event-heading">
        <span className="agy-event-role">{role}</span>
        <span className="agy-event-type">{event.type}</span>
        <span className="agy-event-time">{formatDate(event.createdAt, navigator.language)}</span>
        {event.status && <span className={"agy-event-status " + statusClass(
          event.status === "RUNNING" ? "Active" : event.status === "ERROR" ? "Failed" : "Unknown",
        )}>{event.status}</span>}
      </div>
      {event.content && <div className="agy-event-content">{event.content}</div>}
      {event.error && <div className="agy-event-error">{event.error}</div>}
      {event.exitCode !== null && <div className="agy-event-meta">exit code: {event.exitCode}</div>}
      {event.toolCalls.length > 0 && (
        <div className="agy-event-tools">
          {event.toolCalls.map((call, index) => (
            <div className="agy-tool-call" key={event.stepIndex + "-" + index}>
              <strong>{call.name}</strong>
              {call.summary && <span>{call.summary}</span>}
            </div>
          ))}
        </div>
      )}
      {(event.model || event.inputTokens !== null || event.outputTokens !== null) && (
        <div className="agy-event-meta">
          {event.model && <span>{event.model}</span>}
          {event.inputTokens !== null && <span>IN {event.inputTokens.toLocaleString()}</span>}
          {event.outputTokens !== null && <span>OUT {event.outputTokens.toLocaleString()}</span>}
        </div>
      )}
    </article>
  );
}

export function AgentSessionsView({
  text,
  onBackToProjects,
}: {
  text: Text;
  onBackToProjects: () => void;
}) {
  const [overview, setOverview] = useState<AgyHistoryOverview | null>(null);
  const [sessions, setSessions] = useState<AgyHistorySession[]>([]);
  const [trash, setTrash] = useState<AgyHistoryTrashItem[]>([]);
  const [viewTab, setViewTab] = useState<ViewTab>("sessions");
  const [profileFilter, setProfileFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [query, setQuery] = useState("");
  const [detail, setDetail] = useState<AgyHistorySessionDetail | null>(null);
  const [taskLogs, setTaskLogs] = useState<AgyTaskLogItem[]>([]);
  const [taskLogContent, setTaskLogContent] = useState<AgyTaskLogContent | null>(null);
  const [taskLogLoading, setTaskLogLoading] = useState(false);
  const [selectedKey, setSelectedKey] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const profile = profileFilter === "all" ? undefined : profileFilter;
      const status = statusFilter === "all" ? undefined : statusFilter;
      const [nextOverview, nextSessions, nextTrash] = await Promise.all([
        getAgyHistoryOverview(),
        listAgyHistorySessions({ profile, query, status }),
        listAgyHistoryTrash(profile),
      ]);
      setOverview(nextOverview);
      setSessions(nextSessions);
      setTrash(nextTrash);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : text("读取历史会话失败", "Could not load session history."));
    } finally {
      setLoading(false);
    }
  }, [profileFilter, query, statusFilter, text]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const visibleTrash = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return trash.filter((item) => !needle || item.title.toLocaleLowerCase().includes(needle));
  }, [query, trash]);

  const groupedSessions = useMemo(() => {
    const groups = new Map<string, { label: string; items: AgyHistorySession[] }>();
    for (const session of sessions) {
      const workspacePaths = session.workspacePaths || [];
      const identity = workspacePaths.length
        ? "workspace:" + [...workspacePaths].sort().join("|")
        : session.projectId
          ? "project:" + session.projectId
          : "unassigned:" + session.profile;
      const label = session.projectName
        || workspacePaths[0]?.split(/[\\/]/).filter(Boolean).pop()
        || text("未归属项目", "No project");
      const bucket = groups.get(identity);
      if (bucket) bucket.items.push(session);
      else groups.set(identity, { label, items: [session] });
    }
    return [...groups.entries()]
      .map(([key, group]) => ({ key, ...group }))
      .sort((left, right) => right.items.length - left.items.length);
  }, [sessions, text]);

  const selectedSession = detail?.session
    ?? sessions.find((session) => sessionKey(session.profile, session.id) === selectedKey)
    ?? null;

  async function openSession(session: AgyHistorySession) {
    setSelectedKey(sessionKey(session.profile, session.id));
    setDetail(null);
    setTaskLogs([]);
    setTaskLogContent(null);
    setError("");
    try {
      const result = await getAgyHistorySession(session.profile, session.id);
      setDetail(result);
      if (session.taskLogCount > 0) {
        void loadTaskLogs(session.profile, session.id);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : text("读取会话详情失败", "Could not load session details."));
    }
  }

  async function loadTaskLogs(profile: string, sessionId: string) {
    try {
      setTaskLogs(await listAgyTaskLogs(profile, sessionId));
    } catch {
      setTaskLogs([]);
    }
  }

  async function openTaskLog(item: AgyTaskLogItem) {
    const session = selectedSession;
    if (!session) return;
    setTaskLogLoading(true);
    setError("");
    try {
      setTaskLogContent(await readAgyTaskLog(session.profile, session.id, item.name));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : text("读取任务日志失败", "Could not load the task log."));
    } finally {
      setTaskLogLoading(false);
    }
  }

  async function loadEarlier() {
    if (!detail?.hasMore || detail.nextBeforeStep === null) return;
    try {
      const older = await getAgyHistorySession(
        detail.session.profile,
        detail.session.id,
        detail.nextBeforeStep,
      );
      setDetail((current) => current ? ({
        ...current,
        events: [...older.events, ...current.events],
        hasMore: older.hasMore,
        nextBeforeStep: older.nextBeforeStep,
      }) : current);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : text("读取更早记录失败", "Could not load earlier events."));
    }
  }

  function toggleSelected(key: string) {
    setSelectedIds((current) => current.includes(key)
      ? current.filter((value) => value !== key)
      : [...current, key]);
  }

  async function moveSelectedToTrash() {
    const selected = sessions.filter((session) => selectedIds.includes(sessionKey(session.profile, session.id)));
    if (selected.length === 0) return;
    if (!window.confirm(text(
      "确定将选中的 " + selected.length + " 个会话移动到回收站？原始目录将被移动，不会立即永久删除。",
      "Move " + selected.length + " selected sessions to Trash? Their directories will be moved, not permanently deleted.",
    ))) return;
    setBusy(true);
    setError("");
    try {
      for (const session of selected) await trashAgyHistorySession(session.profile, session.id);
      setSelectedIds([]);
      setSelectedKey("");
      setDetail(null);
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : text("移动会话失败", "Could not move sessions to Trash."));
    } finally {
      setBusy(false);
    }
  }

  async function moveOneToTrash(session: AgyHistorySession) {
    if (!window.confirm(text(
      "将“" + session.title + "”移动到回收站？",
      "Move “" + session.title + "” to Trash?",
    ))) return;
    setBusy(true);
    try {
      await trashAgyHistorySession(session.profile, session.id);
      setSelectedKey("");
      setDetail(null);
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : text("移动会话失败", "Could not move the session to Trash."));
    } finally {
      setBusy(false);
    }
  }

  async function restore(item: AgyHistoryTrashItem) {
    setBusy(true);
    try {
      await restoreAgyHistorySession(item.profile, item.id);
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : text("恢复会话失败", "Could not restore the session."));
    } finally {
      setBusy(false);
    }
  }

  async function purge(item: AgyHistoryTrashItem) {
    const input = window.prompt(text(
      "此操作不可恢复。请输入会话 ID 确认永久删除“" + item.title + "”：\n" + item.id,
      "This cannot be undone. Type the session ID to permanently delete “" + item.title + "”:\n" + item.id,
    ), "");
    if (input === null) return;
    if (input.trim() !== item.id) {
      setError(text("会话 ID 不匹配，已取消永久删除。", "Session ID does not match. Permanent deletion cancelled."));
      return;
    }
    setBusy(true);
    try {
      await purgeAgyHistorySession(item.profile, item.id, input.trim());
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : text("永久删除失败", "Could not permanently delete the session."));
    } finally {
      setBusy(false);
    }
  }

  const profileOptions = overview?.profiles ?? [];
  const totalSessions = profileOptions.reduce((sum, profile) => sum + profile.sessionCount, 0);
  const totalTrash = profileOptions.reduce((sum, profile) => sum + profile.trashCount, 0);
  const totalBytes = profileOptions.reduce((sum, profile) => sum + profile.transcriptBytes + profile.trashTranscriptBytes, 0);

  return (
    <section className="agy-history">
      <div className="agy-history-header">
        <div>
          <h2>{text("Agent 历史会话", "Agent Session History")}</h2>
          <p>{text("统一查看 AGY 多 Profile 会话、执行状态与工具调用。", "Browse AGY sessions, execution states, and tool calls across profiles.")}</p>
        </div>
        <div className="agy-history-header-actions">
          <button className="agy-button" type="button" onClick={onBackToProjects}>
            {text("项目总览", "Project overview")}
          </button>
          <button className="agy-button" type="button" onClick={() => void refresh()} disabled={loading || busy}>
            {text("刷新", "Refresh")}
          </button>
        </div>
      </div>

      <div className="agy-history-stats">
        <div className="agy-stat"><span>{text("历史会话", "Sessions")}</span><strong>{totalSessions.toLocaleString()}</strong></div>
        <div className="agy-stat"><span>{text("回收站", "Trash")}</span><strong>{totalTrash.toLocaleString()}</strong></div>
        <div className="agy-stat"><span>{text("转录占用", "Transcript storage")}</span><strong>{formatBytes(totalBytes)}</strong></div>
      </div>

      {overview?.configError && <div className="agy-history-alert error">{overview.configError}</div>}
      {overview && !overview.configured && (
        <div className="agy-history-alert">
          <strong>{text("尚未配置历史目录", "History directories are not configured")}</strong>
          <span>{text(
            "启动 Taskboard 服务时设置 DASHI_AGY_PROFILE_ROOTS 环境变量。它应是 JSON 对象，键为 Profile 名称，值为包含 brain/ 目录的绝对路径。",
            "Set DASHI_AGY_PROFILE_ROOTS when starting Taskboard. It must be a JSON object whose keys are profile names and whose values are absolute directories containing brain/.",
          )}</span>
        </div>
      )}
      {error && <div className="agy-history-alert error">{error}</div>}

      <div className="agy-history-controls">
        <div className="agy-history-tabs">
          <button type="button" className={viewTab === "sessions" ? "active" : ""} onClick={() => { setViewTab("sessions"); setSelectedKey(""); setDetail(null); }}>
            {text("会话", "Sessions")}
          </button>
          <button type="button" className={viewTab === "trash" ? "active" : ""} onClick={() => { setViewTab("trash"); setSelectedKey(""); setDetail(null); }}>
            {text("回收站", "Trash")} <span>{trash.length}</span>
          </button>
        </div>
        <input
          className="agy-history-search"
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={text("搜索会话正文、标题、工具或模型…", "Search messages, titles, tools, or models…")}
        />
        <select value={profileFilter} onChange={(event) => setProfileFilter(event.target.value)} aria-label={text("筛选 Profile", "Filter profile")}>
          <option value="all">{text("全部 Profile", "All profiles")}</option>
          {profileOptions.map((profile) => <option key={profile.id} value={profile.id}>{profile.id}</option>)}
        </select>
        {viewTab === "sessions" && (
          <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)} aria-label={text("筛选状态", "Filter status")}>
            <option value="all">{text("全部状态", "All statuses")}</option>
            {(["Active", "Completed", "Failed", "Interrupted", "Stale / Unknown", "Unknown"] as AgyHistoryStatus[]).map((status) => (
              <option key={status} value={status}>{statusLabel(status, text)}</option>
            ))}
          </select>
        )}
        {viewTab === "sessions" && selectedIds.length > 0 && (
          <button className="agy-button danger" type="button" onClick={() => void moveSelectedToTrash()} disabled={busy}>
            {text("移入回收站", "Move to Trash")} ({selectedIds.length})
          </button>
        )}
      </div>

      {loading ? (
        <div className="agy-history-empty">{text("正在读取历史会话…", "Loading session history…")}</div>
      ) : (
        <div className="agy-history-workspace">
          <div className="agy-history-list">
            {viewTab === "sessions" ? groupedSessions.map((group) => (
              <div className="agy-project-group" key={group.key}>
                <div className="agy-project-header">
                  <span className="agy-project-name">{group.label}</span>
                  <span className="agy-project-count">{group.items.length}</span>
                </div>
                {group.items.map((session) => {
                  const key = sessionKey(session.profile, session.id);
                  return (
                    <div className={"agy-session-row" + (selectedKey === key ? " selected" : "")} key={key}>
                      <input
                        type="checkbox"
                        checked={selectedIds.includes(key)}
                        onChange={() => toggleSelected(key)}
                        aria-label={text("选择会话", "Select session")}
                      />
                      <button className="agy-session-open" type="button" onClick={() => void openSession(session)}>
                        <span className="agy-session-title">{session.title}</span>
                        <span className="agy-session-preview">{session.preview || text("没有可显示的正文摘要", "No message preview")}</span>
                        <span className="agy-session-meta">
                          <span>{session.profile}</span>
                          <span className={"agy-status " + statusClass(session.status)}>{statusLabel(session.status, text)}</span>
                          <span>{formatDate(session.updatedAt, navigator.language)}</span>
                          <span>{session.recordCount.toLocaleString()} {text("条记录", "records")}</span>
                          <span>{formatBytes(session.transcriptBytes)}</span>
                        </span>
                      </button>
                      <button className="agy-row-delete" type="button" onClick={() => void moveOneToTrash(session)} disabled={busy} title={text("移入回收站", "Move to Trash")}>×</button>
                    </div>
                  );
                })}
              </div>
            )) : visibleTrash.map((item) => (
              <div className="agy-session-row trash" key={sessionKey(item.profile, item.id)}>
                <div className="agy-session-open static">
                  <span className="agy-session-title">{item.title}</span>
                  <span className="agy-session-preview">{item.profile} · {item.id}</span>
                  <span className="agy-session-meta">
                    <span>{formatDate(item.deletedAt, navigator.language)}</span>
                    <span>{item.recordCount.toLocaleString()} {text("条记录", "records")}</span>
                    <span>{formatBytes(item.transcriptBytes)}</span>
                  </span>
                </div>
                <button className="agy-button" type="button" onClick={() => void restore(item)} disabled={busy}>{text("恢复", "Restore")}</button>
                <button className="agy-button danger" type="button" onClick={() => void purge(item)} disabled={busy}>{text("永久删除", "Purge")}</button>
              </div>
            ))}
            {viewTab === "sessions" && sessions.length === 0 && (
              <div className="agy-history-empty">{text("没有匹配的历史会话", "No matching sessions")}</div>
            )}
            {viewTab === "trash" && visibleTrash.length === 0 && (
              <div className="agy-history-empty">{text("回收站为空", "Trash is empty")}</div>
            )}
          </div>

          {viewTab === "sessions" && selectedSession && (
            <aside className="agy-session-detail">
              <div className="agy-detail-header">
                <div>
                  <h3>{selectedSession.title}</h3>
                  <span>{selectedSession.profile} · {selectedSession.id}</span>
                </div>
                <button className="agy-button danger" type="button" onClick={() => void moveOneToTrash(selectedSession)} disabled={busy}>
                  {text("删除", "Delete")}
                </button>
              </div>
              <div className="agy-detail-summary">
                <span className={"agy-status " + statusClass(selectedSession.status)}>{statusLabel(selectedSession.status, text)}</span>
                <span>{selectedSession.recordCount.toLocaleString()} {text("条记录", "records")}</span>
                <span>{selectedSession.toolCallCount.toLocaleString()} {text("次工具调用", "tool calls")}</span>
                <span>{text("转录", "Transcript")} {formatBytes(selectedSession.transcriptBytes)}</span>
                {selectedSession.mediaCount > 0 && (
                  <span>{text("媒体", "Media")} {selectedSession.mediaCount} · {formatBytes(selectedSession.mediaBytes)}</span>
                )}
                {selectedSession.taskLogCount > 0 && (
                  <span>{text("任务日志", "Task logs")} {selectedSession.taskLogCount} · {formatBytes(selectedSession.taskLogBytes)}</span>
                )}
              </div>
              {taskLogs.length > 0 && (
                <div className="agy-task-logs">
                  <h4>{text("任务日志", "Task logs")}</h4>
                  <div className="agy-task-log-list">
                    {taskLogs.map((item) => (
                      <button
                        key={item.name}
                        className="agy-task-log-item"
                        type="button"
                        onClick={() => void openTaskLog(item)}
                        disabled={taskLogLoading}
                      >
                        {item.name} · {formatBytes(item.size)}
                      </button>
                    ))}
                  </div>
                  {taskLogContent && (
                    <pre className="agy-task-log-content">
                      {taskLogContent.truncated ? text("（已截断，仅显示前 512 KB）\n", "(truncated, first 512 KB only)\n") : ""}
                      {taskLogContent.content}
                    </pre>
                  )}
                </div>
              )}
              {!detail ? (
                <div className="agy-history-empty">{text("正在读取会话详情…", "Loading session details…")}</div>
              ) : (
                <div className="agy-event-list">
                  {detail.hasMore && (
                    <button className="agy-load-earlier" type="button" onClick={() => void loadEarlier()}>
                      {text("加载更早记录", "Load earlier events")}
                    </button>
                  )}
                  {detail.events.map((event) => <EventItem key={event.stepIndex} event={event} text={text} />)}
                </div>
              )}
            </aside>
          )}
        </div>
      )}
    </section>
  );
}
