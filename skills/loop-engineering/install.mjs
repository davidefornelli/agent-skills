#!/usr/bin/env node
// Installs what the loop-engineering skill needs besides itself, for Claude Code, Cursor and
// Antigravity CLI:
// - the four subagents (loop-planner, loop-implementer, loop-implementer-senior, loop-reviewer)
//   into <config>/agents, each with the model of its role;
// - the specialists: agents of the user adopted into the loop as `loop-implementer-<name>` or
//   `loop-reviewer-<name>` (--adopt). An adopted copy is generated: the role's rules from this
//   skill, then the original agent's text, with the original's model and tools. Every run writes
//   the copies again from their originals;
// - the hooks into <config>/hooks/loop-engineering and their entries in the harness's hook file
//   (Claude Code: settings.json, PreToolUse on Agent and SubagentStop; Cursor: hooks.json,
//   subagentStart and subagentStop).
// <config> is ~/.claude or ~/.cursor (CLAUDE_CONFIG_DIR and CURSOR_CONFIG_DIR are honoured).
// Antigravity gets all of it as one plugin, <config>/plugins/loop-engineering (<config> is
// ~/.gemini/config; ANTIGRAVITY_CLI_CONFIG_DIR is honoured): plugin.json, agents/, hooks/ and the
// plugin's own hooks.json (PreToolUse on invoke_subagent and send_message, Stop). The user's
// ~/.gemini/config/hooks.json is not touched.
//
// Idempotent. A new run keeps the model (and effort) of each installed agent, touches only the
// hook entries that point into hooks/loop-engineering, and writes a hook file (after a backup in
// <file>.bak-loop-engineering) only when it changes.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const USAGE = `Usage: node install.mjs [options]

  --target claude|cursor|antigravity|all
                              the harness to set up (default: each one whose config folder exists)
  --model <role>=<model>      the model of a role: planner, implementer, senior, reviewer.
                              Repeatable; needs one target. Claude Code takes opus, sonnet, haiku,
                              inherit or a full model id; Cursor takes inherit or an id from
                              \`cursor-agent --list-models\`; Antigravity takes inherit, flash or pro
                              (it ignores an agent with any other model).
  --adopt <agent>=<role>[:<name>]
                              adopt one of your own agents as a specialist of the loop: role is
                              implementer or reviewer, name (default: the agent's) is what a plan
                              says to get it. Writes loop-<role>-<name> next to the original, which
                              stays; every later run writes the copy again from the original.
                              Repeatable; needs one target. To drop a specialist, delete its file.
  --project <dir>             install only the agents, into <dir>/.claude/agents or
                              <dir>/.cursor/agents (needs --target claude|cursor), with the
                              specialists of the user's folder. The Cursor CLI loads subagents only
                              from the workspace. With --target antigravity: the whole plugin, into
                              <dir>/.agents/plugins/loop-engineering.
  --check                     change nothing: report what is installed (exit 0 ready, 1 not)
  --force                     replace agents whose text differs from the bundled one (their model
                              is kept) and delete the agents of older versions
  --dry-run                   print what would change, write nothing
  --with-permissions          Claude Code: also add permissions.ask for git push, npm publish,
                              git reset --hard, git branch -D and git clean -f
  --uninstall                 remove the hook entries, the hooks folder, the unedited agents and
                              the adopted copies (permissions.ask stays: remove those lines by
                              hand)`;

function usage(problem) {
  console.error(`${problem}\n\n${USAGE}`);
  process.exit(2);
}

// ---------------------------------------------------------------- what is installed
// Default front matter per role. Cursor agents carry only the model: `inherit` follows the model
// of the conversation that launches them.
const ROLES = {
  planner: { agent: "loop-planner", claude: { model: "opus", effort: "high", tools: "Read, Grep, Glob, Bash, WebFetch, WebSearch, Write" } },
  implementer: { agent: "loop-implementer", claude: { model: "sonnet", effort: "medium" } },
  senior: { agent: "loop-implementer-senior", claude: { model: "opus", effort: "medium" } },
  reviewer: { agent: "loop-reviewer", claude: { model: "opus", effort: "high", tools: "Read, Grep, Glob, Bash, Write" } },
};
for (const role of Object.values(ROLES)) role.cursor = { model: "inherit" };
// Antigravity agents: subagents only, with the tools of the role (native names: an omitted list is
// a small read-only set, an unknown name can hang the subagent). `inherit` follows the
// orchestrator's model, `flash` and `pro` are Antigravity's own tiers.
const READ_TOOLS = ["view_file", "grep_search", "find_by_name", "list_dir"];
const AGY_TOOLS = {
  planner: [...READ_TOOLS, "run_command", "write_to_file", "replace_file_content", "search_web", "read_url_content"],
  implementer: [...READ_TOOLS, "write_to_file", "replace_file_content", "multi_replace_file_content", "run_command", "manage_task", "command_status"],
  reviewer: [...READ_TOOLS, "run_command", "command_status", "write_to_file"],
};
AGY_TOOLS.senior = AGY_TOOLS.implementer;
for (const [key, role] of Object.entries(ROLES)) role.antigravity = { model: "inherit", tools: `[${AGY_TOOLS[key].join(", ")}]` };
const AGY_MODELS = ["inherit", "flash", "pro"];
const PLUGIN = "loop-engineering";

