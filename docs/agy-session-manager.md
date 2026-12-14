# AGY Project Intelligence

This module adds a local Agent Project Overview and a drill-down session history browser for four configured AGY profiles:

- dreamly
- feiyushaw
- feiyuxiaoauto
- feiyuxiaothu

## Configure history roots

Set DASHI_AGY_PROFILE_ROOTS in the environment used to start the local Taskboard service. It must be a JSON object. Each value is an absolute path to the profile directory that directly contains brain/:

~~~bash
export DASHI_AGY_PROFILE_ROOTS='{
  "dreamly": "/absolute/path/to/dreamly-profile",
  "feiyushaw": "/absolute/path/to/feiyushaw-profile",
  "feiyuxiaoauto": "/absolute/path/to/feiyuxiaoauto-profile",
  "feiyuxiaothu": "/absolute/path/to/feiyuxiaothu-profile"
}'
~~~

The scanner reads brain/<session-id>/.system_generated/logs/transcript_full.jsonl first, then transcript.jsonl, then numbered transcript chunks. It streams JSONL line by line. It does not read the thinking field. Tool-call arguments are not returned; only the tool name and args.toolSummary are exposed.

## Session lifecycle

- Move to Trash: moves the complete session directory to brain/.dashi-trash/<session-id>/session and writes a small manifest beside it.
- Restore: moves the complete session directory back to brain/<session-id>.
- Permanent delete: removes only the selected item already inside .dashi-trash.

No original session is moved or deleted during startup or scanning. The move-to-Trash and permanent-delete actions require explicit user interaction. Active sessions are not moved to Trash. Permanent deletion requires a second confirmation and the exact session ID.

The manager does not invoke the AGY CLI, change AGY settings, tokens, hooks, or other profile configuration. The API is local-only under /api/local/agy-history; it is not available through the cloud proxy.

The storage figures in this first increment count transcript bytes, not every media attachment or task log. Task-log inspection and full storage accounting can be added as a later increment.


## Project overview

The default Agent view aggregates sessions into project groups. A normalized workspace path is the preferred identity; the AGY project id is the fallback. Sessions without either are kept in profile-specific unassigned groups so unrelated work is not merged.

Each project card exposes the latest user request, latest Agent response, recent session activity, observed tool names, profile coverage, and execution-state counts. These are transcript-derived observations, not an AI-generated project assessment. A session marked Completed only describes that session's observed lifecycle; it does not imply that the overall project is complete.

The project API is available at GET /api/local/agy-history/projects and accepts an optional profile filter. The existing session timeline and Trash operations remain available through the Session History drill-down.

Project metadata is re-read when either conversation_summaries.db or a project JSON file changes. Transcript summaries remain cached by transcript file fingerprint, while project ownership is reapplied on cache hits so metadata changes do not leave stale project assignments.
