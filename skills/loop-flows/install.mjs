#!/usr/bin/env node
// Installs the hooks of loop-flows:
// - flow-guard: refuses the launch of a flow step's agent with the wrong subagent type, model or
//   prompt;
// - flow-context (Claude Code): while a session designs a flow, adds to the user's next message
//   what they did in the page (a version they went back to, a change by hand, notes).
// The flows run without them: the checks, the worktrees and the lock are in loop-flow.mjs.
// For Antigravity it installs no hook but the agents a flow's steps can run as sessions in herdr
// panes ("run": { "harness": "agy", … }): flow-planner, flow-implementer and flow-reviewer, as the
// plugin <config>/plugins/loop-flows (~/.gemini/config; ANTIGRAVITY_CLI_CONFIG_DIR is honoured).
//
//   node install.mjs [--target claude|cursor|antigravity] [--dry-run]   installs, for every harness found
//   node install.mjs --check                                what is installed; exit 0 when ready
//   node install.mjs --uninstall                            removes the hook and its entries
//
// Per harness it copies the hooks to <config>/hooks/loop-flows/ and registers them in settings.json
// (Claude Code: PreToolUse on Agent, UserPromptSubmit) or hooks.json (Cursor: subagentStart). It touches only its
// own entries and backs the file up first (<file>.bak-loop-flows). No dependencies.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const has = (name) => args.includes(name);
const known = ["--target", "--dry-run", "--check", "--uninstall", "--help"];
const stray = args.find((a, i) => a.startsWith("--") ? !known.includes(a) : args[i - 1] !== "--target");
if (has("--help") || stray) {
  console.error(`${stray ? `unknown argument ${stray}\n\n` : ""}usage: node install.mjs [--target claude|cursor|antigravity] [--dry-run] | --check | --uninstall`);
  process.exit(stray ? 2 : 0);
}
const DRY = has("--dry-run"), CHECK = has("--check"), UNINSTALL = has("--uninstall");
const HOOK = "flow-guard.mjs";
const CONTEXT = "flow-context.mjs";
const HARNESSES = {
  claude: { label: "Claude Code", dir: process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), hookFile: "settings.json" },
  cursor: { label: "Cursor", dir: process.env.CURSOR_CONFIG_DIR ?? join(homedir(), ".cursor"), hookFile: "hooks.json" },
};
const AGY_DIR = process.env.ANTIGRAVITY_CLI_CONFIG_DIR ?? join(homedir(), ".gemini", "config");
const asked = args.includes("--target") ? args[args.indexOf("--target") + 1] : null;
if (asked && !HARNESSES[asked] && asked !== "antigravity") {
  console.error("--target is claude, cursor or antigravity");
  process.exit(2);
}
const agy = asked === "antigravity" || (!asked && existsSync(AGY_DIR));
const targets = asked ? (asked === "antigravity" ? [] : [asked]) : Object.keys(HARNESSES).filter((h) => existsSync(HARNESSES[h].dir));
if (targets.length === 0 && !agy) {
  console.error("Neither ~/.claude nor ~/.cursor exists: name the harness with --target.");
  process.exit(1);
}

const hookAt = (harness) => join(HARNESSES[harness].dir, "hooks", "loop-flows", HOOK);
const command = (harness) => `node "${hookAt(harness)}" --harness ${harness}`;
const OURS = /[\\/]hooks[\\/]loop-flows[\\/]flow-(guard|context)\.mjs/;
const isOurs = (hook) => [hook?.command, ...(hook?.args ?? [])].some((s) => typeof s === "string" && OURS.test(s));