const HARNESSES = {
  claude: { label: "Claude Code", dir: process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), projectDir: ".claude", hookFile: "settings.json" },
  cursor: { label: "Cursor", dir: process.env.CURSOR_CONFIG_DIR ?? join(homedir(), ".cursor"), projectDir: ".cursor", hookFile: "hooks.json" },
  antigravity: { label: "Antigravity CLI", dir: process.env.ANTIGRAVITY_CLI_CONFIG_DIR ?? join(homedir(), ".gemini", "config"), projectDir: ".agents", hookFile: "hooks.json" },
};
const ONE = "--target claude, --target cursor or --target antigravity";

const HOOKS = ["agent-guard.mjs", "subagent-audit.mjs", "subagent-verify.mjs"];
const HOOK_FILES = ["common.mjs", ...HOOKS];
const LEGACY_AGENTS = ["loop-implementer-sonnet.md", "loop-implementer-opus.md"];
// Hook matchers, as regular expressions: the bundled agents and the adopted specialists.
const ANY_ROLE = "^loop-(planner|(implementer|reviewer)(-[a-z0-9-]+)?)$";
const ANY_IMPLEMENTER = "^loop-implementer(-[a-z0-9-]+)?$";
// A specialist's name, and the names a plan already uses for something else.
const NAME = /^[a-z0-9][a-z0-9-]*$/;
const RESERVED = { implementer: ["standard", "senior", "sonnet", "opus"], reviewer: ["spec", "quality", "final"] };
const ASK = ["Bash(git push:*)", "Bash(npm publish:*)", "Bash(git reset --hard:*)", "Bash(git branch -D:*)", "Bash(git clean -f:*)"];

// ---------------------------------------------------------------- options
const SWITCHES = ["--check", "--force", "--dry-run", "--with-permissions", "--uninstall"];
const VALUED = ["--target", "--model", "--project", "--adopt"];
const on = new Set();
const MODELS = {};
const ADOPT = [];
let target = null;
let project = null;
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  let name = argv[i];
  let value;
  if (name === "--help" || name === "-h") {
    console.log(USAGE);
    process.exit(0);
  }
  if (SWITCHES.includes(name)) {
    on.add(name);
    continue;
  }
  const eq = name.indexOf("=");
  if (eq !== -1 && VALUED.includes(name.slice(0, eq))) [name, value] = [name.slice(0, eq), name.slice(eq + 1)];
  if (!VALUED.includes(name)) usage(`Unknown option ${name}.`);
  value ??= argv[++i];
  if (value === undefined || value === "") usage(`${name} needs a value.`);
  if (name === "--target") {
    if (!["claude", "cursor", "antigravity", "all"].includes(value)) usage(`--target is claude, cursor, antigravity or all, not "${value}".`);
    target = value;
  } else if (name === "--project") {
    project = resolve(value);
  } else if (name === "--adopt") {
    const m = /^(.+)=(implementer|reviewer)(?::(.+))?$/.exec(value);
    if (!m) usage(`--adopt takes <agent>=<role>[:<name>] with role implementer or reviewer, not "${value}".`);
    const [, agent, role, specialty = agent] = m;
    if (!NAME.test(specialty)) {
      usage(`--adopt ${value}: "${specialty}" cannot name a specialist (lowercase letters, digits and dashes). Give one: --adopt "${agent}=${role}:<name>".`);
    }
    if (RESERVED[role].includes(specialty)) {
      usage(`--adopt ${value}: the loop already uses "${specialty}" for ${role === "implementer" ? "an implementer" : "a review stage"}. Give another name: --adopt "${agent}=${role}:<name>".`);
    }
    ADOPT.push({ agent, role, name: specialty });
  } else {
    const [role, model] = [value.slice(0, value.indexOf("=")), value.slice(value.indexOf("=") + 1)];
    if (!value.includes("=") || !ROLES[role] || !/^\S+$/.test(model)) {
      usage(`--model takes <role>=<model> with role one of ${Object.keys(ROLES).join(", ")}, not "${value}".`);
    }
    MODELS[role] = model;
  }
}
const CHECK = on.has("--check");
const FORCE = on.has("--force");
const DRY = on.has("--dry-run");
const PERMISSIONS = on.has("--with-permissions");
const UNINSTALL = on.has("--uninstall");

const targets = target === "all" ? Object.keys(HARNESSES) : target ? [target] : Object.keys(HARNESSES).filter((h) => existsSync(HARNESSES[h].dir));
if (targets.length === 0) usage(`None of ${Object.values(HARNESSES).map((h) => h.dir).join(", ")} exists: name the harness with --target.`);
if (Object.keys(MODELS).length > 0 && targets.length !== 1) usage(`Model names differ between harnesses: with --model, name one with ${ONE}.`);
if (ADOPT.length > 0 && targets.length !== 1) usage(`Agents differ between harnesses: with --adopt, name one with ${ONE}.`);
if (project && (target === null || target === "all")) usage(`--project needs ${ONE}.`);
for (const [role, model] of Object.entries(MODELS)) {
  if (targets[0] === "antigravity" && !AGY_MODELS.includes(model)) {
    usage(`--model ${role}=${model}: an Antigravity agent takes ${AGY_MODELS.join(", ")} (inherit: the orchestrator's model; flash and pro: Antigravity's tiers). It ignores an agent with any other model.`);
  }
}
if (project && !existsSync(project)) usage(`--project: ${project} does not exist.`);
if (CHECK && (FORCE || UNINSTALL || PERMISSIONS || DRY || Object.keys(MODELS).length > 0 || ADOPT.length > 0)) usage("--check changes nothing: use it alone, with --target or --project.");
if (UNINSTALL && (Object.keys(MODELS).length > 0 || ADOPT.length > 0)) usage("--uninstall takes no --model and no --adopt.");

