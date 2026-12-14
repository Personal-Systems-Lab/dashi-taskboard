import { createReadStream, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";

import { ApiError } from "../shared/api-fields.mjs";

const PROFILE_NAMES = ["dreamly", "feiyushaw", "feiyuxiaoauto", "feiyuxiaothu"];
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const TRASH_DIRECTORY = ".dashi-trash";
const MAX_SEARCH_TEXT = 200_000;
const DETAIL_EVENT_LIMIT = 200;
const ACTIVE_WINDOW_MS = 10 * 60 * 1000;
const TASK_LOG_READ_LIMIT = 512 * 1024;
const MEDIA_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp",
  ".mp4", ".mov", ".webm", ".mkv", ".avi",
]);

function parseProfileRoots(value) {
  if (!value) return { roots: new Map(), error: null };
  try {
    const parsed = typeof value === "string" ? JSON.parse(value) : value;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Expected a JSON object mapping profile names to absolute directories.");
    }
    const roots = new Map();
    for (const profile of PROFILE_NAMES) {
      const candidate = parsed[profile];
      if (candidate === undefined || candidate === null || candidate === "") continue;
      if (typeof candidate !== "string" || !path.isAbsolute(candidate)) {
        throw new Error("The configured path for " + profile + " must be an absolute directory.");
      }
      roots.set(profile, path.resolve(candidate));
    }
    return { roots, error: null };
  } catch (error) {
    return {
      roots: new Map(),
      error: error instanceof Error ? error.message : "Invalid profile path configuration.",
    };
  }
}

function safeSessionId(value) {
  return typeof value === "string" && SESSION_ID_PATTERN.test(value);
}

function cleanText(value, maxLength = 240) {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, maxLength);
}

function publicSession(session) {
  const { searchText, ...result } = session;
  return result;
}

function classifySession(lastRecord, hasRunning, now) {
  if (!lastRecord) return "Unknown";
  if (
    (lastRecord.type === "GENERIC" || lastRecord.type === "PLANNER_RESPONSE")
    && lastRecord.status === "ERROR"
  ) return "Failed";
  if (lastRecord.type === "GENERIC" && lastRecord.status === "CANCELED") return "Interrupted";
  if (lastRecord.status === "RUNNING") {
    const timestamp = Date.parse(lastRecord.createdAt || "");
    if (Number.isFinite(timestamp) && now - timestamp <= ACTIVE_WINDOW_MS) return "Active";
    return "Stale / Unknown";
  }
  if (lastRecord.type === "PLANNER_RESPONSE" && lastRecord.status === "DONE" && !hasRunning) {
    return "Completed";
  }
  return hasRunning ? "Stale / Unknown" : "Unknown";
}

