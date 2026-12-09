#!/usr/bin/env node
// Guard on the launch of a loop subagent: Claude Code runs it as PreToolUse on the Agent tool
// (its SubagentStart cannot refuse a start), Cursor as subagentStart, Antigravity as PreToolUse on
// invoke_subagent. It refuses:
// - an implementer without its `WORKTREE: <absolute path>` and `BASE: <ref>` lines (the check
//   after it reads them);
// - a loop agent launched on a model other than the one its agent file sets (`model:` in the
//   front matter; `inherit` or no line leaves the model free);
// - in Antigravity, an implementer launched with its own workspace (`Workspace: branch` or
//   `share`): the loop gives each implementer the worktree of its WORKTREE line.
// Other agent types pass untouched. Every decision is logged. Fails open: a problem of the hook
// itself lets the launch go on.
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CONFIG_DIR, IMPLEMENTER, ROLE, frontmatter, log, pass, reply, start } from "./common.mjs";

const LOG = "subagents.jsonl";

const { input, harness } = start(LOG);

const allow = () => reply(harness === "cursor" ? { permission: "allow" } : harness === "antigravity" ? { decision: "allow" } : {});
function deny(reason) {
  if (harness === "cursor") reply({ permission: "deny", user_message: reason, agent_message: reason });
  if (harness === "antigravity") reply({ decision: "deny", reason });
  reply({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
}

/** The agent file the harness will load for this type: the project's before the user's. */
function agentFile(type) {
  const dirs = [];
  if (harness === "antigravity") {
    // A workspace's .agents (from the working folder up), then ~/.gemini/config; in each, the
    // agents folder and the agents of its plugins. A file is <type>.md or <type>/agent.md.
    const roots = [];
    for (let d = input.cwd; typeof d === "string" && d !== ""; d = dirname(d)) {
      roots.push(join(d, ".agents"));
      if (dirname(d) === d) break;
    }
    roots.push(CONFIG_DIR);
    for (const root of roots) {
      dirs.push(join(root, "agents"));
      const plugins = join(root, "plugins");
      if (existsSync(plugins)) for (const p of readdirSync(plugins).sort()) dirs.push(join(plugins, p, "agents"));
    }
    return dirs.flatMap((d) => [join(d, `${type}.md`), join(d, type, "agent.md")]).find((f) => existsSync(f));
  }
  if (harness === "cursor") {
    for (const root of input.workspace_roots ?? []) for (const d of [".cursor", ".claude", ".codex"]) dirs.push(join(root, d, "agents"));
    dirs.push(join(CONFIG_DIR, "agents"), join(homedir(), ".claude", "agents"), join(homedir(), ".codex", "agents"));
  } else {
    for (let d = input.cwd; typeof d === "string" && d !== ""; d = dirname(d)) {
      dirs.push(join(d, ".claude", "agents"));
      if (dirname(d) === d) break;
    }
    dirs.push(join(CONFIG_DIR, "agents"));
  }
  return dirs.map((d) => join(d, `${type}.md`)).find((f) => existsSync(f));
}

// `opus` and `claude-opus-5-5`, `grok-4.7-xhigh` and `grok-4.7-xhigh-fast[context=1m]` name the
// same choice: a model contradicts the file only when neither name contains the other.
const bare = (model) => String(model).toLowerCase().replace(/\[.*$/, "").trim();
const sameModel = (a, b) => bare(a).includes(bare(b)) || bare(b).includes(bare(a));

try {
  const launch =
    harness === "cursor"
      ? { type: input.subagent_type, model: input.subagent_model, prompt: input.task, session: input.parent_conversation_id ?? input.conversation_id }
      : harness === "antigravity"
        ? { type: input.toolCall?.args?.TypeName, model: input.toolCall?.args?.Model, prompt: input.toolCall?.args?.Prompt, workspace: input.toolCall?.args?.Workspace, session: input.conversationId }
        : { type: input.tool_input?.subagent_type, model: input.tool_input?.model, prompt: input.tool_input?.prompt, session: input.session_id };
  const type = String(launch.type ?? "");
  if (harness === "antigravity" && input.toolCall?.name !== "invoke_subagent") allow();
  if (!ROLE.test(type)) allow();

  const problems = [];
  const file = agentFile(type);
  const pinned = file ? frontmatter(file).model : undefined;
  // Antigravity's `Model: "inherit"` is its default, and the agent file's model wins over it.
  if (harness === "antigravity" && launch.model === "inherit") launch.model = undefined;
  if (typeof launch.model === "string" && launch.model !== "" && pinned && pinned !== "inherit" && !sameModel(launch.model, pinned)) {
    problems.push(
      `${type} runs on "${pinned}" (the model line of ${file}), not on "${launch.model}": launch it without a model. ` +
        "To change the model of a role, edit that line or run the skill's install.mjs with --model.",
    );
  }
  if (IMPLEMENTER.test(type) && harness === "antigravity" && /^(branch|share)$/.test(String(launch.workspace ?? ""))) {
    problems.push(`${type} works in the worktree of its WORKTREE line: launch it with Workspace "inherit", not "${launch.workspace}".`);
  }
  if (IMPLEMENTER.test(type)) {
    const prompt = String(launch.prompt ?? "");
    if (!/^\s*WORKTREE:\s*(\/|[A-Za-z]:[\\/])/m.test(prompt)) {
      problems.push(`${type} needs a line "WORKTREE: <absolute path of its git worktree>" in its prompt.`);
    }
    if (!/^\s*BASE:\s*\S/m.test(prompt)) {
      problems.push(`${type} needs a line "BASE: <commit its branch started from>" in its prompt: the check after it covers the changes since BASE.`);
    }
  }

  const entry = { event: "guard", harness, type, model: launch.model, pinned, session: launch.session };
  if (problems.length > 0) {
    log(LOG, { ...entry, decision: "deny", problems });
    deny(problems.join("\n"));
  }
  log(LOG, { ...entry, decision: "allow" });
  allow();
} catch (e) {
  log(LOG, { event: "guard", error: String(e) });
  pass();
}