const here = dirname(fileURLToPath(import.meta.url));
const read = (file) => readFileSync(file, "utf8");
const say = (m) => console.log((DRY ? "[dry-run] " : "") + m);

function write(file, text, message) {
  say(message);
  if (DRY) return;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function remove(path, message) {
  say(message);
  if (!DRY) rmSync(path, { recursive: true });
}

// ---------------------------------------------------------------- agents
/** A Markdown file as its front matter (verbatim, and as key → value) and the text after it. */
function parse(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { head: null, fm: {}, body: text };
  const fm = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*):[ \t]*(.*)$/.exec(line);
    if (kv) fm[kv[1]] = kv[2].trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  return { head: m[1], fm, body: text.slice(m[0].length) };
}

/** The bundled agent (front matter: name and description) with the harness's lines added. */
function render(source, harness, role, { model, effort }) {
  const extra =
    harness === "claude"
      ? { model, effort, tools: ROLES[role].claude.tools }
      : harness === "antigravity"
        ? { subagent: true, mainAgent: false, model, tools: ROLES[role].antigravity.tools }
        : { model };
  const lines = Object.entries(extra).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: ${v}`);
  return `---\n${[source.head, ...lines].join("\n")}\n---\n${source.body}`;
}

/** The text with one front matter line set, the rest untouched. */
function withLine(text, key, value) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) return null;
  const lines = m[1].split(/\r?\n/);
  const at = lines.findIndex((l) => l.startsWith(`${key}:`));
  lines.splice(at === -1 ? lines.length : at, at === -1 ? 0 : 1, `${key}: ${value}`);
  return `---\n${lines.join("\n")}\n---${text.slice(m[0].length)}`;
}

const bundled = (role) => parse(read(join(here, "agents", `${ROLES[role].agent}.md`)));
// Antigravity: the plugin's folder, in the config or in the project's .agents.
const pluginDir = (root) => join(root, "plugins", PLUGIN);
const homeOf = (harness, root) => (harness === "antigravity" ? join(pluginDir(root), "agents") : join(root, "agents"));
/** Where this run writes the loop's agents and the adopted copies. */
const agentsDir = (harness) => homeOf(harness, project ? join(project, HARNESSES[harness].projectDir) : HARNESSES[harness].dir);
/** Where the user's install keeps them. */
const userAgentsDir = (harness) => homeOf(harness, HARNESSES[harness].dir);
/** Where the user's own agents are (the originals of the specialists): project folder first. */
const originDirs = (harness) =>
  harness === "antigravity"
    ? [...new Set([project && join(project, ".agents", "agents"), join(HARNESSES[harness].dir, "agents")].filter(Boolean))]
    : [...new Set([agentsDir(harness), join(HARNESSES[harness].dir, "agents")])];

/**
 * An installed agent against the bundle: `unedited` when only its model and effort differ from
 * what this installer writes.
 */
function installed(harness, role, file) {
  if (!existsSync(file)) return null;
  const text = read(file);
  const { fm } = parse(text);
  const effort = harness === "claude" ? fm.effort : undefined;
  return { text, fm, unedited: text === render(bundled(role), harness, role, { model: fm.model, effort }) };
}

function installAgent(harness, role) {
  const file = join(agentsDir(harness), `${ROLES[role].agent}.md`);
  const now = installed(harness, role, file);
  // A project copy starts from the model of the user's copy: one choice per role and harness.
  const user = project ? installed(harness, role, join(userAgentsDir(harness), `${ROLES[role].agent}.md`)) : null;
  const defaults = ROLES[role][harness];
  const model = MODELS[role] ?? now?.fm.model ?? user?.fm.model ?? defaults.model;
  const effort = defaults.effort && (now?.fm.effort ?? user?.fm.effort ?? defaults.effort);
  const fresh = render(bundled(role), harness, role, { model, effort });
  if (!now) return write(file, fresh, `+ ${file} (model: ${model})`);
  if (now.text === fresh) return say(`= ${file} (model: ${model})`);
  const change = now.fm.model === model ? `model: ${model}` : `model: ${now.fm.model ?? "none"} → ${model}`;
  if (now.unedited) return write(file, fresh, `~ ${file} (${change})`);
  if (FORCE) return write(file, fresh, `~ ${file} (replaced with the bundled text; ${change})`);
  if (now.fm.model !== model && withLine(now.text, "model", model)) {
    return write(file, withLine(now.text, "model", model), `~ ${file} (${change}; its text differs from the bundle and stays: --force replaces it)`);
  }
  say(`! ${file} differs from the bundle: kept (--force replaces it and keeps model: ${model})`);
}

function uninstallAgent(harness, role) {
  const file = join(agentsDir(harness), `${ROLES[role].agent}.md`);
  const now = installed(harness, role, file);
  if (!now) return;
  if (now.unedited || FORCE) remove(file, `- ${file}`);
  else say(`! ${file} was edited: kept (--force removes it)`);
}

function legacyAgents(harness) {
  for (const name of LEGACY_AGENTS) {
    const file = join(agentsDir(harness), name);
    if (!existsSync(file)) continue;
    if (FORCE || UNINSTALL) remove(file, `- ${file} (agent of an older version)`);
    else say(`! ${file} is the agent of an older version and no longer used: delete it, or run again with --force`);
  }
}

// ---------------------------------------------------------------- specialists
// An adopted copy is `loop-<role>-<name>.md` with an `adopted_from: <original's file name>` line.
// It is generated: the role's body from the bundle, a paragraph that ties the two together, the
// original's body. Front matter: the original's, with the loop's name and description.
const GLUE = {
  implementer: (name, origin) => `## Your specialty

You are the loop's \`${name}\` specialist: the plan gives you the packages that need this
expertise. The brief below is the one of the agent \`${origin}\`, which you are adopted from: it says
how you work inside a package. Where it disagrees with the rules above (the package's scope, the
commits, \`git push\`, what belongs to the user, the report and its status line), the rules above
win: a question for the user is a \`NEEDS_CONTEXT\` report.`,
  reviewer: (name, origin) => `## Your specialty

Your stage is \`${name}\` (the prompt says \`STAGE: ${name}\`), in place of the three above. It comes
after spec and quality, on the packages the plan sends to it. Judge the RANGE through this
specialty alone: what spec and quality cover is theirs. Finding ids: \`R<round>-${name}-<n>\`
(\`R2-${name}-1\`). The brief below is the one of the agent \`${origin}\`, which you are adopted from:
it says what to look for. Where it disagrees with the rules above (one file written, the findings,
the verdict file, the reply), the rules above win.`,
};

/** Front matter as entries: key, the value on its line, the lines that continue it. */
function entries(head) {
  const out = [];
  for (const line of head.split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*):[ \t]*(.*)$/.exec(line);
    if (kv) out.push({ key: kv[1], value: kv[2].trim(), lines: [line], more: [] });
    else if (out.length > 0) {
      out.at(-1).lines.push(line);
      out.at(-1).more.push(line.trim());
    }
  }
  return out;
}

