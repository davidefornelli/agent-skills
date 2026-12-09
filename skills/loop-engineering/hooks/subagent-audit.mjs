#!/usr/bin/env node
// SubagentStop hook (Claude Code) / subagentStop hook (Cursor) / Stop hook (Antigravity): one line
// per finished subagent in <config>/hooks/logs/subagents.jsonl (harness, type, session, model,
// seconds, tool calls, the first line of its last message, transcript). Observation only: it never
// keeps the subagent going.
//
// Cursor passes duration and counts. Claude Code does not: they are read from the subagent's own
// transcript (agent_transcript_path). Antigravity runs Stop in every conversation, without the
// agent type: a line is written only for a subagent (its launch message names the type), and a
// subagent that is resumed stops again, so each line counts the steps since its previous one.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR, antigravityLaunch, log, pass, start } from "./common.mjs";

const LOG = "subagents.jsonl";

/** Start, end, model and tool calls of a Claude Code subagent, from its JSONL transcript. */
function fromTranscript(path) {
  const out = { started_at: undefined, ended_at: undefined, model: undefined, tool_calls: 0 };
  if (!path || !existsSync(path)) return out;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof rec.timestamp === "string") {
      out.started_at ??= rec.timestamp;
      out.ended_at = rec.timestamp;
    }
    const msg = rec.message;
    if (msg?.role === "assistant") {
      if (typeof msg.model === "string") out.model = msg.model;
      if (Array.isArray(msg.content)) out.tool_calls += msg.content.filter((b) => b?.type === "tool_use").length;
    }
  }
  return out;
}

/** Antigravity: the steps of a transcript_full.jsonl after step `after`. */
function antigravityTurn(path, after, parent) {
  const out = { started_at: undefined, ended_at: undefined, model: undefined, tool_calls: 0, last: after, summary: undefined };
  if (!path || !existsSync(path)) return out;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof rec.step_index !== "number" || rec.step_index <= after) continue;
    out.last = Math.max(out.last, rec.step_index);
    if (typeof rec.created_at === "string") {
      out.started_at ??= rec.created_at;
      out.ended_at = rec.created_at;
    }
    if (typeof rec.model === "string") out.model = rec.model;
    for (const call of Array.isArray(rec.tool_calls) ? rec.tool_calls : []) {
      out.tool_calls++;
      if (call?.name === "send_message" && call.args?.Recipient === parent) out.summary = call.args.Message;
    }
  }
  return out;
}

const firstLine = (text) => (String(text ?? "").split(/\r?\n/).find((l) => l.trim() !== "") ?? "").slice(0, 200);

const { input, harness } = start(LOG);
try {
  if (harness === "antigravity") {
    const launch = antigravityLaunch(input);
    if (!launch) pass();
    const id = input.conversationId;
    const mark = join(CONFIG_DIR, "hooks", "state", `audit-${id}.json`);
    let after = -1;
    try {
      after = JSON.parse(readFileSync(mark, "utf8")).last ?? -1;
    } catch {
      // the first stop of this subagent
    }
    const t = antigravityTurn(input.transcriptPath, after, launch.parent);
    try {
      mkdirSync(join(CONFIG_DIR, "hooks", "state"), { recursive: true });
      writeFileSync(mark, JSON.stringify({ last: t.last }));
    } catch {
      // a lost mark only means the next line counts this turn again
    }
    log(LOG, {
      event: "stop",
      harness,
      type: launch.type,
      id,
      session: launch.parent,
      model: t.model ?? input.modelName,
      started_at: t.started_at,
      ended_at: t.ended_at,
      seconds: t.started_at && t.ended_at ? Math.round((Date.parse(t.ended_at) - Date.parse(t.started_at)) / 1000) : undefined,
      tool_calls: t.tool_calls,
      continued: after >= 0,
      status: input.terminationReason,
      summary: firstLine(t.summary),
      transcript: input.transcriptPath,
    });
  } else if (harness === "cursor") {
    log(LOG, {
      event: "stop",
      harness,
      type: input.subagent_type,
      session: input.parent_conversation_id ?? input.conversation_id,
      model: input.subagent_model ?? input.model,
      status: input.status,
      description: input.description,
      seconds: typeof input.duration_ms === "number" ? Math.round(input.duration_ms / 1000) : undefined,
      tool_calls: input.tool_call_count,
      messages: input.message_count,
      loop_count: input.loop_count,
      modified_files: Array.isArray(input.modified_files) ? input.modified_files.length : undefined,
      summary: firstLine(input.summary),
      transcript: input.agent_transcript_path,
    });
  } else {
    const t = fromTranscript(input.agent_transcript_path);
    log(LOG, {
      event: "stop",
      harness,
      type: input.agent_type,
      id: input.agent_id,
      session: input.session_id,
      model: t.model,
      started_at: t.started_at,
      ended_at: t.ended_at,
      seconds: t.started_at && t.ended_at ? Math.round((Date.parse(t.ended_at) - Date.parse(t.started_at)) / 1000) : undefined,
      tool_calls: t.tool_calls,
      continued: input.stop_hook_active === true,
      summary: firstLine(input.last_assistant_message),
      transcript: input.agent_transcript_path,
    });
  }
} catch {
  // observation only: never break the subagent
}
pass();