/** The hook file's data without our entries, and with them again unless uninstalling. */
function registered(harness, data) {
  const claude = harness === "claude";
  for (const event of Object.keys(data.hooks ?? {})) {
    if (!Array.isArray(data.hooks[event])) continue;
    data.hooks[event] = claude
      ? data.hooks[event].map((g) => (Array.isArray(g?.hooks) ? { ...g, hooks: g.hooks.filter((h) => !isOurs(h)) } : g)).filter((g) => !Array.isArray(g?.hooks) || g.hooks.length > 0)
      : data.hooks[event].filter((entry) => !isOurs(entry));
    if (data.hooks[event].length === 0) delete data.hooks[event];
  }
  if (UNINSTALL) {
    if (data.hooks && Object.keys(data.hooks).length === 0) delete data.hooks;
    return data;
  }
  data.hooks ??= {};
  if (claude) {
    (data.hooks.PreToolUse ??= []).push({ matcher: "Agent", hooks: [{ type: "command", command: command(harness), timeout: 10 }] });
    (data.hooks.UserPromptSubmit ??= []).push({ hooks: [{ type: "command", command: command(harness).replace(HOOK, CONTEXT), timeout: 10 }] });
  } else {
    data.version ??= 1;
    (data.hooks.subagentStart ??= []).push({ command: command(harness), timeout: 10 });
  }
  return data;
}

function readJson(file) {
  if (!existsSync(file)) return { text: "", data: {} };
  const text = readFileSync(file, "utf8");
  try {
    return { text, data: JSON.parse(text) };
  } catch (e) {
    console.error(`Cannot parse ${file}: ${e.message}. Fix it and run again.`);
    process.exit(1);
  }
}

let ready = true;

// ---------------------------------------------------------------- Antigravity: the agents of pane steps
// Each agent can be the main agent of a session (`agy --agent <name>`, which a pane step starts)
// and is not offered as a subagent. Native tool names: an omitted list is a small read-only set.
const AGY_AGENTS = {
  "flow-planner": "[view_file, grep_search, find_by_name, list_dir, run_command, write_to_file, replace_file_content, search_web, read_url_content]",
  "flow-implementer": "[view_file, grep_search, find_by_name, list_dir, write_to_file, replace_file_content, multi_replace_file_content, run_command, manage_task, command_status]",
  "flow-reviewer": "[view_file, grep_search, find_by_name, list_dir, run_command, command_status, write_to_file]",
};
const PLUGIN_DIR = join(AGY_DIR, "plugins", "loop-flows");
function agyFiles() {
  const files = { "plugin.json": `${JSON.stringify({ name: "loop-flows", description: "The agents that steps of a loop-flows flow run as Antigravity sessions in herdr panes: flow-planner, flow-implementer, flow-reviewer.", version: "1.0.0" }, null, 2)}\n` };
  for (const [name, tools] of Object.entries(AGY_AGENTS)) {
    const source = readFileSync(join(here, "agents", `${name}.md`), "utf8");
    files[join("agents", `${name}.md`)] = source.replace(/^---\n([\s\S]*?)\n---/, (all, head) => `---\n${head}\nmainAgent: true\nsubagent: false\ntools: ${tools}\n---`);
  }
  return files;
}
if (agy) {
  console.log(`Antigravity CLI (${PLUGIN_DIR})`);
  const files = agyFiles();
  for (const [rel, text] of Object.entries(files)) {
    const at = join(PLUGIN_DIR, rel);
    const now = existsSync(at) ? readFileSync(at, "utf8") : null;
    if (CHECK) {
      const [mark, what] = now === null ? ["FAIL", `${rel}: missing`] : now !== text ? ["warn", `${rel}: out of date (or edited): run the install again`] : ["ok", rel];
      console.log(`  ${mark.padEnd(5)} ${what}`);
      if (mark === "FAIL") ready = false;
    } else if (UNINSTALL) {
      if (now !== null) {
        console.log(`  - ${at}`);
        if (!DRY) rmSync(at);
      }
    } else if (now === text) console.log(`  = ${at}`);
    else {
      console.log(`  ${now === null ? "+" : "~"} ${at}`);
      if (!DRY) {
        mkdirSync(dirname(at), { recursive: true });
        writeFileSync(at, text);
      }
    }
  }
  if (UNINSTALL && !DRY && existsSync(PLUGIN_DIR)) rmSync(PLUGIN_DIR, { recursive: true, force: true });
  if (CHECK) {
    let off = false;
    try {
      off = JSON.parse(readFileSync(join(AGY_DIR, "config.json"), "utf8")).plugins?.["loop-flows"]?.enabled === false;
    } catch {
      // no config.json: the plugin is on
    }
    console.log(off ? "  FAIL  the plugin is disabled: agy plugin enable loop-flows" : "  ok    plugin enabled");
    if (off) ready = false;
  }
}