function unquote(value) {
  if (/^".*"$/.test(value)) {
    try {
      return JSON.parse(value);
    } catch {
      return value.slice(1, -1);
    }
  }
  return /^'.*'$/.test(value) ? value.slice(1, -1).replaceAll("''", "'") : value;
}

/** A scalar as one line of text: plain, quoted, or a block (`>-`, `|`) folded. */
const scalar = (e) => (!e ? "" : /^[>|]/.test(e.value) ? e.more.filter(Boolean).join(" ") : [unquote(e.value), ...e.more].filter(Boolean).join(" "));

/** A list written inline (`a, b`, `[a, b]`) or as `- a` lines; null without the key. */
function list(e) {
  if (!e) return null;
  const items = e.value ? e.value.replace(/^\[|\]$/g, "").split(/,(?![^(]*\))/) : e.more.map((l) => l.replace(/^-\s*/, ""));
  return items.map((t) => unquote(t.trim())).filter(Boolean);
}

/** The user's agent `agent` (a file name without `.md`, or a `name:`): project folder first. */
function findOrigin(harness, agent) {
  const dirs = originDirs(harness).filter((d) => existsSync(d));
  // Antigravity also takes an agent as <name>/agent.md.
  const files = (dir) => [
    ...readdirSync(dir).filter((f) => f.endsWith(".md")).sort().map((f) => ({ file: join(dir, f), base: basename(f, ".md") })),
    ...(harness === "antigravity" ? readdirSync(dir).sort().filter((f) => existsSync(join(dir, f, "agent.md"))).map((f) => ({ file: join(dir, f, "agent.md"), base: f })) : []),
  ];
  for (const dir of dirs) {
    const hit = files(dir).find((f) => f.base === agent);
    if (hit) return hit;
  }
  for (const dir of dirs) {
    const hit = files(dir).find((f) => parse(read(f.file)).fm.name === agent);
    if (hit) return hit;
  }
  return null;
}

