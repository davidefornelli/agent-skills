#!/usr/bin/env node
// Guard on the launch of a flow step's agent: Claude Code runs it as PreToolUse on the Agent tool,
// Cursor as subagentStart. While the session holds a run of a flow (loop-flow.mjs), a launch whose
// prompt names the result file of the step the run is at must be that step's launch:
// - the subagent type the step says, on the model the step says;
// - the task of the step in the prompt, and its WORKTREE line when the step has a worktree;
// - no subagent at all for a step with "run": that one runs in a herdr pane (`pane`).
// A launch that names no result file of the current step is not a step's launch and passes
// untouched, like every launch of a session that holds no run. Every refusal is logged in
// <config>/hooks/logs/flows.jsonl. Fails open: a problem of the hook itself lets the launch go on.
//
// It cannot see an orchestrator that does a step with its own hands instead of launching the
// agent: that rule stays with the skill.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CONFIG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const flag = process.argv.indexOf("--harness");
const REGISTERED = flag === -1 ? null : process.argv[flag + 1];

function log(entry) {
  try {
    const dir = join(CONFIG_DIR, "hooks", "logs");
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "flows.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n");
  } catch {
    // logging never breaks the hook
  }
}
/** Ends the hook. Cursor needs valid JSON on stdout from every hook. */
function reply(answer) {
  process.stdout.write(JSON.stringify(answer));
  process.exit(0);
}

let input, harness;
try {
  input = JSON.parse(readFileSync(0, "utf8").replace(/^﻿/, "") || "{}");
  // Cursor's input carries its version and camelCase event names; Claude Code's are PascalCase.
  harness = input.cursor_version !== undefined || /^[a-z]/.test(String(input.hook_event_name ?? "")) ? "cursor" : "claude";
} catch {
  reply({});
}
// Cursor also runs the hooks of ~/.claude/settings.json: each entry acts for its own harness only.
if (REGISTERED && REGISTERED !== harness) reply({});

const allow = () => reply(harness === "cursor" ? { permission: "allow" } : {});
function deny(reason) {
  if (harness === "cursor") reply({ permission: "deny", user_message: reason, agent_message: reason });
  reply({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
}

const runDir = (file) => `${file.replace(/\.(md|markdown|json)$/i, "")}.run`;
function readFlow(file) {
  const written = readFileSync(file, "utf8");
  return JSON.parse(file.endsWith(".json") ? written : written.match(/```json flow[^\n]*\n([\s\S]*?)\n```/)[1]);
}
const squeezed = (text) => String(text).replace(/\s+/g, " ").trim();
// `opus` and `claude-opus-5-5` name the same choice: two models differ when neither holds the other.
const bare = (model) => String(model).toLowerCase().replace(/\[.*$/, "").trim();
const sameModel = (a, b) => bare(a).includes(bare(b)) || bare(b).includes(bare(a));

try {
  const launch =
    harness === "cursor"
      ? { type: input.subagent_type, model: input.subagent_model, prompt: input.task, session: input.parent_conversation_id ?? input.conversation_id }
      : { type: input.tool_input?.subagent_type ?? "general-purpose", model: input.tool_input?.model, prompt: input.tool_input?.prompt, session: input.session_id };
  if (typeof launch.session !== "string" || typeof launch.prompt !== "string") allow();

  const held = join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "loop-flows", "sessions", `${launch.session.replace(/[^\w.-]/g, "_")}.json`);
  if (!existsSync(held)) allow();

  for (const file of JSON.parse(readFileSync(held, "utf8")).flows ?? []) {
    let state, flow;
    try {
      state = JSON.parse(readFileSync(join(runDir(file), "state.json"), "utf8"));
      flow = readFlow(file);
    } catch {
      continue; // a run that is gone, or a flow being edited
    }
    const now = state.current;
    if (state.ended || !now) continue;
    // The launches the step asks for: itself, or each branch of a parallel step.
    const wanted = (now.branches ?? [now]).map((unit) => ({ ...unit, said: flow.steps?.[unit.of ?? unit.step] })).filter((unit) => typeof unit.said?.agent === "string");
    // Results are named by their absolute path in the prompt the flow prints.
    const base = state.cwd ?? input.cwd ?? process.cwd();
    const unit = wanted.find((u) => launch.prompt.includes(resolve(base, u.file)) || launch.prompt.includes(u.file));
    if (!unit) continue;

    const problems = [];
    const type = String(launch.type ?? "");
    // A step with "run" is a session in a herdr pane, started by the flow's `pane` command.
    if (unit.said.run !== undefined) problems.push(`step "${unit.step}" runs in a herdr pane as a session of ${unit.said.run.harness}, not as a subagent: run \`node loop-flow.mjs ${file} pane\``);
    if (type !== unit.said.agent) problems.push(`step "${unit.step}" is done by a subagent of type \`${unit.said.agent}\`, not \`${type || "(none)"}\`. When that type is missing here, tell the user: do not launch another one`);
    if (unit.said.model && (typeof launch.model !== "string" || launch.model === "" || !sameModel(launch.model, unit.said.model))) problems.push(`step "${unit.step}" runs on the model \`${unit.said.model}\`${launch.model ? `, not \`${launch.model}\`` : ": pass it at the launch"}`);
    const task = unit.task ?? unit.said.task; // an "each" step's agents have the task of their own item
    if (typeof task === "string" && !squeezed(launch.prompt).includes(squeezed(task))) problems.push(`the prompt does not carry the task of step "${unit.step}" as the flow wrote it: launch it with the prompt \`next\` prints, whole`);
    if (unit.worktree?.path && !launch.prompt.includes(unit.worktree.path)) problems.push(`the prompt lost the line \`WORKTREE: ${unit.worktree.path}\`: the agent of step "${unit.step}" works only there`);
    if (problems.length === 0) {
      log({ event: "allowed", harness, session: launch.session, flow: file, step: unit.step, type });
      allow();
    }
    log({ event: "denied", harness, session: launch.session, flow: file, step: unit.step, type, model: launch.model ?? null, problems });
    deny(`The flow ${file} refuses this launch. ${problems.join(". ")}. The step, again: node loop-flow.mjs ${file} next`);
  }
  allow();
} catch (error) {
  log({ event: "error", error: String(error) });
  allow();
}
