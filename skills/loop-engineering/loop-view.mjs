#!/usr/bin/env node
// Shows how far a loop is, in the browser. No dependencies. Read-only: it never writes to the
// plan, the state or the repository.
//
// What it reads:
// - the plan: its `json packages` block (titles, dependencies, implementers, fixes);
// - the state, `<plan>.loop/state.md`: the lock line, the round counter and the package tables
//   (one row per package, the Status cell starting with todo, running, merged, passed or failed);
// - the verdicts, `<plan>.loop/verdict-*.md`: result, packages and findings of each review;
// - the wave calculator (plan-waves.mjs), for the waves that have not run yet;
// - the hooks' audit log, for the agents the orchestrator's sessions launched.
//
// Usage: node loop-view.mjs [path] [--port 4747] [--open] [--json]
//   path    a plan file, its `.loop` folder, or a folder to search for loops (default: the
//           repository of the current folder)
//   --port  the first port to try (default 4747; the next free one is taken)
//   --open  open the page in the browser
//   --json  print the loops once, as JSON, and exit (no server)
// Exit code: 0, or 2 on wrong usage.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const USAGE = "Usage: node loop-view.mjs [plan | folder] [--port 4747] [--open] [--json]";
const STATUSES = ["passed", "merged", "running", "failed", "todo"];
const STAGE_ORDER = ["spec", "quality"]; // then the extra stages, then final
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "target", "vendor", "coverage"]);

function usage(message) {
  if (message) console.error(message);
  console.error(USAGE);
  process.exit(2);
}

// ---------------------------------------------------------------- arguments
const argv = process.argv.slice(2);
let target;
let port = 4747;
let open = false;
let asJson = false;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--json") asJson = true;
  else if (a === "--open") open = true;
  else if (a === "--port" || a.startsWith("--port=")) {
    const value = a === "--port" ? argv[++i] : a.slice(7);
    port = Number(value);
    if (!Number.isInteger(port) || port < 1 || port > 65535) usage("--port needs a port number, e.g. --port 4747");
  } else if (a === "-h" || a === "--help") usage();
  else if (a.startsWith("-")) usage(`Unknown option ${a}`);
  else if (target === undefined) target = a;
  else usage(`Unexpected argument ${a}`);
}

// ---------------------------------------------------------------- files
const read = (file) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
};
const stat = (file) => {
  try {
    return statSync(file);
  } catch {
    return null;
  }
};
/** Changes when the file does: the key of the caches below. */
const stamp = (file) => {
  const s = stat(file);
  return s ? `${s.size}:${s.mtimeMs}` : "-";
};

// ---------------------------------------------------------------- where the loops are
/** The main worktree of the repository `dir` is in, else `dir`. */
function repositoryOf(dir) {
  const git = spawnSync("git", ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" });
  const common = git.status === 0 ? git.stdout.trim() : "";
  return common !== "" && basename(common) === ".git" ? dirname(common) : dir;
}

/** The `*.loop` folders under `root` that hold a state file. */
function search(root) {
  const found = [];
  let visited = 0;
  const walk = (dir, depth) => {
    if (depth > 6 || visited > 20000) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      visited++;
      const path = join(dir, e.name);
      if (e.name.endsWith(".loop")) {
        if (existsSync(join(path, "state.md"))) found.push(path);
      } else if (!e.name.startsWith(".") && !SKIP_DIRS.has(e.name)) walk(path, depth + 1);
    }
  };
  walk(root, 0);
  return found;
}

// One loop given by name, or a folder searched again while the server runs (new loops show up).
let fixed = null;
let root = null;
{
  const path = resolve(target ?? ".");
  const s = stat(path);
  if (target !== undefined && !s && !path.endsWith(".loop")) usage(`Cannot read ${path}`);
  if (path.endsWith(".loop")) fixed = path;
  else if (s?.isFile()) fixed = basename(path) === "state.md" && dirname(path).endsWith(".loop") ? dirname(path) : `${path}.loop`;
  else root = target === undefined ? repositoryOf(path) : path;
}

let lastSearch = { at: 0, dirs: [] };
function loopDirs() {
  if (fixed) return [fixed];
  if (Date.now() - lastSearch.at > 15000) lastSearch = { at: Date.now(), dirs: search(root) };
  return lastSearch.dirs;
}