/** The adopted copy's text, or why this agent cannot take the role; `notes` say what was adapted. */
function compose(harness, role, name, origin) {
  const source = parse(read(origin.file));
  if (source.head === null) return { refusal: `${origin.file} has no front matter` };
  const fm = entries(source.head);
  const get = (key) => fm.find((e) => e.key === key);
  if (get("adopted_from") || /^loop-/.test(origin.base)) return { refusal: `${origin.base} is an agent of the loop already` };
  const called = scalar(get("name")) || origin.base;
  const notes = [];
  const lines = [];
  const drop = new Set(["name", "description", "model", "adopted_from"]);
  if (harness === "claude") {
    const tools = list(get("tools"));
    const denied = list(get("disallowedTools")) ?? [];
    const has = (tool) => (tools === null || tools.some((t) => t.replace(/\(.*$/, "") === tool)) && !denied.includes(tool);
    if (role === "implementer" && !(has("Bash") && (has("Edit") || has("Write")))) {
      return { refusal: `${called} cannot both edit files and run commands (its tools): adopt it as a reviewer` };
    }
    const need = role === "reviewer" ? ["Bash", "Write"].filter((t) => !has(t)) : [];
    if (need.length > 0) {
      if (tools !== null) {
        drop.add("tools");
        lines.push(`tools: ${[...tools, ...need.filter((t) => !tools.some((x) => x.replace(/\(.*$/, "") === t))].join(", ")}`);
      }
      if (denied.some((t) => need.includes(t))) {
        drop.add("disallowedTools");
        const left = denied.filter((t) => !need.includes(t));
        if (left.length > 0) lines.push(`disallowedTools: ${left.join(", ")}`);
      }
      notes.push(`${need.join(" and ")} added: a reviewer runs the checks and writes its verdict file`);
    }
  } else if (harness === "antigravity") {
    // Antigravity: native tool names; an agent without a list gets a small read-only set.
    const tools = list(get("tools"));
    const writes = ["write_to_file", "replace_file_content", "multi_replace_file_content"];
    if (role === "implementer" && !(tools?.includes("run_command") && tools.some((t) => writes.includes(t)))) {
      return { refusal: `${called} cannot both edit files and run commands (its tools: ${tools ? tools.join(", ") : "none listed"}): adopt it as a reviewer` };
    }
    drop.add("tools").add("subagent").add("mainAgent");
    const need = role === "reviewer" ? ["run_command", "write_to_file"].filter((t) => !tools?.includes(t)) : [];
    lines.push("subagent: true", "mainAgent: false", `tools: [${[...new Set([...(tools ?? READ_TOOLS), ...need])].join(", ")}]`);
    if (need.length > 0) notes.push(`${need.join(" and ")} added: a reviewer runs the checks and writes its verdict file`);
    if (scalar(get("model")) && !AGY_MODELS.includes(scalar(get("model")))) {
      return { refusal: `${called} has model "${scalar(get("model"))}", which Antigravity ignores the agent for (it takes ${AGY_MODELS.join(", ")})` };
    }
  } else if (/^true$/i.test(scalar(get("readonly")))) {
    if (role === "implementer") return { refusal: `${called} is read-only (readonly: true): adopt it as a reviewer` };
    drop.add("readonly");
    notes.push("readonly dropped: a reviewer writes its verdict file");
  }
  const model = scalar(get("model")) || "inherit";
  const does = role === "implementer" ? `implements the packages the plan gives to \`${name}\`` : `the \`${name}\` review stage, after spec and quality`;
  const description = `Specialist ${role} of the loop-engineering skill: ${does}. Launched by the loop's orchestrator. Adopted from \`${called}\`: ${scalar(get("description"))}`;
  const head = [
    `name: loop-${role}-${name}`,
    `description: ${JSON.stringify(description)}`,
    `adopted_from: ${origin.base}`,
    `model: ${model}`,
    ...lines,
    ...fm.filter((e) => !drop.has(e.key)).flatMap((e) => e.lines),
  ];
  const text = `---\n${head.join("\n")}\n---\n${bundled(role).body.trimEnd()}\n\n${GLUE[role](name, called)}\n\n${source.body.trim()}\n`;
  return { text, notes, model, called };
}

/** The adopted copies in a folder. */
function adoptedIn(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const f of readdirSync(dir).sort()) {
    const m = /^loop-(implementer|reviewer)-([a-z0-9][a-z0-9-]*)\.md$/.exec(f);
    const origin = m && parse(read(join(dir, f))).fm.adopted_from;
    if (origin) out.push({ role: m[1], name: m[2], agent: origin, file: join(dir, f) });
  }
  return out;
}

/** What to write in this run: the copies already here (a project also gets the user's), then --adopt. */
function adoptions(harness) {
  const wanted = new Map();
  const dirs = [...new Set([userAgentsDir(harness), agentsDir(harness)])];
  for (const dir of dirs) for (const a of adoptedIn(dir)) wanted.set(`${a.role}-${a.name}`, { role: a.role, name: a.name, agent: a.agent });
  for (const a of ADOPT) wanted.set(`${a.role}-${a.name}`, { ...a, asked: true });
  return [...wanted.values()];
}

function installAdopted(harness, { role, name, agent, asked }) {
  const file = join(agentsDir(harness), `loop-${role}-${name}.md`);
  const origin = findOrigin(harness, agent);
  if (!origin) return say(`! ${file}: its original, ${agent}, is gone: kept as it is (delete the file to drop the specialist)`);
  const made = compose(harness, role, name, origin);
  if (made.refusal) return say(`! ${file}: ${made.refusal}: kept as it is`);
  const about = [`adopted from ${made.called}`, `model: ${made.model}`, ...made.notes].join("; ");
  if (!existsSync(file)) return write(file, made.text, `+ ${file} (${about})`);
  const now = read(file);
  if (now === made.text) return say(`= ${file} (${about})`);
  const was = parse(now).fm.adopted_from;
  if (!was && !FORCE) return say(`! ${file} exists and is not an adopted copy: kept (--force replaces it)`);
  if (was && was !== origin.base && !asked) return say(`! ${file} is adopted from ${was}, not ${origin.base}: kept`);
  write(file, made.text, `~ ${file} (${about}${was && was !== origin.base ? `; was adopted from ${was}` : ""})`);
}

// --adopt names agents: a wrong one stops the run before anything is written.
for (const a of ADOPT) {
  const harness = targets[0];
  const origin = findOrigin(harness, a.agent);
  const where = originDirs(harness).join(" or ");
  const refusal = origin ? compose(harness, a.role, a.name, origin).refusal : `no agent "${a.agent}" in ${where} (a file name without .md${harness === "antigravity" ? ", a folder with an agent.md" : ""}, or a name: line)`;
  if (refusal) {
    console.error(`--adopt ${a.agent}=${a.role}: ${refusal}.`);
    process.exit(1);
  }
  a.agent = origin.base;
}