for (const harness of targets) {
  const { label, dir, hookFile } = HARNESSES[harness];
  const file = join(dir, hookFile);
  const fresh = readFileSync(join(here, "hooks", HOOK), "utf8");
  // The other files of the hooks folder: the context hook, and where the flow script is, for the commands it names.
  const extra = harness === "claude" ? { [CONTEXT]: readFileSync(join(here, "hooks", CONTEXT), "utf8"), "loop-flow.path": `${join(here, "loop-flow.mjs")}\n` } : {};
  const { text, data } = readJson(file);
  console.log(`${label} (${dir})`);

  if (CHECK) {
    const stale = Object.entries(extra).some(([name, text]) => !existsSync(join(dirname(hookAt(harness)), name)) || readFileSync(join(dirname(hookAt(harness)), name), "utf8") !== text);
    const copy = existsSync(hookAt(harness)) ? (stale ? "" : readFileSync(hookAt(harness), "utf8")) : null;
    const entry = JSON.stringify(data.hooks ?? {}).includes(JSON.stringify(command(harness)).slice(1, -1));
    const lines = [
      copy === null ? ["FAIL", `the hook is not installed: ${hookAt(harness)}`] : copy !== fresh ? ["warn", `the hook is out of date: run the install again`] : ["ok", `hook: ${hookAt(harness)}`],
      entry ? ["ok", `${hookFile}: flow-guard registered`] : ["FAIL", `${hookFile}: flow-guard is not registered`],
      ...(harness === "claude" ? [JSON.stringify(data.hooks?.UserPromptSubmit ?? []).includes(CONTEXT) ? ["ok", `${hookFile}: flow-context registered`] : ["FAIL", `${hookFile}: flow-context is not registered: run the install again`]] : []),
    ];
    for (const [mark, what] of lines) console.log(`  ${mark.padEnd(5)} ${what}`);
    if (lines.some(([mark]) => mark === "FAIL")) ready = false;
    continue;
  }

  // the hook's copy
  const at = hookAt(harness);
  if (UNINSTALL) {
    if (existsSync(at)) {
      console.log(`  - ${at}`);
      if (!DRY) rmSync(dirname(at), { recursive: true, force: true });
    }
  } else {
    for (const [name, text] of Object.entries({ [HOOK]: fresh, ...extra })) {
      const to = join(dirname(at), name);
      if (existsSync(to) && readFileSync(to, "utf8") === text) console.log(`  = ${to}`);
      else {
        console.log(`  ${existsSync(to) ? "~" : "+"} ${to}`);
        if (!DRY) {
          mkdirSync(dirname(to), { recursive: true });
          writeFileSync(to, text);
        }
      }
    }
  }

  // its entry
  const next = registered(harness, structuredClone(data));
  if ((text !== "" && JSON.stringify(data) === JSON.stringify(next)) || (text === "" && UNINSTALL)) console.log(`  = ${file}`);
  else {
    console.log(`  ~ ${file} (${UNINSTALL ? "hooks removed" : harness === "claude" ? "hooks: flow-guard, flow-context" : "hook: flow-guard"})`);
    if (!DRY) {
      if (text !== "") writeFileSync(`${file}.bak-loop-flows`, text);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(next, null, 2) + "\n");
    }
  }
}
if (CHECK) {
  console.log(ready ? "Ready." : `Not ready. Install: node ${join(here, "install.mjs")}`);
  process.exit(ready ? 0 : 1);
}
if (!DRY) console.log(UNINSTALL ? "Removed. Restart the harness." : "Installed. Restart the harness: hooks load at start.");