// ---------------------------------------------------------------- the plan
/** The packages of the plan's `json packages` block, as written. */
function planPackages(text) {
  const blocks = [...text.matchAll(/^[ \t]*(`{3,}|~{3,})[ \t]*json[ \t]+packages[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*\1[ \t]*$/gm)];
  if (blocks.length !== 1) return [];
  try {
    const list = JSON.parse(blocks[0][2]);
    return Array.isArray(list) ? list.filter((p) => p && typeof p === "object" && typeof p.id === "string") : [];
  } catch {
    return [];
  }
}

/** The waves still to run, from the calculator. */
function plannedWaves(planPath, done) {
  const args = [join(HERE, "plan-waves.mjs"), planPath, "--json"];
  if (done.length > 0) args.push("--done", done.join(","));
  const run = spawnSync(process.execPath, args, { encoding: "utf8" });
  try {
    const out = JSON.parse(run.stdout);
    return { waves: out.waves ?? [], errors: out.errors ?? [], warnings: out.warnings ?? [], deferred: out.deferred ?? [] };
  } catch {
    return { waves: [], errors: [`The wave calculator did not answer: ${(run.stderr || run.error?.message || "").trim().slice(0, 300)}`], warnings: [], deferred: [] };
  }
}

// ---------------------------------------------------------------- the state
/** todo, running, merged, passed or failed, from the first word of a Status cell. */
function statusOf(cell) {
  const s = cell.toLowerCase().trim();
  if (s === "") return "todo";
  // "passed spec": one review stage is through, the package is not passed yet.
  if (/^passed\s+(spec|quality)\b/.test(s)) return "merged";
  const word = /^[a-z_]+/.exec(s)?.[0] ?? "";
  if (STATUSES.includes(word)) return word;
  if (word === "done") return "passed"; // states written before the five statuses
  if (word === "blocked") return "failed";
  if (["waiting", "pending", "queued", "deferred", "next"].includes(word)) return "todo";
  return "unknown";
}

const cells = (line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
const ID = /^[A-Za-z0-9][\w.-]*$/;

function parseState(text) {
  const state = { lock: null, step: null, round: null, roundLimit: null, sessions: [], waves: [], packages: new Map() };
  const waveOf = new Map(); // label → wave
  let heading = "Packages";
  let columns = null;
  const lines = text.split(/\r?\n/);

  const wave = (label) => {
    if (!waveOf.has(label)) {
      const cut = label.indexOf(" (");
      const title = cut === -1 ? label : label.slice(0, cut);
      const note = cut === -1 ? "" : label.slice(cut + 1);
      const used = /rounds used\s*(\d+)\s*\/\s*(\d+)/i.exec(note);
      const w = { title, note, roundsUsed: used ? Number(used[1]) : null, roundsLimit: used ? Number(used[2]) : null, notes: [], ids: [] };
      waveOf.set(label, w);
      state.waves.push(w);
    }
    return waveOf.get(label);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const h = /^#{2,6}\s+(.*?)\s*#*$/.exec(line);
    if (h) {
      heading = h[1];
      columns = null;
      continue;
    }
    if (!line.trim().startsWith("|")) {
      columns = null;
      // What the orchestrator says about the wave under its table: where its reviews stand.
      if (/^(Review judged up to|Round \d+):/i.test(line.trim()) && waveOf.has(heading)) waveOf.get(heading).notes.push(line.trim().slice(0, 400));
      continue;
    }
    if (columns === null) {
      // A table starts: a header row, then the row of dashes.
      if (!/^\s*\|[\s:|-]+\|?\s*$/.test(lines[i + 1] ?? "")) continue;
      const names = cells(line).map((c) => c.toLowerCase());
      const found = { id: names.findIndex((n) => /^(package|pkg|packages|id)$/.test(n)), status: names.indexOf("status") };
      columns = found.id === -1 || found.status === -1 ? false : { ...found, names };
      i++;
      continue;
    }
    if (columns === false) continue;
    const row = cells(line);
    const ids = (row[columns.id] ?? "").split(/[\s,]+/).filter((id) => ID.test(id));
    if (ids.length === 0) continue;
    const at = (name) => {
      const index = columns.names.indexOf(name);
      return index === -1 ? "" : (row[index] ?? "");
    };
    const label = at("wave") !== "" ? `Wave ${at("wave")}` : heading;
    const raw = row[columns.status] ?? "";
    for (const id of ids) {
      const old = state.packages.get(id);
      if (old) old.wave.ids = old.wave.ids.filter((x) => x !== id);
      const w = wave(label);
      w.ids.push(id);
      state.packages.set(id, {
        wave: w,
        status: statusOf(raw),
        raw,
        branch: at("branch"),
        worktree: at("worktree"),
        base: at("base"),
        agent: at("agent"),
        commit: at("last commit") || at("commit"),
      });
    }
  }
  state.waves = state.waves.filter((w) => w.ids.length > 0);

  // The lock: the last line that sets it.
  const locks = lines.filter((l) => /^\s*(?:[-*]\s*)?(Orchestrator|Lock)\s*:/i.test(l));
  if (locks.length > 0) {
    const raw = locks.at(-1).replace(/^\s*(?:[-*]\s*)?(Orchestrator|Lock)\s*:\s*/i, "").trim();
    state.lock = {
      raw: raw.slice(0, 300),
      released: /\breleased\b/i.test(raw),
      harness: /^(claude-code|cursor|antigravity)\b/i.exec(raw)?.[1]?.toLowerCase() ?? null,
      session: /session\s+([\w-]{6,})/i.exec(raw)?.[1] ?? null,
      since: /since\s+([^,]+)/i.exec(raw)?.[1]?.trim() ?? null,
      updated: /updated\s+([^,]+)/i.exec(raw)?.[1]?.trim() ?? null,
    };
  }
  // The step the orchestrator wrote before starting it: `Step: review spec, Wave 2, round 3, …`.
  const steps = lines.filter((l) => /^\s*(?:[-*]\s*)?Step\s*:/i.test(l));
  if (steps.length > 0) {
    const raw = steps.at(-1).replace(/^\s*(?:[-*]\s*)?Step\s*:\s*/i, "").trim();
    const [head, ...rest] = raw.split(",");
    const [name, stage] = head.trim().toLowerCase().split(/\s+/);
    state.step = { name, stage: stage ?? null, text: rest.join(",").trim().slice(0, 400), waiting: /waiting for the user/i.test(raw) };
  }
  state.sessions = [...new Set([...text.matchAll(/session\s+([0-9A-Za-z][\w-]{7,})/g)].map((m) => m[1]))];
  const round = /Round(?: counter)?\s*:\s*(\d+)/i.exec(text);
  if (round) state.round = Number(round[1]);
  const limit = /Round limit\s*:\s*(\d+)/i.exec(text) ?? /Round\s*:\s*\d+\s*\/\s*limit\s*(\d+)/i.exec(text);
  if (limit) state.roundLimit = Number(limit[1]);
  return state;
}

// ---------------------------------------------------------------- the verdicts
/**
 * The packages a verdict line names: "P22 + P44", "P26 (with P32)", "P35/P38 (watchdog)".
 * `known` is the loop's package ids; without any, whatever looks like a list of ids.
 */
function idsIn(text, known) {
  if (known.size > 0) return [...new Set((text.match(/[A-Za-z0-9][\w.-]*/g) ?? []).map((t) => t.replace(/[.-]+$/, "")).filter((t) => known.has(t)))];
  return text.split(/\s*[+,/&]\s*|\s+and\s+/).map((s) => s.trim()).filter((s) => ID.test(s));
}

function parseVerdict(file, text, known) {
  const name = /^verdict-(\d+)[^-]*-(.+)\.md$/.exec(basename(file)) ?? /^verdict-(\d+)(.*)\.md$/.exec(basename(file));
  const head = /^#\s*Verdict\s*:\s*([\w-]+)\s*,\s*round\s*(\d+)(.*)$/im.exec(text);
  const result = /^#\s*Verdict\b.*\b(PASS|FAIL)\s*$/im.exec(text)?.[1] ?? null;
  const verdict = {
    file: basename(file),
    stage: (head?.[1] ?? name?.[2] ?? "review").toLowerCase(),
    round: Number(head?.[2] ?? name?.[1] ?? 0),
    result,
    packages: [],
    findings: [],
    previous: [],
  };
  let section = "";
  for (const line of text.split(/\r?\n/)) {
    const h2 = /^##\s+(.*)$/.exec(line);
    if (h2) {
      section = h2[1].toLowerCase();
      continue;
    }
    const finding = /^###\s+(\S+)\s*·\s*(.*?)\s*·\s*(blocker|major|minor)\s*(?:·\s*(.*))?$/i.exec(line);
    if (finding) {
      verdict.findings.push({ id: finding[1], packages: idsIn(finding[2], known), severity: finding[3].toLowerCase(), cause: (finding[4] ?? "").trim() });
      continue;
    }
    if (section.startsWith("packages")) {
      const m = /^\s*[-*]\s*(.+?)\s*:\s*(PASS|FAIL)\b(.*)$/.exec(line);
      if (m) verdict.packages.push({ ids: idsIn(m[1], known), result: m[2], findings: [...m[3].matchAll(/R\d+[\w-]*/g)].map((x) => x[0]) });
    } else if (section.startsWith("previous")) {
      const m = /^\s*[-*]\s*(\S+?)\s*:\s*(NOT ADDRESSED|ADDRESSED)\b/.exec(line);
      if (m) verdict.previous.push({ id: m[1], addressed: m[2] === "ADDRESSED" });
    }
  }
  return verdict;
}

// The final review, also when it is split between reviewers: final, final-security, final-readiness.
const isFinal = (stage) => stage === "final" || stage.startsWith("final-");
const stageRank = (stage) => (isFinal(stage) ? 99 : STAGE_ORDER.includes(stage) ? STAGE_ORDER.indexOf(stage) : 50);

function readVerdicts(dir, known) {
  let names = [];
  try {
    names = readdirSync(dir).filter((f) => /^verdict-.*\.md$/.test(f));
  } catch {
    // no loop folder yet
  }
  return names
    .map((f) => parseVerdict(join(dir, f), read(join(dir, f)) ?? "", known))
    .sort((a, b) => a.round - b.round || stageRank(a.stage) - stageRank(b.stage) || a.file.localeCompare(b.file));
}

// ---------------------------------------------------------------- the agents
// The hooks' audit log: one line per launch (agent-guard) and per finished subagent
// (subagent-audit). Kept per file while it does not change.
// Claude Code's, Cursor's and Antigravity's (ANTIGRAVITY_CLI_CONFIG_DIR as the installer honours it).
const AUDIT_LOGS = [
  join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "hooks", "logs", "subagents.jsonl"),
  join(process.env.CURSOR_CONFIG_DIR ?? join(homedir(), ".cursor"), "hooks", "logs", "subagents.jsonl"),
  join(process.env.ANTIGRAVITY_CLI_CONFIG_DIR ?? join(homedir(), ".gemini", "config"), "hooks", "logs", "subagents.jsonl"),
];
const logCache = new Map();
function auditLog(file) {
  const key = stamp(file);
  const hit = logCache.get(file);
  if (hit?.key === key) return hit.entries;
  const entries = [];
  for (const line of (read(file) ?? "").split(/\r?\n/)) {
    if (!line.includes('"loop-')) continue;
    try {
      const e = JSON.parse(line);
      if ((e.event === "stop" || e.event === "guard") && typeof e.type === "string") entries.push(e);
    } catch {
      // a half-written line
    }
  }
  logCache.set(file, { key, entries });
  return entries;
}

function activity(sessions) {
  if (sessions.length === 0) return [];
  const mine = new Set(sessions);
  const out = [];
  for (const file of AUDIT_LOGS) {
    for (const e of auditLog(file)) {
      if (!mine.has(e.session)) continue;
      if (e.event === "guard") out.push({ at: e.at, kind: e.decision === "deny" ? "refused" : "launched", type: e.type });
      else out.push({ at: e.at, kind: "finished", type: e.type, seconds: e.seconds, tool_calls: e.tool_calls, model: e.model, summary: e.summary });
    }
  }
  return out.sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

// ---------------------------------------------------------------- one loop
const STEP_NAMES = {
  plan: "Planning", implement: "Implementing", merge: "Merging and verifying", spec: "Spec review", quality: "Quality review",
  decide: "Deciding", final: "Final review", done: "Finished",
};
// The names the orchestrator writes in the state's Step line, and the box of the flow each lights.
const WRITTEN_STEPS = {
  plan: "plan", contract: "plan", implement: "implement", merge: "merge", verify: "merge", review: "review",
  decide: "decide", revise: "decide", final: "final", cleanup: "done", done: "done",
};
const WRITTEN_WORDS = {
  plan: "The planner is writing the plan.",
  contract: "The plan is ready: the orchestrator waits for the user's ok.",
  implement: "Implementers are working in their worktrees.",
  merge: "The orchestrator is merging the wave's branches.",
  verify: "The orchestrator is running the full verification on the merged wave.",
  review: "A reviewer is judging the merged work.",
  decide: "The orchestrator is reading the verdicts and deciding what runs next.",
  revise: "A review failed: the planner is revising the plan and writing the fix packages.",
  final: "The reviewer is judging the whole change, start to end.",
  cleanup: "Everything passed: the orchestrator is removing worktrees and branches.",
  done: "The loop is finished. The integration branch waits for the user.",
};
const isImplementer = (type) => /^loop-implementer(-|$)/.test(type);
const isReviewer = (type) => /^loop-reviewer(-|$)/.test(type);
const isPlanner = (type) => type === "loop-planner";

/**
 * Where the loop is in its own flow: plan, then per wave implement, merge, spec review, quality
 * review and decide, then the final review. Read from what is running: the packages the state
 * marks `running` and the agents the audit log saw launched and not finished; without any, from
 * the last agent that finished, then from the packages' statuses.
 * `events` are the loop's agents, the last first.
 */
function nowOf(loop, events) {
  const c = loop.counts;
  const last = (kind, test) => events.find((e) => e.kind === kind && test(e.type));
  const running = (test) => String(last("launched", test)?.at ?? "") > String(last("finished", test)?.at ?? "");
  const verdict = (stage) => loop.verdicts.findLast((v) => v.stage === stage && v.round === loop.round);
  const open = (w) => !w.planned && w.packages.some((p) => p.status !== "passed");
  // The wave at work: the one with a running or failed package, else the last one not through.
  const wave =
    loop.waves.find((w) => !w.planned && w.packages.some((p) => p.status === "running" || p.status === "failed")) ??
    loop.waves.filter(open).at(-1) ??
    loop.waves.find((w) => w.planned) ??
    null;
  const ids = (...statuses) => (wave?.packages ?? []).filter((p) => statuses.includes(p.status)).map((p) => p.id);

  let step;
  let detail = "";
  let agent = null; // the event the step was read from
  let packages = [];
  if (!loop.started) {
    step = "plan";
    detail = c.total > 0 ? "The plan is written. The loop has not started: it waits for the user's ok." : "No plan yet.";
  } else if (loop.finished) {
    step = "done";
    detail = "Every package is merged and the final review passed. Merging the integration branch and releasing are the user's.";
  } else if (c.total === 0) {
    step = "plan";
    detail = "The state file has no package table the viewer can read.";
  } else if (c.passed === c.total) {
    step = "final";
    agent = last("launched", isReviewer) ?? null;
    detail = "Every package passed. What is left: the final review and the clean-up.";
  } else if (c.running > 0 || running(isImplementer)) {
    step = "implement";
    agent = last("launched", isImplementer) ?? null;
    packages = ids("running");
    if (packages.length === 0) packages = ids("todo", "failed");
    detail = `Implementers are working on ${packages.length === 1 ? "package" : "packages"} ${packages.join(", ") || "of this wave"}.`;
  } else if (running(isReviewer)) {
    agent = last("launched", isReviewer);
    const extra = /^loop-reviewer-(.+)$/.exec(agent.type)?.[1];
    step = extra ? "quality" : verdict("spec")?.result === "PASS" ? (verdict("quality")?.result === "PASS" ? "final" : "quality") : "spec";
    packages = step === "final" ? [] : ids("merged", "failed");
    detail = extra
      ? `The specialist reviewer "${extra}" is judging the merged work.`
      : step === "final"
        ? "The reviewer is judging the whole change, start to end."
        : step === "spec"
          ? "The reviewer is checking the merged wave against the plan."
          : "The reviewer is checking the quality of the merged wave.";
  } else if (running(isPlanner)) {
    agent = last("launched", isPlanner);
    step = loop.verdicts.length > 0 ? "decide" : "plan";
    detail = step === "plan" ? "The planner is writing the plan." : "A review failed: the planner is revising the plan and writing the fix packages.";
  } else {
    // No agent at work: the orchestrator is between two launches.
    agent = events.find((e) => e.kind === "finished") ?? null;
    if (agent && isImplementer(agent.type)) {
      step = "merge";
      packages = ids("merged", "running", "todo", "failed");
      detail = "The implementers are done: the orchestrator merges their branches and runs the full verification.";
    } else if (agent && isReviewer(agent.type)) {
      step = "decide";
      packages = ids("merged", "failed");
      const v = loop.verdicts.at(-1);
      detail = `The last verdict is in${v ? ` (${v.stage}, round ${v.round}: ${v.result})` : ""}: the orchestrator decides what runs next.`;
    } else if (agent && isPlanner(agent.type)) {
      step = "implement";
      packages = ids("todo", "failed");
      detail = `The plan is revised: the orchestrator is about to launch ${packages.join(", ") || "the next wave"}.`;
    } else if (c.failed > 0) {
      step = "decide";
      packages = ids("failed");
      detail = "A package failed: the orchestrator decides what runs next.";
    } else if (c.merged > 0) {
      step = "spec";
      packages = ids("merged");
      detail = "The wave is merged and waits for its reviews.";
    } else {
      step = "implement";
      packages = ids("todo");
      detail = "The next wave is about to start.";
    }
  }
  // What the orchestrator wrote wins over what the agents' log suggests.
  let source = loop.started ? "deduced from the agents' log and the packages' statuses: the state has no Step line" : "";
  let waiting = false;
  const written = loop.step;
  const box = written && (WRITTEN_STEPS[written.name] ?? null);
  if (box && !(loop.finished && box !== "done")) {
    step = box === "review" ? (written.stage === "spec" ? "spec" : written.stage === "final" ? "final" : "quality") : box;
    const named = idsIn(written.text, new Set(loop.waves.flatMap((w) => w.packages).map((p) => p.id)));
    packages = named.length > 0 ? named : step === "implement" ? (ids("running").length > 0 ? ids("running") : ids("todo", "failed")) : ["merge", "spec", "quality", "decide"].includes(step) ? ids("merged", "failed") : [];
    detail = [WRITTEN_WORDS[written.name] ?? "", written.name === "review" && written.stage ? `Stage: ${written.stage}.` : "", written.text].filter(Boolean).join(" ");
    waiting = written.waiting;
    source = "from the Step line of the state file";
    // The agent shown next to it: the last one that moved, whatever its role.
    agent = events[0] ?? null;
  }
  if (step === "done") {
    packages = [];
    source = "";
  }
  const stopped = loop.started && loop.lock?.released === true && step !== "done";
  if (stopped) detail = `Stopped: the orchestrator released the lock. Where it stopped: ${detail}`;
  return {
    step,
    label: STEP_NAMES[step] + (stopped ? " (stopped)" : ""),
    detail,
    stopped,
    waiting,
    source,
    wave: wave && step !== "done" ? loop.waves.indexOf(wave) : null,
    packages,
    agent: agent ? { type: agent.type, kind: agent.kind, at: agent.at } : null,
    // The last time anything moved: an agent launched or finished, or the state was written.
    last_sign: [events[0]?.at, loop.state_written].filter(Boolean).sort().at(-1) ?? null,
  };
}

function buildLoop(dir) {
  const planPath = dir.replace(/\.loop$/, "");
  const statePath = join(dir, "state.md");
  const planText = read(planPath);
  const stateText = read(statePath);
  const state = parseState(stateText ?? "");
  const inPlan = planText === null ? [] : planPackages(planText);
  const verdicts = readVerdicts(dir, new Set([...inPlan.map((p) => p.id.trim()), ...state.packages.keys()]));

  // Every package the plan or the state names.
  const packages = new Map();
  for (const p of inPlan) {
    packages.set(p.id.trim(), {
      id: p.id.trim(),
      title: typeof p.title === "string" ? p.title : "",
      implementer: typeof p.implementer === "string" ? p.implementer : "standard",
      fixes: typeof p.fixes === "string" ? p.fixes : null,
      blocked_by: Array.isArray(p.blocked_by) ? p.blocked_by.filter((x) => typeof x === "string") : [],
      touches: Array.isArray(p.touches) ? p.touches.filter((x) => typeof x === "string") : [],
      review: Array.isArray(p.review) ? p.review.filter((x) => typeof x === "string") : [],
      status: "todo",
      in_plan: true,
    });
  }
  for (const [id, s] of state.packages) {
    const p = packages.get(id) ?? { id, title: "", implementer: null, fixes: null, blocked_by: [], touches: [], review: [], in_plan: false };
    Object.assign(p, { status: s.status, raw: s.raw, branch: s.branch, worktree: s.worktree, base: s.base, agent: s.agent, commit: s.commit, in_state: true });
    packages.set(id, p);
  }
  // The loop is through when the last round is the final review and every verdict of it passes
  // (or the orchestrator wrote `Step: done`). The final review judges the whole change: whatever
  // the tables still call merged, or do not list, passed with it.
  const lastRound = Math.max(0, ...verdicts.map((v) => v.round));
  const closing = verdicts.filter((v) => v.round === lastRound);
  const atWork = [...packages.values()].some((p) => p.status === "running" || p.status === "failed");
  const finished = !atWork && packages.size > 0 && (state.step?.name === "done" || (closing.length > 0 && closing.every((v) => isFinal(v.stage) && v.result === "PASS")));
  const notes = [];
  if (finished) {
    const behind = [...packages.values()].filter((p) => p.status !== "passed");
    for (const p of behind) Object.assign(p, { status: "passed", assumed: true });
    if (behind.length > 0) {
      notes.push(`The final review passed in round ${lastRound}, so every package is shown as passed. The state file was not brought up to date: ${behind.filter((p) => p.in_state).length} packages still read "merged" in its tables and ${behind.filter((p) => !p.in_state).length} are not in them.`);
    }
    if (state.lock && !state.lock.released) notes.push("The lock was not released: the state file still names an orchestrator.");
  }
  // Where each review stage stands for each package: its last verdict.
  for (const p of packages.values()) p.stages = {};
  for (const v of verdicts) {
    for (const line of v.packages) {
      for (const id of line.ids) {
        const p = packages.get(id);
        if (p) p.stages[v.stage] = { result: line.result, round: v.round, findings: line.findings };
      }
    }
  }

  // The waves that ran or are running come from the state, the others from the calculator.
  const waves = state.waves.map((w) => ({ title: w.title, note: w.note, notes: w.notes, rounds_used: w.roundsUsed, rounds_limit: w.roundsLimit, planned: false, packages: w.ids.map((id) => packages.get(id)) }));
  const problems = [];
  const waiting = [...packages.values()].filter((p) => !p.in_state);
  if (planText === null) problems.push(`Cannot read the plan ${planPath}: titles and coming waves are missing`);
  else if (waiting.length > 0 && finished) {
    // Nothing is left to schedule: these ran, and the tables were never told.
    waves.push({ title: "Not in the state's tables", note: "", notes: [], planned: false, packages: waiting });
  } else if (waiting.length > 0) {
    const done = [...packages.values()].filter((p) => p.in_plan && (p.status === "passed" || p.status === "merged")).map((p) => p.id);
    const planned = plannedWaves(planPath, done);
    problems.push(...planned.errors.map((e) => `plan: ${e}`));
    const placed = new Set();
    let n = 0;
    for (const w of planned.waves) {
      const list = w.packages.map((p) => packages.get(p.id)).filter((p) => p && !p.in_state);
      for (const p of list) {
        placed.add(p.id);
        p.agent_type = w.packages.find((x) => x.id === p.id).agent;
      }
      if (list.length > 0) waves.push({ title: finished ? "Not in the state's tables" : `Coming wave ${++n}`, note: "", notes: [], planned: !finished, packages: list });
    }
    const left = waiting.filter((p) => !placed.has(p.id));
    if (left.length > 0) waves.push({ title: "Not scheduled", note: "the plan has errors", notes: [], planned: true, packages: left });
  }
  // The reviews of a wave: the last verdict of each stage that judged one of its packages.
  for (const w of waves) {
    const ids = new Set(w.packages.map((p) => p.id));
    const stages = {};
    for (const v of verdicts) if (!isFinal(v.stage) && v.packages.some((l) => l.ids.some((id) => ids.has(id)))) stages[v.stage] = { result: v.result, round: v.round, file: v.file };
    w.stages = stages;
  }

  const counts = { total: packages.size };
  for (const s of [...STATUSES, "unknown"]) counts[s] = 0;
  for (const p of packages.values()) counts[p.status]++;

  const loop = {
    id: dir,
    plan: planPath,
    title: /^#\s+(.+)$/m.exec(planText ?? "")?.[1]?.trim() ?? basename(planPath).replace(/\.md$/, ""),
    state_file: statePath,
    started: stateText !== null,
    state_written: stat(statePath)?.mtime.toISOString() ?? null,
    lock: state.lock,
    step: state.step,
    round: state.round === null && verdicts.length === 0 ? null : Math.max(state.round ?? 0, lastRound),
    round_limit: state.roundLimit,
    counts,
    waves,
    verdicts: verdicts.map((v) => ({
      ...v,
      counts: { blocker: 0, major: 0, minor: 0, ...Object.fromEntries(["blocker", "major", "minor"].map((s) => [s, v.findings.filter((f) => f.severity === s).length])) },
    })),
    problems,
    notes,
    finished,
  };
  const events = activity(state.sessions);
  loop.now = nowOf(loop, events);
  loop.phase = loop.now.label + (loop.now.wave !== null && !["plan", "final", "done"].includes(loop.now.step) ? `: ${waves[loop.now.wave].title}` : "");
  loop.activity = events.slice(0, 60);
  return loop;
}

// A loop is rebuilt only when one of its files changed.
const loopCache = new Map();
function loopAt(dir) {
  const planPath = dir.replace(/\.loop$/, "");
  let listing = "";
  try {
    listing = readdirSync(dir).filter((f) => f.startsWith("verdict-")).map((f) => `${f}:${stamp(join(dir, f))}`).join("|");
  } catch {
    // no loop folder yet
  }
  const logs = AUDIT_LOGS.map((f) => stamp(f)).join("|");
  const key = [stamp(planPath), stamp(join(dir, "state.md")), listing, logs].join("#");
  const hit = loopCache.get(dir);
  if (hit?.key === key) return hit.loop;
  const loop = buildLoop(dir);
  loopCache.set(dir, { key, loop });
  return loop;
}

const summary = (loop) => ({ id: loop.id, plan: loop.plan, title: loop.title, phase: loop.phase, counts: loop.counts, state_written: loop.state_written });
/** The loops, the one written last first. */
const allLoops = () => loopDirs().map(loopAt).sort((a, b) => String(b.state_written ?? "").localeCompare(String(a.state_written ?? "")));

// ---------------------------------------------------------------- output
if (asJson) {
  // Exit only once the pipe has taken everything: a long answer is cut otherwise.
  process.stdout.write(JSON.stringify(allLoops(), null, 2) + "\n", () => process.exit(0));
}

let listening = port;
const send = (res, code, type, body) => {
  res.writeHead(code, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(body);
};
const server = createServer((req, res) => {
  // Only this machine's browser, asking by this address: a page of another site cannot read the loops.
  const host = req.headers.host ?? "";
  if (host !== `127.0.0.1:${listening}` && host !== `localhost:${listening}`) return send(res, 403, "text/plain", "forbidden");
  if (req.method !== "GET") return send(res, 405, "text/plain", "read-only");
  const url = new URL(req.url, `http://${host}`);
  try {
    if (url.pathname === "/") return send(res, 200, "text/html; charset=utf-8", readFileSync(join(HERE, "loop-view.html")));
    if (url.pathname === "/graph3d.js") return send(res, 200, "text/javascript; charset=utf-8", readFileSync(join(HERE, "loop-view-graph3d.js")));
    if (url.pathname === "/3d.js") return send(res, 200, "text/javascript; charset=utf-8", readFileSync(join(HERE, "loop-view-3d.js")));
    if (url.pathname === "/api/loops") return send(res, 200, "application/json", JSON.stringify({ root: fixed ?? root, loops: allLoops().map(summary), now: new Date().toISOString() }));
    if (url.pathname === "/api/loop") {
      const id = url.searchParams.get("id");
      if (!loopDirs().includes(id)) return send(res, 404, "application/json", JSON.stringify({ error: "no such loop" }));
      return send(res, 200, "application/json", JSON.stringify({ ...loopAt(id), time: new Date().toISOString() }));
    }
    return send(res, 404, "text/plain", "not found");
  } catch (e) {
    return send(res, 500, "application/json", JSON.stringify({ error: String(e?.message ?? e) }));
  }
});

let tries = 0;
server.on("error", (e) => {
  if (e.code === "EADDRINUSE" && tries++ < 20) server.listen(++listening, "127.0.0.1");
  else {
    console.error(`Cannot listen on 127.0.0.1:${listening}: ${e.message}`);
    process.exit(1);
  }
});
server.on("listening", () => {
  const address = `http://127.0.0.1:${listening}/`;
  const found = allLoops();
  console.log(`Loop view: ${address}`);
  console.log(fixed ? `Loop: ${fixed}` : `Loops under ${root}: ${found.length}`);
  for (const l of found.slice(0, 5)) console.log(`  ${l.title}: ${l.phase} (${l.counts.passed}/${l.counts.total} passed)`);
  console.log("Ctrl+C to stop.");
  if (open) {
    const [command, ...args] = process.platform === "darwin" ? ["open"] : process.platform === "win32" ? ["cmd", "/c", "start", ""] : ["xdg-open"];
    spawn(command, [...args, address], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  }
});
if (!asJson) server.listen(listening, "127.0.0.1");