// ---------------------------------------------------------------- hooks
// An entry is ours when it runs one of our hooks from a hooks/loop-engineering folder. Hooks with
// the same file names installed elsewhere belong to someone else and stay.
const OURS = new RegExp(`[\\\\/]hooks[\\\\/]loop-engineering[\\\\/](${HOOKS.map((h) => h.replace(".", "\\.")).join("|")})`);
const isOurs = (hook) => [hook?.command, ...(hook?.args ?? [])].some((s) => typeof s === "string" && OURS.test(s));
const hooksDir = (harness) =>
  harness === "antigravity" ? join(pluginDir(project ? join(project, ".agents") : HARNESSES.antigravity.dir), "hooks") : join(HARNESSES[harness].dir, "hooks", "loop-engineering");
// Antigravity runs a plugin's hooks in the plugin's folder.
const command = (harness, file) => (harness === "antigravity" ? `node ./hooks/${file} --harness antigravity` : `node "${join(hooksDir(harness), file)}" --harness ${harness}`);

function copyHook(harness, name) {
  const file = join(hooksDir(harness), name);
  const fresh = read(join(here, "hooks", name));
  // The hooks live in their own folder: always ours to overwrite.
  if (existsSync(file) && read(file) === fresh) return say(`= ${file}`);
  write(file, fresh, `${existsSync(file) ? "~" : "+"} ${file}`);
}

/** Claude Code: settings.json, groups of hooks per event. */
function claudeHooks(settings) {
  for (const event of Object.keys(settings.hooks ?? {})) {
    if (!Array.isArray(settings.hooks[event])) continue;
    settings.hooks[event] = settings.hooks[event]
      .map((group) => (Array.isArray(group?.hooks) ? { ...group, hooks: group.hooks.filter((h) => !isOurs(h)) } : group))
      .filter((group) => !Array.isArray(group?.hooks) || group.hooks.length > 0);
    if (settings.hooks[event].length === 0) delete settings.hooks[event];
  }
  if (UNINSTALL) {
    if (settings.hooks && Object.keys(settings.hooks).length === 0) delete settings.hooks;
    return;
  }
  const entry = (file, timeout) => ({ type: "command", command: command("claude", file), timeout });
  settings.hooks ??= {};
  (settings.hooks.PreToolUse ??= []).push({ matcher: "Agent", hooks: [entry("agent-guard.mjs", 10)] });
  (settings.hooks.SubagentStop ??= []).push({ hooks: [entry("subagent-audit.mjs", 10)] });
  settings.hooks.SubagentStop.push({ matcher: ANY_IMPLEMENTER, hooks: [entry("subagent-verify.mjs", 900)] });
  if (PERMISSIONS) {
    settings.permissions ??= {};
    settings.permissions.ask = [...new Set([...(settings.permissions.ask ?? []), ...ASK])];
  }
}

/** Cursor: hooks.json, a flat list of entries per event. */
function cursorHooks(config) {
  for (const event of Object.keys(config.hooks ?? {})) {
    if (!Array.isArray(config.hooks[event])) continue;
    config.hooks[event] = config.hooks[event].filter((entry) => !isOurs(entry));
    if (config.hooks[event].length === 0) delete config.hooks[event];
  }
  if (UNINSTALL) return;
  config.version ??= 1;
  config.hooks ??= {};
  (config.hooks.subagentStart ??= []).push({ command: command("cursor", "agent-guard.mjs"), timeout: 10, matcher: ANY_ROLE });
  (config.hooks.subagentStop ??= []).push({ command: command("cursor", "subagent-audit.mjs"), timeout: 10 });
  config.hooks.subagentStop.push({ command: command("cursor", "subagent-verify.mjs"), timeout: 900, matcher: ANY_IMPLEMENTER });
}

/** Antigravity: the plugin's own hooks.json, all of it ours. */
function antigravityHooks() {
  const entry = (file, timeout) => ({ type: "command", command: command("antigravity", file), timeout });
  return {
    [PLUGIN]: {
      PreToolUse: [
        { matcher: "invoke_subagent", hooks: [entry("agent-guard.mjs", 10)] },
        { matcher: "send_message", hooks: [entry("subagent-verify.mjs", 900)] },
      ],
      Stop: [entry("subagent-audit.mjs", 10)],
    },
  };
}

const MANIFEST = {
  name: PLUGIN,
  description: "The subagents and hooks of the loop-engineering skill: planner, implementers and reviewer, a guard on their launch, a check after each implementer and an audit log.",
  version: "1.0.0",
};
const json = (data) => JSON.stringify(data, null, 2) + "\n";

/** Antigravity: plugin.json and hooks.json in the plugin folder, or their removal. */
function antigravityPlugin() {
  const dir = dirname(hooksDir("antigravity"));
  for (const [name, data] of [["plugin.json", MANIFEST], ["hooks.json", antigravityHooks()]]) {
    const file = join(dir, name);
    if (UNINSTALL) {
      if (existsSync(file)) remove(file, `- ${file}`);
    } else if (existsSync(file) && read(file) === json(data)) say(`= ${file}`);
    else write(file, json(data), `${existsSync(file) ? "~" : "+"} ${file}`);
  }
  if (UNINSTALL && existsSync(dir) && (DRY || readdirSync(dir).filter((f) => f !== "agents" || readdirSync(join(dir, f)).length > 0).length === 0)) {
    if (DRY) say(`- ${dir} (when nothing else is left in it)`);
    else rmSync(dir, { recursive: true });
  }
}

