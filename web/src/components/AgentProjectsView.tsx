import { useCallback, useEffect, useMemo, useState } from "react";

import {
  listAgyAgentProjects,
  type AgyAgentProject,
  type AgyAgentProjectsOverview,
  type AgyHistoryStatus,
} from "../api";
import "./AgentProjectsView.css";

type Text = (chinese: string, english: string) => string;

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

function formatStatus(status: AgyHistoryStatus, text: Text) {
  switch (status) {
    case "Active": return text("运行中", "Active");
    case "Completed": return text("已完成", "Completed");
    case "Failed": return text("失败", "Failed");
    case "Interrupted": return text("已中断", "Interrupted");
    case "Stale / Unknown": return text("状态待确认", "Needs confirmation");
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

function projectState(project: AgyAgentProject, text: Text) {
  if (project.activeSessionCount > 0) {
    return { label: text("正在工作", "Working"), className: "active" };
  }
  if (project.attentionSessionCount > 0) {
    return { label: text("需要关注", "Needs attention"), className: "attention" };
  }
  return { label: text("近期有活动", "Recently active"), className: "idle" };
}

function projectTitle(project: AgyAgentProject, text: Text) {
  if (project.isUnassigned) return text("未归属会话", "Unassigned sessions");
  return project.name || project.projectIds[0] || text("未命名项目", "Unnamed project");
}

export function AgentProjectsView({
  text,
  onOpenHistory,
}: {
  text: Text;
  onOpenHistory: () => void;
}) {
  const [overview, setOverview] = useState<AgyAgentProjectsOverview | null>(null);
  const [profileFilter, setProfileFilter] = useState("all");
  const [query, setQuery] = useState("");
  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const next = await listAgyAgentProjects(profileFilter === "all" ? undefined : profileFilter);
      setOverview(next);
      setSelectedProjectId((current) => (
        current && next.projects.some((project) => project.id === current)
          ? current
          : next.projects[0]?.id || ""
      ));
    } catch (cause) {
      setError(cause instanceof Error
        ? cause.message
        : text("读取 Agent 项目失败", "Could not load Agent projects."));
    } finally {
      setLoading(false);
    }
  }, [profileFilter, text]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const visibleProjects = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return overview?.projects ?? [];
    return (overview?.projects ?? []).filter((project) => {
      const searchable = [
        project.name,
        project.projectIds.join(" "),
        project.profiles.join(" "),
        project.workspacePaths.join(" "),
        project.currentFocus,
        project.latestProgress,
        ...project.recentSessions.map((session) => (
          session.title + " " + session.latestUserMessage + " " + session.latestAgentMessage
        )),
      ].join("\n").toLocaleLowerCase();
      return searchable.includes(needle);
    });
  }, [overview, query]);

  useEffect(() => {
    if (visibleProjects.length > 0 && !visibleProjects.some((project) => project.id === selectedProjectId)) {
      setSelectedProjectId(visibleProjects[0].id);
    } else if (visibleProjects.length === 0 && selectedProjectId) {
      setSelectedProjectId("");
    }
  }, [selectedProjectId, visibleProjects]);

  const selectedProject = useMemo(
    () => visibleProjects.find((project) => project.id === selectedProjectId) ?? null,
    [selectedProjectId, visibleProjects],
  );
  const profileOptions = overview?.profiles ?? [];

  return (
    <section className="agy-projects">
      <header className="agy-projects-header">
        <div>
          <h2>{text("Agent 项目总览", "Agent Project Overview")}</h2>
          <p>{text(
            "按项目汇总多 Profile 的近期工作，先看 Agent 在推进什么，再按需下钻到原始会话。",
            "See what Agents are working on across profiles, then drill into source sessions when needed.",
          )}</p>
        </div>
        <div className="agy-projects-header-actions">
          <button className="agy-project-button" type="button" onClick={onOpenHistory}>
            {text("会话历史", "Session history")}
          </button>
          <button className="agy-project-button" type="button" onClick={() => void refresh()} disabled={loading}>
            {text("刷新", "Refresh")}
          </button>
        </div>
      </header>

      <div className="agy-project-stats">
        <div className="agy-project-stat">
          <span>{text("项目", "Projects")}</span>
          <strong>{(overview?.projectCount ?? 0).toLocaleString()}</strong>
        </div>
        <div className="agy-project-stat">
          <span>{text("活跃会话", "Active sessions")}</span>
          <strong>{(overview?.activeSessionCount ?? 0).toLocaleString()}</strong>
        </div>
        <div className="agy-project-stat">
          <span>{text("失败 / 中断", "Failed / interrupted")}</span>
          <strong>{(overview?.attentionSessionCount ?? 0).toLocaleString()}</strong>
        </div>
        <div className="agy-project-stat">
          <span>{text("未归属会话", "Unassigned sessions")}</span>
          <strong>{(overview?.unassignedSessionCount ?? 0).toLocaleString()}</strong>
        </div>
      </div>

      {overview?.configError && <div className="agy-project-alert error">{overview.configError}</div>}
      {overview && !overview.configured && (
        <div className="agy-project-alert">
          <strong>{text("尚未配置 AGY Profile 目录", "AGY profile directories are not configured")}</strong>
          <span>{text(
            "启动 Taskboard 时设置 DASHI_AGY_PROFILE_ROOTS。每个值应指向直接包含 brain/ 的 Profile 目录。",
            "Set DASHI_AGY_PROFILE_ROOTS when starting Taskboard. Each value must point to a profile directory containing brain/.",
          )}</span>
        </div>
      )}
      {error && <div className="agy-project-alert error">{error}</div>}

      <div className="agy-project-controls">
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={text("搜索项目、工作区、近期任务或 Agent 回复…", "Search projects, workspaces, recent tasks, or Agent replies…")}
        />
        <select
          value={profileFilter}
          onChange={(event) => setProfileFilter(event.target.value)}
          aria-label={text("筛选 Profile", "Filter profile")}
        >
          <option value="all">{text("全部 Profile", "All profiles")}</option>
          {profileOptions.map((profile) => <option key={profile} value={profile}>{profile}</option>)}
        </select>
      </div>

      {loading && !overview ? (
        <div className="agy-project-empty">{text("正在汇总 Agent 项目…", "Loading Agent projects…")}</div>
      ) : visibleProjects.length === 0 ? (
        <div className="agy-project-empty">
          {text("没有找到项目活动。请检查 Profile 配置，或尝试清除搜索条件。", "No project activity found. Check profile configuration or clear the search filter.")}
        </div>
      ) : (
        <>
          <div className="agy-project-grid">
            {visibleProjects.map((project) => {
              const state = projectState(project, text);
              const title = projectTitle(project, text);
              const workspace = project.workspacePaths.length > 0
                ? project.workspacePaths.join(" · ")
                : text("未记录工作区路径", "Workspace path not recorded");
              return (
                <button
                  key={project.id}
                  type="button"
                  className={"agy-project-card" + (selectedProjectId === project.id ? " selected" : "")}
                  aria-pressed={selectedProjectId === project.id}
                  onClick={() => setSelectedProjectId(project.id)}
                >
                  <span className="agy-project-card-heading">
                    <span className="agy-project-card-title">
                      <strong>{title}</strong>
                      <span className="agy-project-profiles">
                        {project.profiles.map((profile) => <span key={profile}>{profile}</span>)}
                      </span>
                    </span>
                    <span className={"agy-project-state " + state.className}>{state.label}</span>
                  </span>
                  <span className="agy-project-workspace" title={workspace}>{workspace}</span>
                  <span className="agy-project-focus">
                    <span>{text("当前工作", "Current focus")}</span>
                    <strong>{project.currentFocus || text("暂无可提取的用户任务", "No user request extracted yet")}</strong>
                  </span>
                  <span className="agy-project-progress">
                    <span>{text("最近进展", "Latest Agent update")}</span>
                    <span>{project.latestProgress || text("暂无可显示的 Agent 回复", "No Agent response available")}</span>
                  </span>
                  <span className="agy-project-card-footer">
                    <span>{project.sessionCount} {text("个会话", "sessions")}</span>
                    <span>{project.activeSessionCount} {text("个运行中", "active")}</span>
                    <span>{formatDate(project.lastActivityAt, navigator.language)}</span>
                  </span>
                </button>
              );
            })}
          </div>

          {selectedProject && (
            <section className="agy-project-detail">
              <header className="agy-project-detail-header">
                <div>
                  <h3>{projectTitle(selectedProject, text)}</h3>
                  <p>{selectedProject.workspacePaths.join(" · ") || text("没有关联的工作区路径", "No workspace path linked")}</p>
                </div>
                <button className="agy-project-button" type="button" onClick={onOpenHistory}>
                  {text("查看完整会话历史", "Open full session history")}
                </button>
              </header>
              <div className="agy-project-detail-stats">
                <span>{selectedProject.sessionCount} {text("个会话", "sessions")}</span>
                <span>{selectedProject.activeSessionCount} {text("个运行中", "active")}</span>
                <span>{selectedProject.completedSessionCount} {text("个已完成", "completed")}</span>
                <span>{selectedProject.attentionSessionCount} {text("个失败 / 中断", "failed / interrupted")}</span>
                <span>{text("Profile", "Profiles")}: {selectedProject.profiles.join(", ")}</span>
              </div>
              <div className="agy-project-recent-heading">
                <h3>{text("最近 Agent 活动", "Recent Agent activity")}</h3>
                <span>{text("按会话时间倒序 · 最多显示 6 条", "Newest sessions first · up to 6 shown")}</span>
              </div>
              <div className="agy-project-activity-list">
                {selectedProject.recentSessions.map((session) => (
                  <article className="agy-project-activity" key={session.profile + ":" + session.id}>
                    <header>
                      <div>
                        <strong>{session.title}</strong>
                        <span>{session.profile} · {formatDate(session.updatedAt, navigator.language)}</span>
                      </div>
                      <span className={"agy-status " + statusClass(session.status)}>{formatStatus(session.status, text)}</span>
                    </header>
                    <div className="agy-project-activity-block">
                      <span>{text("用户交代", "User request")}</span>
                      <p>{session.latestUserMessage || session.title || session.preview}</p>
                    </div>
                    {session.latestAgentMessage && (
                      <div className="agy-project-activity-block">
                        <span>{text("Agent 最近回复", "Latest Agent response")}</span>
                        <p>{session.latestAgentMessage}</p>
                      </div>
                    )}
                    {session.toolNames.length > 0 && (
                      <div className="agy-project-tools">
                        {session.toolNames.map((tool) => <span key={tool}>{tool}</span>)}
                      </div>
                    )}
                  </article>
                ))}
              </div>
            </section>
          )}
        </>
      )}
    </section>
  );
}
