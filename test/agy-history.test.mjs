import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, mkdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import { createAgyHistoryService } from "../server/agy-history.mjs";

const temporaryDirectories = [];

afterEach(async () => {
  while (temporaryDirectories.length > 0) {
    await rm(temporaryDirectories.pop(), { recursive: true, force: true });
  }
});

async function createFixture(profileSpecs) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agy-project-intelligence-"));
  temporaryDirectories.push(directory);
  const profilesDirectory = path.join(directory, "profiles");
  const projectsDirectory = path.join(profilesDirectory, "config", "projects");
  await mkdir(projectsDirectory, { recursive: true });

  const profileRoots = {};
  const databasePaths = {};
  for (const spec of profileSpecs) {
    const root = path.join(profilesDirectory, spec.profile);
    const sessionDirectory = path.join(root, "brain", spec.sessionId, ".system_generated", "logs");
    await mkdir(sessionDirectory, { recursive: true });
    profileRoots[spec.profile] = root;
    databasePaths[spec.profile] = path.join(root, "conversation_summaries.db");

    const database = new DatabaseSync(databasePaths[spec.profile]);
    database.exec(
      "create table conversation_summaries (" +
      "conversation_id text, project_id text, title text, workspace_uris text, status text)",
    );
    database.prepare(
      "insert into conversation_summaries values (?, ?, ?, ?, ?)",
    ).run(
      spec.sessionId,
      spec.projectId,
      spec.title,
      JSON.stringify([spec.workspaceUri]),
      "done",
    );
    database.close();

    const records = [
      {
        type: "USER_INPUT",
        status: "DONE",
        created_at: spec.userAt,
        content: spec.userMessage,
      },
      {
        type: "GENERIC",
        status: "DONE",
        created_at: spec.toolAt,
        tool_calls: [{ name: spec.toolName || "read_file", args: { toolSummary: "Read project source" } }],
      },
      {
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: spec.agentAt,
        content: spec.agentMessage,
      },
    ];
    await writeFile(
      path.join(sessionDirectory, "transcript_full.jsonl"),
      records.map((record) => JSON.stringify(record)).join("\n") + "\n",
      "utf8",
    );
  }

  for (const project of new Map(profileSpecs.map((spec) => [
    spec.projectId,
    { id: spec.projectId, name: spec.projectName },
  ])).values()) {
    await writeFile(
      path.join(projectsDirectory, project.id + ".json"),
      JSON.stringify(project),
      "utf8",
    );
  }

  return { projectsDirectory, profileRoots, databasePaths };
}

test("project aggregation groups profiles by normalized workspace and exposes recent work evidence", async () => {
  const fixture = await createFixture([
    {
      profile: "dreamly",
      sessionId: "session-dreamly",
      projectId: "project-a",
      projectName: "Research Workspace",
      workspaceUri: "file:///workspace/research",
      userAt: "2026-12-13T10:00:00.000Z",
      toolAt: "2026-12-13T10:01:00.000Z",
      agentAt: "2026-12-13T10:02:00.000Z",
      userMessage: "Review the inverse problem formulation and identify missing boundary conditions.",
      agentMessage: "I inspected the formulation and found two boundary-condition assumptions to verify.",
      toolName: "read_file",
    },
    {
      profile: "feiyushaw",
      sessionId: "session-feiyushaw",
      projectId: "project-b",
      projectName: "Research Workspace",
      workspaceUri: "file:///workspace/research/",
      userAt: "2026-12-14T08:00:00.000Z",
      toolAt: "2026-12-14T08:01:00.000Z",
      agentAt: "2026-12-14T08:02:00.000Z",
      userMessage: "Continue validating the FEM inverse setup with a small FEniCS parameter case.",
      agentMessage: "The small parameter case is prepared; the next step is to compare the recovered parameter against the reference.",
      toolName: "run_command",
    },
  ]);

  const service = createAgyHistoryService({ profileRoots: fixture.profileRoots });
  const overview = await service.listProjects();

  assert.equal(overview.projectCount, 1);
  assert.equal(overview.sessionCount, 2);
  assert.equal(overview.activeSessionCount, 0);
  assert.equal(overview.projects.length, 1);

  const project = overview.projects[0];
  assert.equal(project.name, "Research Workspace");
  assert.equal(project.sessionCount, 2);
  assert.deepEqual(project.profiles, ["dreamly", "feiyushaw"]);
  assert.equal(project.currentFocus, "Continue validating the FEM inverse setup with a small FEniCS parameter case.");
  assert.match(project.latestProgress, /small parameter case is prepared/);
  assert.deepEqual(project.toolNames, ["run_command", "read_file"]);
  assert.equal(project.recentSessions.length, 2);
});

test("cached transcript summaries re-read changed AGY project metadata", async () => {
  const fixture = await createFixture([
    {
      profile: "dreamly",
      sessionId: "session-cache",
      projectId: "project-a",
      projectName: "Original project name",
      workspaceUri: "file:///workspace/cache",
      userAt: "2026-12-14T08:00:00.000Z",
      toolAt: "2026-12-14T08:01:00.000Z",
      agentAt: "2026-12-14T08:02:00.000Z",
      userMessage: "Inspect the project metadata cache.",
      agentMessage: "The transcript cache should not pin stale project ownership.",
    },
  ]);

  const service = createAgyHistoryService({ profileRoots: fixture.profileRoots });
  const first = await service.listSessions();
  assert.equal(first[0].projectName, "Original project name");

  const database = new DatabaseSync(fixture.databasePaths.dreamly);
  database.prepare(
    "update conversation_summaries set project_id = ?, workspace_uris = ? where conversation_id = ?",
  ).run("project-b", JSON.stringify(["file:///workspace/cache-updated"]), "session-cache");
  database.close();

  await writeFile(
    path.join(fixture.projectsDirectory, "project-b.json"),
    JSON.stringify({ id: "project-b", name: "Updated project name" }),
    "utf8",
  );
  const dbStat = await stat(fixture.databasePaths.dreamly);
  await utimes(
    fixture.databasePaths.dreamly,
    new Date(dbStat.mtimeMs + 3_000),
    new Date(dbStat.mtimeMs + 3_000),
  );

  const second = await service.listSessions();
  assert.equal(second[0].projectId, "project-b");
  assert.equal(second[0].projectName, "Updated project name");
  assert.deepEqual(second[0].workspacePaths, ["/workspace/cache-updated"]);
  assert.equal(second[0].latestUserMessage, "Inspect the project metadata cache.");
  assert.match(second[0].latestAgentMessage, /stale project ownership/);
});