/** Our entries in a hook file's data, in a comparable form. */
function ourEntries(harness, data) {
  const out = [];
  for (const [event, list] of Object.entries(data?.hooks ?? {})) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (harness === "cursor") {
        if (isOurs(item)) out.push(JSON.stringify({ event, ...item }));
      } else {
        for (const hook of Array.isArray(item?.hooks) ? item.hooks : []) {
          if (isOurs(hook)) out.push(JSON.stringify({ event, matcher: item.matcher ?? null, ...hook }));
        }
      }
    }
  }
  return out.sort();
}

function readJson(file) {
  if (!existsSync(file)) return { text: "", data: {} };
  const text = read(file);
  try {
    return { text, data: JSON.parse(text) };
  } catch (e) {
    console.error(`Cannot parse ${file}: ${e.message}. Fix it and run again.`);
    process.exit(1);
  }
}

function registerHooks(harness) {
  if (harness === "antigravity") return antigravityPlugin();
  const file = join(HARNESSES[harness].dir, HARNESSES[harness].hookFile);
  const { text, data } = readJson(file);
  (harness === "claude" ? claudeHooks : cursorHooks)(data);
  const same = text !== "" && JSON.stringify(JSON.parse(text)) === JSON.stringify(data);
  if (same || (text === "" && UNINSTALL)) return say(`= ${file}`);
  const what = UNINSTALL ? "hook entries removed" : `hooks: agent-guard, subagent-audit, subagent-verify${PERMISSIONS && harness === "claude" ? "; permissions.ask" : ""}`;
  say(`~ ${file} (${what})`);
  if (DRY) return;
  if (text !== "") writeFileSync(`${file}.bak-loop-engineering`, text);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
}

// ---------------------------------------------------------------- --check
/** Antigravity: the plugin's files, whether it is on, and whether the skill is in reach. */
function checkPlugin(ok, bad, warn) {
  const dir = dirname(hooksDir("antigravity"));
  const stale = HOOK_FILES.filter((f) => !existsSync(join(hooksDir("antigravity"), f)) || read(join(hooksDir("antigravity"), f)) !== read(join(here, "hooks", f)));
  if (stale.length === 0) ok(`hooks: ${HOOK_FILES.length} files in ${hooksDir("antigravity")}`);
  else bad(`hooks: ${stale.join(", ")} missing or out of date in ${hooksDir("antigravity")}`);
  for (const [name, data] of [["plugin.json", MANIFEST], ["hooks.json", antigravityHooks()]]) {
    const file = join(dir, name);
    if (!existsSync(file)) bad(`${name}: missing (${file})`);
    else if (read(file) !== json(data)) bad(`${name}: out of date (${file})`);
    else ok(`${name}${name === "hooks.json" ? ": agent-guard, subagent-verify, subagent-audit registered" : ""}`);
  }
  // The plugin can be switched off in the config's config.json (agy plugin disable).
  const settings = join(HARNESSES.antigravity.dir, "config.json");
  let enabled = true;
  try {
    enabled = JSON.parse(read(settings)).plugins?.[PLUGIN]?.enabled !== false;
  } catch {
    // no config.json: the plugin is on
  }
  if (enabled) ok("plugin enabled");
  else bad(`the plugin is disabled in ${settings}: agy plugin enable ${PLUGIN}`);
  const skill = [project && join(project, ".agents", "skills"), join(HARNESSES.antigravity.dir, "skills")].filter(Boolean).map((d) => join(d, "loop-engineering", "SKILL.md"));
  const found = skill.find((f) => existsSync(f));
  if (found) ok(`skill: ${dirname(found)}`);
  else warn(`the skill is not where Antigravity looks (${skill.map(dirname).join(" or ")}): npx skills add davidefornelli/agent-skills --skill loop-engineering -a antigravity -g, or a link to this folder`);
}