async function readTranscriptFiles(sessionDirectory) {
  const generatedDirectory = path.join(sessionDirectory, ".system_generated");
  const candidates = [
    path.join(generatedDirectory, "logs", "transcript_full.jsonl"),
    path.join(generatedDirectory, "logs", "transcript.jsonl"),
  ];
  for (const candidate of candidates) {
    try {
      const info = await lstat(candidate);
      if (info.isFile() && !info.isSymbolicLink()) {
        return [{ path: candidate, size: info.size, mtimeMs: info.mtimeMs }];
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  const chunkDirectory = path.join(generatedDirectory, "chunks", "transcript");
  let entries;
  try {
    entries = await readdir(chunkDirectory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/^\d+\.jsonl$/.test(entry.name)) continue;
    const filePath = path.join(chunkDirectory, entry.name);
    const info = await lstat(filePath);
    if (info.isFile() && !info.isSymbolicLink()) {
      files.push({ path: filePath, size: info.size, mtimeMs: info.mtimeMs, chunk: Number(entry.name.slice(0, -6)) });
    }
  }
  files.sort((left, right) => left.chunk - right.chunk);
  return files;
}

function readProjectNames(root) {
  const names = new Map();
  const directory = path.join(root, "..", "config", "projects");
  let files;
  try {
    files = readdirSync(directory);
  } catch {
    return names;
  }
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    try {
      const data = JSON.parse(readFileSync(path.join(directory, file), "utf8"));
      if (typeof data?.id === "string" && typeof data?.name === "string") {
        names.set(data.id, data.name);
      }
    } catch {
      continue;
    }
  }
  return names;
}

function readConversationMetadata(dbPath) {
  const map = new Map();
  if (!existsSync(dbPath)) return map;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const statement = db.prepare(
      "select conversation_id, project_id, title, workspace_uris, status from conversation_summaries",
    );
    for (const row of statement.all()) {
      if (typeof row.conversation_id === "string") map.set(row.conversation_id, row);
    }
  } catch {
    return map;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
  return map;
}

function parseWorkspaceUris(value) {
  if (typeof value !== "string" || !value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function normalizeWorkspaceUri(value) {
  const input = cleanText(value, 2_048);
  if (!input) return "";
  try {
    const url = new URL(input);
    if (url.protocol === "file:") {
      let pathname = decodeURIComponent(url.pathname);
      if (/^\/[A-Za-z]:\//.test(pathname)) pathname = pathname.slice(1);
      return pathname.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
    }
    return (url.protocol + "//" + url.host + decodeURIComponent(url.pathname)).replace(/\/+$/, "");
  } catch {
    const normalized = path.isAbsolute(input) ? path.normalize(input) : input;
    return normalized.replace(/\\/g, "/").replace(/\/+$/, "");
  }
}

function attachProjectMetadata(summary, profile, sessionId, meta) {
  const conversation = meta.conversations.get(sessionId);
  summary.profile = profile;
  summary.id = sessionId;
  summary.projectId = typeof conversation?.project_id === "string" ? conversation.project_id : "";
  summary.projectName = summary.projectId
    ? (meta.projectNames.get(summary.projectId) || summary.projectId)
    : "";
  summary.workspaceUris = parseWorkspaceUris(conversation?.workspace_uris);
  summary.workspacePaths = [...new Set(summary.workspaceUris.map(normalizeWorkspaceUri).filter(Boolean))];
  return summary;
}

async function measureSessionAssets(sessionDirectory) {
  const assets = { mediaBytes: 0, mediaCount: 0, taskLogBytes: 0, taskLogCount: 0 };
  const tasksPrefix = path.join(sessionDirectory, ".system_generated", "tasks") + path.sep;
  async function walk(directory, depth) {
    if (depth > 3) return;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      let info;
      try {
        info = await lstat(full);
      } catch {
        continue;
      }
      if (full.startsWith(tasksPrefix) && entry.name.endsWith(".log")) {
        assets.taskLogBytes += info.size;
        assets.taskLogCount += 1;
      } else if (MEDIA_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        assets.mediaBytes += info.size;
        assets.mediaCount += 1;
      }
    }
  }
  await walk(sessionDirectory, 0);
  return assets;
}

async function readSessionTranscript(sessionDirectory, options = {}) {
  const files = await readTranscriptFiles(sessionDirectory);
  if (files.length === 0) return null;

  const includeEvents = options.includeEvents === true;
  const beforeStep = Number.isSafeInteger(options.beforeStep) ? options.beforeStep : Number.POSITIVE_INFINITY;
  const summary = {
    title: "",
    preview: "",
    createdAt: null,
    updatedAt: null,
    lastActivityAt: null,
    status: "Unknown",
    recordCount: 0,
    toolCallCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    transcriptBytes: files.reduce((total, file) => total + file.size, 0),
    parseErrors: 0,
    model: "",
    searchText: "",
    latestUserMessage: "",
    latestAgentMessage: "",
    toolNames: [],
    events: [],
    eligibleEventCount: 0,
    lastRecord: null,
    hasRunning: false,
  };
  let fallbackStep = 0;
  const seenToolNames = new Set();

  for (const file of files) {
    const input = createReadStream(file.path, { encoding: "utf8" });
    const lines = createInterface({ input, crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.trim()) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        summary.parseErrors += 1;
        continue;
      }
      if (!record || typeof record !== "object" || Array.isArray(record)) {
        summary.parseErrors += 1;
        continue;
      }

      fallbackStep += 1;
      const stepIndex = Number.isSafeInteger(record.step_index) ? record.step_index : fallbackStep;
      const type = typeof record.type === "string" ? record.type : "UNKNOWN";
      const status = typeof record.status === "string" ? record.status : "UNKNOWN";
      const createdAt = typeof record.created_at === "string" ? record.created_at : null;
      const content = typeof record.content === "string" ? record.content : "";
      const model = typeof record.model === "string" ? record.model : "";
      const errorText = typeof record.error === "string" ? cleanText(record.error, 2000) : "";
      const exitCode = typeof record.exit_code === "number" && Number.isFinite(record.exit_code)
        ? record.exit_code
        : null;
      const toolCalls = Array.isArray(record.tool_calls)
        ? record.tool_calls.map((call) => ({
          name: typeof call?.name === "string" ? call.name : "Tool",
          summary: typeof call?.args?.toolSummary === "string" ? cleanText(call.args.toolSummary, 500) : "",
        }))
        : [];

      summary.recordCount += 1;
      summary.toolCallCount += toolCalls.length;
      if (typeof record.input_tokens === "number" && Number.isFinite(record.input_tokens)) {
        summary.inputTokens += record.input_tokens;
      }
      if (typeof record.output_tokens === "number" && Number.isFinite(record.output_tokens)) {
        summary.outputTokens += record.output_tokens;
      }
      if (typeof record.cache_read_tokens === "number" && Number.isFinite(record.cache_read_tokens)) {
        summary.cacheReadTokens += record.cache_read_tokens;
      }
      summary.hasRunning = status === "RUNNING";
      if (createdAt) {
        if (!summary.createdAt) summary.createdAt = createdAt;
        summary.updatedAt = createdAt;
        summary.lastActivityAt = createdAt;
      }
      if (model) summary.model = model;
      if (type === "USER_INPUT" && content) {
        if (!summary.title) summary.title = cleanText(content.split(/\r?\n/)[0], 120);
        summary.latestUserMessage = cleanText(content, 600);
      }
      if (type === "PLANNER_RESPONSE" && content) {
        summary.latestAgentMessage = cleanText(content, 600);
      }
      if ((type === "USER_INPUT" || type === "PLANNER_RESPONSE") && content) {
        summary.preview = cleanText(content, 240);
      }
      if (content && summary.searchText.length < MAX_SEARCH_TEXT) {
        summary.searchText += "\n" + content.slice(0, MAX_SEARCH_TEXT - summary.searchText.length);
      }
      if (errorText && summary.searchText.length < MAX_SEARCH_TEXT) {
        summary.searchText += "\n" + errorText.slice(0, MAX_SEARCH_TEXT - summary.searchText.length);
      }
      for (const call of toolCalls) {
        if (call.name && !seenToolNames.has(call.name)) {
          seenToolNames.add(call.name);
          if (summary.toolNames.length < 12) summary.toolNames.push(call.name);
        }
        if (call.name && summary.searchText.length < MAX_SEARCH_TEXT) {
          summary.searchText += "\n" + call.name.slice(0, MAX_SEARCH_TEXT - summary.searchText.length);
        }
        if (call.summary && summary.searchText.length < MAX_SEARCH_TEXT) {
          summary.searchText += "\n" + call.summary.slice(0, MAX_SEARCH_TEXT - summary.searchText.length);
        }
      }
      summary.lastRecord = { type, status, createdAt };

      if (includeEvents && stepIndex < beforeStep) {
        summary.eligibleEventCount += 1;
        summary.events.push({
          type,
          source: typeof record.source === "string" ? record.source : "",
          status,
          stepIndex,
          createdAt,
          content,
          error: errorText,
          exitCode,
          model,
          inputTokens: typeof record.input_tokens === "number" ? record.input_tokens : null,
          outputTokens: typeof record.output_tokens === "number" ? record.output_tokens : null,
          cacheReadTokens: typeof record.cache_read_tokens === "number" ? record.cache_read_tokens : null,
          toolCalls,
        });
        if (summary.events.length > DETAIL_EVENT_LIMIT) summary.events.shift();
      }
    }
  }

  summary.title = summary.title || "Untitled session";
  summary.status = classifySession(summary.lastRecord, summary.hasRunning, Date.now());
  summary.hasMore = includeEvents && summary.eligibleEventCount > summary.events.length;
  summary.nextBeforeStep = includeEvents && summary.events.length > 0
    ? summary.events[0].stepIndex
    : null;
  return summary;
}

async function directoryExists(directory) {
  try {
    const info = await lstat(directory);
    return info.isDirectory() && !info.isSymbolicLink();
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

export function createAgyHistoryService(options = {}) {
  const parsed = parseProfileRoots(options.profileRoots ?? process.env.DASHI_AGY_PROFILE_ROOTS);
  const roots = parsed.roots;
  const summaryCache = new Map();
  const metaCache = new Map();

  function getProfileMeta(profile, root) {
    const dbPath = path.join(root, "conversation_summaries.db");
    const projectsDirectory = path.join(root, "..", "config", "projects");
    const dbFingerprint = [dbPath, dbPath + "-wal", dbPath + "-journal"].map((file) => {
      try {
        const info = statSync(file);
        return path.basename(file) + ":" + info.size + ":" + info.mtimeMs;
      } catch {
        return path.basename(file) + ":missing";
      }
    }).join("|");
    let projectsFingerprint = "";
    try {
      projectsFingerprint = readdirSync(projectsDirectory)
        .filter((file) => file.endsWith(".json"))
        .sort()
        .map((file) => {
          const info = statSync(path.join(projectsDirectory, file));
          return file + ":" + info.size + ":" + info.mtimeMs;
        })
        .join("|");
    } catch {
      projectsFingerprint = "";
    }
    const fingerprint = dbFingerprint + "::" + projectsFingerprint;
    const cached = metaCache.get(profile);
    if (cached?.fingerprint === fingerprint) return cached;
    const meta = {
      fingerprint,
      projectNames: readProjectNames(root),
      conversations: readConversationMetadata(dbPath),
    };
    metaCache.set(profile, meta);
    return meta;
  }

  function requireProfile(profile) {
    if (!PROFILE_NAMES.includes(profile)) {
      throw new ApiError(404, "PROFILE_NOT_FOUND", "Unknown AGY profile.");
    }
    const root = roots.get(profile);
    if (!root) throw new ApiError(409, "PROFILE_NOT_CONFIGURED", "This AGY profile has no configured history directory.");
    return root;
  }

  function sessionDirectory(profile, sessionId) {
    if (!safeSessionId(sessionId)) {
      throw new ApiError(400, "INVALID_SESSION_ID", "Invalid session identifier.");
    }
    const root = requireProfile(profile);
    const brain = path.join(root, "brain");
    const directory = path.join(brain, sessionId);
    const relative = path.relative(brain, directory);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new ApiError(400, "INVALID_SESSION_ID", "Invalid session identifier.");
    }
    return { root, brain, directory };
  }

  async function readSummary(profile, sessionId, detailOptions = {}) {
    const resolved = sessionDirectory(profile, sessionId);
    if (!(await directoryExists(resolved.directory))) {
      throw new ApiError(404, "SESSION_NOT_FOUND", "Session not found.");
    }
    const files = await readTranscriptFiles(resolved.directory);
    if (files.length === 0) {
      throw new ApiError(404, "TRANSCRIPT_NOT_FOUND", "No transcript was found for this session.");
    }
    const fingerprint = files.map((file) => file.path + ":" + file.size + ":" + file.mtimeMs).join("|");
    const cacheKey = resolved.directory;
    const meta = getProfileMeta(profile, resolved.root);
    if (!detailOptions.includeEvents) {
      const cached = summaryCache.get(cacheKey);
      if (cached?.fingerprint === fingerprint) {
        return attachProjectMetadata({ ...cached.summary }, profile, sessionId, meta);
      }
    }
    const summary = await readSessionTranscript(resolved.directory, detailOptions);
    if (!summary) return null;
    Object.assign(summary, await measureSessionAssets(resolved.directory));
    attachProjectMetadata(summary, profile, sessionId, meta);
    summaryCache.set(cacheKey, {
      fingerprint,
      summary: { ...summary, events: [], hasMore: false, nextBeforeStep: null },
    });
    return summary;
  }

  async function listProfileSessions(profile) {
    const root = roots.get(profile);
    if (!root) return [];
    const brain = path.join(root, "brain");
    let entries;
    try {
      entries = await readdir(brain, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
    const sessions = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === TRASH_DIRECTORY || !safeSessionId(entry.name)) continue;
      try {
        const summary = await readSummary(profile, entry.name);
        if (summary) sessions.push(publicSession(summary));
      } catch (error) {
        if (error?.code === "TRANSCRIPT_NOT_FOUND" || error?.code === "SESSION_NOT_FOUND") continue;
        throw error;
      }
    }
    return sessions;
  }

  async function listSessions(filters = {}) {
    const profiles = filters.profile ? [filters.profile] : PROFILE_NAMES;
    if (filters.profile && !PROFILE_NAMES.includes(filters.profile)) {
      throw new ApiError(404, "PROFILE_NOT_FOUND", "Unknown AGY profile.");
    }
    const query = cleanText(filters.query, 200).toLocaleLowerCase();
    const status = typeof filters.status === "string" ? filters.status : "";
    const results = [];
    for (const profile of profiles) {
      if (!roots.has(profile)) continue;
      const sessions = await listProfileSessions(profile);
      for (const session of sessions) {
        const cached = summaryCache.get(path.join(roots.get(profile), "brain", session.id));
        const searchText = (
          session.title + "\n" + session.preview + "\n" + session.model + "\n" + (cached?.summary?.searchText || "")
        ).toLocaleLowerCase();
        if (query && !searchText.includes(query)) continue;
        if (status && session.status !== status) continue;
        results.push(session);
      }
    }
    results.sort((left, right) => Date.parse(right.updatedAt || "") - Date.parse(left.updatedAt || ""));
    return results;
  }

  async function listProjects(filters = {}) {
    const sessions = await listSessions({ profile: filters.profile });
    const groups = new Map();

    for (const session of sessions) {
      const workspacePaths = Array.isArray(session.workspacePaths) ? session.workspacePaths : [];
      const workspaceKey = [...workspacePaths].sort().join("\u0000");
      const identity = workspaceKey
        ? "workspace:" + workspaceKey
        : session.projectId
          ? "project:" + session.projectId
          : "unassigned:" + session.profile;
      let group = groups.get(identity);
      if (!group) {
        group = {
          id: identity,
          name: "",
          isUnassigned: !session.projectId && workspacePaths.length === 0,
          projectIds: new Set(),
          profiles: new Set(),
          workspaceUris: new Set(),
          workspacePaths: new Set(),
          sessions: [],
        };
        groups.set(identity, group);
      }
      if (session.projectId) group.projectIds.add(session.projectId);
      if (session.projectName && !group.name) group.name = session.projectName;
      group.profiles.add(session.profile);
      for (const uri of session.workspaceUris || []) group.workspaceUris.add(uri);
      for (const workspacePath of workspacePaths) group.workspacePaths.add(workspacePath);
      group.sessions.push(session);
    }

    const projects = [...groups.values()].map((group) => {
      const recentSessions = [...group.sessions].sort(
        (left, right) => Date.parse(right.updatedAt || "") - Date.parse(left.updatedAt || ""),
      );
      const latest = recentSessions[0];
      const workspacePaths = [...group.workspacePaths].sort();
      const fallbackName = workspacePaths.length
        ? path.basename(workspacePaths[0].replace(/\/+$/, ""))
        : "";
      const toolNames = [...new Set(recentSessions.flatMap((session) => session.toolNames || []))].slice(0, 12);
      const failedSessionCount = recentSessions.filter((session) => session.status === "Failed").length;
      const interruptedSessionCount = recentSessions.filter((session) => session.status === "Interrupted").length;
      const activeSessionCount = recentSessions.filter((session) => session.status === "Active").length;
      return {
        id: group.id,
        name: group.name || fallbackName || [...group.projectIds][0] || "",
        isUnassigned: group.isUnassigned,
        projectIds: [...group.projectIds].sort(),
        profiles: [...group.profiles].sort(),
        workspaceUris: [...group.workspaceUris].sort(),
        workspacePaths,
        sessionCount: recentSessions.length,
        activeSessionCount,
        completedSessionCount: recentSessions.filter((session) => session.status === "Completed").length,
        failedSessionCount,
        interruptedSessionCount,
        attentionSessionCount: failedSessionCount + interruptedSessionCount,
        lastActivityAt: latest?.lastActivityAt || latest?.updatedAt || null,
        currentFocus: latest?.latestUserMessage || latest?.title || latest?.preview || "",
        latestProgress: latest?.latestAgentMessage || latest?.preview || "",
        toolNames,
        recentSessions: recentSessions.slice(0, 6).map((session) => ({
          id: session.id,
          profile: session.profile,
          title: session.title,
          preview: session.preview,
          latestUserMessage: session.latestUserMessage || "",
          latestAgentMessage: session.latestAgentMessage || "",
          status: session.status,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
          recordCount: session.recordCount,
          toolCallCount: session.toolCallCount,
          transcriptBytes: session.transcriptBytes,
          toolNames: session.toolNames || [],
        })),
      };
    }).sort((left, right) => {
      if (left.activeSessionCount !== right.activeSessionCount) {
        return right.activeSessionCount - left.activeSessionCount;
      }
      return Date.parse(right.lastActivityAt || "") - Date.parse(left.lastActivityAt || "");
    });

    const configuredProfiles = PROFILE_NAMES.filter((profile) => roots.has(profile));
    return {
      configured: roots.size > 0,
      configError: parsed.error,
      profiles: configuredProfiles,
      projectCount: projects.filter((project) => !project.isUnassigned).length,
      activeProjectCount: projects.filter((project) => !project.isUnassigned && project.activeSessionCount > 0).length,
      activeSessionCount: projects.reduce((total, project) => total + project.activeSessionCount, 0),
      attentionSessionCount: projects.reduce((total, project) => total + project.attentionSessionCount, 0),
      unassignedSessionCount: projects.filter((project) => project.isUnassigned)
        .reduce((total, project) => total + project.sessionCount, 0),
      sessionCount: sessions.length,
      projects,
    };
  }

  async function getSession(profile, sessionId, detailOptions = {}) {
    const summary = await readSummary(profile, sessionId, {
      includeEvents: true,
      beforeStep: detailOptions.beforeStep,
    });
    return {
      session: publicSession(summary),
      events: summary.events,
      hasMore: summary.hasMore,
      nextBeforeStep: summary.nextBeforeStep,
    };
  }

  async function listTrash(profileFilter) {
    const profiles = profileFilter ? [profileFilter] : PROFILE_NAMES;
    if (profileFilter && !PROFILE_NAMES.includes(profileFilter)) {
      throw new ApiError(404, "PROFILE_NOT_FOUND", "Unknown AGY profile.");
    }
    const results = [];
    for (const profile of profiles) {
      const root = roots.get(profile);
      if (!root) continue;
      const trashRoot = path.join(root, "brain", TRASH_DIRECTORY);
      let entries;
      try {
        entries = await readdir(trashRoot, { withFileTypes: true });
      } catch (error) {
        if (error.code === "ENOENT") continue;
        throw error;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || !safeSessionId(entry.name)) continue;
        try {
          const manifest = JSON.parse(await readFile(path.join(trashRoot, entry.name, "manifest.json"), "utf8"));
          if (manifest.profile !== profile || manifest.sessionId !== entry.name) continue;
          results.push({
            profile,
            id: entry.name,
            title: manifest.title || "Untitled session",
            deletedAt: manifest.deletedAt || null,
            status: manifest.status || "Unknown",
            recordCount: manifest.recordCount || 0,
            transcriptBytes: manifest.transcriptBytes || 0,
          });
        } catch {
          // Incomplete Trash entries remain on disk for manual recovery.
        }
      }
    }
    results.sort((left, right) => Date.parse(right.deletedAt || "") - Date.parse(left.deletedAt || ""));
    return results;
  }

  async function trashSession(profile, sessionId, input = {}) {
    if (input.confirmSessionId !== sessionId) {
      throw new ApiError(400, "CONFIRMATION_REQUIRED", "Confirm the session identifier before moving it to Trash.");
    }
    const resolved = sessionDirectory(profile, sessionId);
    const summary = await readSummary(profile, sessionId);
    if (summary.status === "Active") {
      throw new ApiError(409, "SESSION_ACTIVE", "An active session cannot be moved to Trash.");
    }
    const trashRoot = path.join(resolved.brain, TRASH_DIRECTORY);
    const trashEntry = path.join(trashRoot, sessionId);
    const trashedSessionDirectory = path.join(trashEntry, "session");
    await mkdir(trashRoot, { recursive: true });
    await mkdir(trashEntry, { recursive: false });
    try {
      await rename(resolved.directory, trashedSessionDirectory);
      const manifest = {
        profile,
        sessionId,
        title: summary.title,
        deletedAt: new Date().toISOString(),
        status: summary.status,
        recordCount: summary.recordCount,
        transcriptBytes: summary.transcriptBytes,
        createdAt: summary.createdAt,
        updatedAt: summary.updatedAt,
      };
      await writeFile(path.join(trashEntry, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
    } catch (error) {
      if (await directoryExists(trashedSessionDirectory)) {
        await rename(trashedSessionDirectory, resolved.directory).catch(() => {});
      }
      await rm(trashEntry, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
    summaryCache.delete(resolved.directory);
    return { profile, id: sessionId, title: summary.title, status: summary.status };
  }

  async function restoreSession(profile, sessionId) {
    const resolved = sessionDirectory(profile, sessionId);
    const trashEntry = path.join(resolved.brain, TRASH_DIRECTORY, sessionId);
    const trashedSessionDirectory = path.join(trashEntry, "session");
    if (!(await directoryExists(trashedSessionDirectory))) {
      throw new ApiError(404, "TRASH_ITEM_NOT_FOUND", "Trashed session not found.");
    }
    if (await directoryExists(resolved.directory)) {
      throw new ApiError(409, "SESSION_ALREADY_EXISTS", "A session with this identifier already exists.");
    }
    await rename(trashedSessionDirectory, resolved.directory);
    await rm(trashEntry, { recursive: true, force: true });
    summaryCache.delete(resolved.directory);
    return { profile, id: sessionId, restored: true };
  }

  async function purgeSession(profile, sessionId, input = {}) {
    if (input.confirmSessionId !== sessionId) {
      throw new ApiError(400, "CONFIRMATION_REQUIRED", "Confirm the session identifier before permanent deletion.");
    }
    const resolved = sessionDirectory(profile, sessionId);
    const trashEntry = path.join(resolved.brain, TRASH_DIRECTORY, sessionId);
    if (!(await directoryExists(trashEntry))) {
      throw new ApiError(404, "TRASH_ITEM_NOT_FOUND", "Trashed session not found.");
    }
    await rm(trashEntry, { recursive: true, force: false });
    summaryCache.delete(resolved.directory);
    return { profile, id: sessionId, purged: true };
  }

  async function getOverview() {
    const profiles = [];
    for (const profile of PROFILE_NAMES) {
      const root = roots.get(profile) || null;
      const available = root ? await directoryExists(path.join(root, "brain")) : false;
      const sessions = available ? await listProfileSessions(profile) : [];
      const trash = available ? await listTrash(profile) : [];
      profiles.push({
        id: profile,
        configured: Boolean(root),
        available,
        sessionCount: sessions.length,
        trashCount: trash.length,
        transcriptBytes: sessions.reduce((total, session) => total + (session.transcriptBytes || 0), 0),
        trashTranscriptBytes: trash.reduce((total, item) => total + (item.transcriptBytes || 0), 0),
      });
    }
    return {
      configured: roots.size > 0,
      configError: parsed.error,
      profiles,
      trashDirectory: TRASH_DIRECTORY,
    };
  }

  async function listTaskLogs(profile, sessionId) {
    const resolved = sessionDirectory(profile, sessionId);
    const directory = path.join(resolved.directory, ".system_generated", "tasks");
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return { items: [] };
      throw error;
    }
    const items = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".log")) continue;
      try {
        const info = await lstat(path.join(directory, entry.name));
        items.push({ name: entry.name, size: info.size, mtime: info.mtimeMs });
      } catch {
        continue;
      }
    }
    items.sort((left, right) => left.name.localeCompare(right.name));
    return { items };
  }

  async function readTaskLog(profile, sessionId, name) {
    if (!/^task-[A-Za-z0-9._-]+\.log$/.test(name)) {
      throw new ApiError(400, "INVALID_TASK_LOG", "Invalid task log name.");
    }
    const resolved = sessionDirectory(profile, sessionId);
    const file = path.join(resolved.directory, ".system_generated", "tasks", name);
    let info;
    try {
      info = await lstat(file);
    } catch {
      throw new ApiError(404, "TASK_LOG_NOT_FOUND", "Task log not found.");
    }
    if (!info.isFile()) throw new ApiError(404, "TASK_LOG_NOT_FOUND", "Task log not found.");
    if (info.size > TASK_LOG_READ_LIMIT) {
      const handle = await open(file, "r");
      try {
        const buffer = Buffer.alloc(TASK_LOG_READ_LIMIT);
        const { bytesRead } = await handle.read(buffer, 0, TASK_LOG_READ_LIMIT, 0);
        return { name, size: info.size, truncated: true, content: buffer.subarray(0, bytesRead).toString("utf8") };
      } finally {
        await handle.close();
      }
    }
    const content = await readFile(file, "utf8");
    return { name, size: info.size, truncated: false, content };
  }

  return {
    getOverview,
    listSessions,
    listProjects,
    getSession,
    listTrash,
    trashSession,
    restoreSession,
    purgeSession,
    listTaskLogs,
    readTaskLog,
  };
}
