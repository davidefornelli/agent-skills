// Shared by the loop-engineering hooks (agent-guard, subagent-verify, subagent-audit).
//
// The same scripts serve Claude Code, Cursor and Antigravity CLI. The installer registers each one
// with `--harness claude` (settings.json), `--harness cursor` (hooks.json) or `--harness
// antigravity` (the hooks.json of the loop-engineering plugin). Cursor also runs the hooks of
// ~/.claude/settings.json: a script called by the harness it was not registered for does nothing,
// so one event is handled once.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const flag = process.argv.indexOf("--harness");
const REGISTERED = flag === -1 ? null : process.argv[flag + 1];

/**
 * <config>: ~/.claude or ~/.cursor, from <config>/hooks/loop-engineering/<this file>; for
 * Antigravity ~/.gemini/config (or a project's .agents), from
 * <config>/plugins/loop-engineering/hooks/<this file>.
 */
const HERE = dirname(fileURLToPath(import.meta.url));
export const CONFIG_DIR = REGISTERED === "antigravity" ? resolve(HERE, "..", "..", "..") : resolve(HERE, "..", "..");
const LOG_DIR = join(CONFIG_DIR, "hooks", "logs");

// The loop's agent types: the planner, the two bundled implementers, the reviewer, and the
// specialists the user adopted (`loop-implementer-<name>`, `loop-reviewer-<name>`).
export const IMPLEMENTER = /^loop-implementer(-[a-z0-9][a-z0-9-]*)?$/;
export const ROLE = /^loop-(planner|(implementer|reviewer)(-[a-z0-9][a-z0-9-]*)?)$/;

/** One JSON line in <config>/hooks/logs/<file>. Logging never breaks a hook. */
export function log(file, entry) {
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    appendFileSync(join(LOG_DIR, file), JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n");
  } catch {
    // ignored on purpose
  }
}

/** Ends the hook with an answer. Cursor needs valid JSON on stdout from every hook. */
export function reply(answer) {
  process.stdout.write(JSON.stringify(answer));
  process.exit(0);
}

// Antigravity reads `{}` from a PreToolUse hook as a refusal: there a neutral answer is an
// explicit allow. Known once the input is read; before that, from the registration.
let neutral = REGISTERED === "antigravity" ? { decision: "allow" } : {};

/** Ends the hook without acting: a neutral answer for the harness and the event. */
export function pass() {
  reply(neutral);
}

/**
 * The hook's input and the harness that called it. Ends the hook, without acting, on unreadable
 * input or when the caller is not the harness this entry was registered for.
 */
export function start(logFile) {
  let input;
  try {
    input = JSON.parse(readFileSync(0, "utf8").replace(/^﻿/, "") || "{}");
  } catch (e) {
    log(logFile, { event: "bad_input", error: String(e) });
    pass();
  }
  // Cursor's input carries its version and camelCase event names (subagentStop); Antigravity's
  // keys are camelCase (conversationId) with PascalCase events; Claude Code's keys are snake_case
  // (session_id) with PascalCase events (SubagentStop).
  const cursor = input.cursor_version !== undefined || /^[a-z]/.test(String(input.hook_event_name ?? ""));
  const harness = cursor ? "cursor" : input.conversationId !== undefined && input.hookEventName !== undefined ? "antigravity" : "claude";
  neutral = harness === "antigravity" && input.hookEventName === "PreToolUse" ? { decision: "allow" } : {};
  if (REGISTERED && REGISTERED !== harness) pass();
  return { input, harness };
}

/** The `key: value` lines of a Markdown file's front matter. */
export function frontmatter(file) {
  const head = /^---\r?\n([\s\S]*?)\r?\n---/.exec(readFileSync(file, "utf8"))?.[1] ?? "";
  const out = {};
  for (const line of head.split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*):[ \t]*(.*)$/.exec(line);
    if (kv) out[kv[1]] = kv[2].trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  return out;
}

/**
 * Antigravity: how this conversation was started, when a parent launched it as a subagent:
 * `{ type, prompt, role, workspace, model, parent }`, else null. Antigravity passes no agent type
 * to hooks; the launch is the message the parent's `invoke_subagent` left in the subagent's
 * messages folder (`<artifactDirectoryPath>/.system_generated/messages/<id>.json`).
 */
export function antigravityLaunch(input) {
  try {
    const dir = join(String(input.artifactDirectoryPath ?? ""), ".system_generated", "messages");
    if (!input.artifactDirectoryPath || !existsSync(dir)) return null;
    const messages = [];
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".json") || f === "read.json") continue;
      try {
        messages.push(JSON.parse(readFileSync(join(dir, f), "utf8")));
      } catch {
        // a message being written
      }
    }
    messages.sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));
    const first = messages.find((m) => m?.sourceMetadata?.tool?.toolCall?.name === "invoke_subagent");
    if (!first) return null;
    const args = JSON.parse(first.sourceMetadata.tool.toolCall.argumentsJson ?? "{}");
    return { type: args.TypeName, prompt: args.Prompt ?? first.content ?? "", role: args.Role, workspace: args.Workspace, model: args.Model, parent: first.sender };
  } catch {
    return null;
  }
}