function check() {
  let problems = 0;
  const ok = (m) => console.log(`  ok    ${m}`);
  const warn = (m) => console.log(`  warn  ${m}`);
  const bad = (m) => {
    problems++;
    console.log(`  FAIL  ${m}`);
  };
  const again = (harness) => `node ${join(here, "install.mjs")} --target ${harness}${project ? ` --project ${project}` : ""}`;
  const agy = (harness) => harness === "antigravity";

  let found = 0;
  for (const harness of targets) {
    const { label, dir, hookFile } = HARNESSES[harness];
    const agents = Object.keys(ROLES).map((role) => ({ role, file: join(agentsDir(harness), `${ROLES[role].agent}.md`) }));
    const any = agents.some((a) => existsSync(a.file)) || ((!project || agy(harness)) && existsSync(hooksDir(harness)));
    console.log(`${label} (${agy(harness) ? dirname(agentsDir(harness)) : project ? agentsDir(harness) : dir})`);
    // Without --target, a harness that merely exists on the machine is not required.
    if (!any && target === null) {
      warn(`not installed. To install: ${again(harness)}`);
      continue;
    }
    found++;
    for (const { role, file } of agents) {
      const now = installed(harness, role, file);
      const name = ROLES[role].agent;
      if (!now) bad(`${name}: missing (${file})`);
      else if (now.fm.name !== name) bad(`${name}: ${file} declares name "${now.fm.name}"`);
      else {
        const model = now.fm.model ?? "none (follows the launching conversation)";
        if (agy(harness) && now.fm.model && !AGY_MODELS.includes(now.fm.model)) bad(`${name}: model "${now.fm.model}": Antigravity ignores an agent whose model is not ${AGY_MODELS.join(", ")} (${file})`);
        else ok(`${name}  model: ${model}${now.unedited ? "" : "  (text differs from the bundle: edited, or from another version)"}`);
      }
    }
    for (const name of LEGACY_AGENTS) {
      const file = join(agentsDir(harness), name);
      if (existsSync(file)) warn(`${file}: agent of an older version, no longer used. Delete it.`);
    }
    const copies = adoptedIn(agentsDir(harness));
    for (const { role, name, agent, file } of copies) {
      const type = `loop-${role}-${name}`;
      const origin = findOrigin(harness, agent);
      const made = origin && compose(harness, role, name, origin);
      if (!origin) warn(`${type}: its original, ${agent}, is gone. The copy still works; delete ${file} to drop the specialist.`);
      else if (made.refusal) warn(`${type}: ${made.refusal}. Delete ${file}, or change the original.`);
      else if (read(file) !== made.text) warn(`${type}: out of date with ${agent} or with the skill. To update: ${again(harness)}`);
      else ok(`${type}  model: ${made.model}  (adopted from ${made.called})`);
    }
    const taken = new Set(copies.map((c) => c.agent));
    const own = agy(harness) ? originDirs(harness) : [agentsDir(harness)];
    const free = own
      .filter((d) => existsSync(d))
      .flatMap((d) => readdirSync(d).filter((f) => (f.endsWith(".md") || (agy(harness) && existsSync(join(d, f, "agent.md")))) && !f.startsWith("loop-")))
      .map((f) => basename(f, ".md"))
      .filter((f) => !taken.has(f))
      .sort();
    if (free.length > 0) console.log(`  note  your other agents here: ${free.join(", ")}. One can join the loop as a specialist: --adopt <agent>=<implementer|reviewer>[:<name>]`);
    if (agy(harness)) {
      checkPlugin(ok, bad, warn);
      if (problems > 0) console.log(`  To repair: ${again(harness)}`);
      continue;
    }
    if (project) continue;

    const stale = HOOK_FILES.filter((f) => !existsSync(join(hooksDir(harness), f)) || read(join(hooksDir(harness), f)) !== read(join(here, "hooks", f)));
    if (stale.length === 0) ok(`hooks: ${HOOK_FILES.length} files in ${hooksDir(harness)}`);
    else bad(`hooks: ${stale.join(", ")} missing or out of date in ${hooksDir(harness)}`);

    const file = join(dir, hookFile);
    const text = existsSync(file) ? read(file) : "";
    const missing = HOOKS.filter((h) => !text.includes(JSON.stringify(command(harness, h)).slice(1, -1)));
    const wanted = {};
    (harness === "claude" ? claudeHooks : cursorHooks)(wanted);
    if (missing.length > 0) bad(`${hookFile}: ${missing.map((h) => h.replace(".mjs", "")).join(", ")} not registered (${file})`);
    else if (ourEntries(harness, readJson(file).data).join("\n") !== ourEntries(harness, wanted).join("\n")) bad(`${hookFile}: the hook entries are out of date (${file})`);
    else ok(`${hookFile}: ${HOOKS.map((h) => h.replace(".mjs", "")).join(", ")} registered`);
    if (problems > 0) console.log(`  To repair: ${again(harness)}`);
  }
  console.log("Machine");
  if (found === 0 && target === null) bad("the agents and hooks are installed for no harness");
  const git = spawnSync("git", ["--version"], { encoding: "utf8" });
  if (git.status === 0) ok(git.stdout.trim());
  else bad("git: not found (the loop works in git worktrees)");
  // Cursor loads skills from all three folders: two different copies under one name collide.
  if (targets.includes("cursor")) {
    const copies = [".cursor", ".claude", ".agents"].map((d) => join(homedir(), d, "skills", "loop-engineering", "SKILL.md")).filter((f) => existsSync(f));
    const distinct = new Set(copies.map((f) => realpathSync(f)));
    const texts = new Set([...distinct].map((f) => read(f)));
    if (texts.size > 1) warn(`Cursor loads ${texts.size} different loop-engineering skills (${[...distinct].map((f) => dirname(f)).join(", ")}): keep one.`);
  }

  console.log(problems === 0 ? "Ready." : `Not ready: ${problems} problem${problems === 1 ? "" : "s"}.`);
  process.exit(problems === 0 ? 0 : 1);
}

// ---------------------------------------------------------------- run
if (CHECK) check();

for (const harness of targets) {
  const { label } = HARNESSES[harness];
  say(`${label}${project ? ` (project ${project})` : ""}:`);
  for (const role of Object.keys(ROLES)) (UNINSTALL ? uninstallAgent : installAgent)(harness, role);
  legacyAgents(harness);
  if (UNINSTALL) for (const copy of adoptedIn(agentsDir(harness))) remove(copy.file, `- ${copy.file} (adopted from ${copy.agent})`);
  else for (const adoption of adoptions(harness)) installAdopted(harness, adoption);
  if (project && harness !== "antigravity") continue;
  if (UNINSTALL) {
    if (existsSync(hooksDir(harness))) remove(hooksDir(harness), `- ${hooksDir(harness)}`);
  } else {
    for (const name of HOOK_FILES) copyHook(harness, name);
  }
  registerHooks(harness);
  if (PERMISSIONS && harness !== "claude") say("! --with-permissions applies to Claude Code only");
}

const names = targets.map((h) => HARNESSES[h].label).join(" and ");
say(UNINSTALL ? `Done. Restart ${names}.` : `Done. Restart ${names} to load the new agents and hooks.`);
