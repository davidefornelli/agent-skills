#!/usr/bin/env node
// Keeps the state of a loop. No dependencies.
//
// The orchestrator never writes the state by hand: every change goes through a command of this
// script, which refuses what the loop does not allow (an unknown status, a package the plan does
// not have, a wave passed without its reviews, a loop closed with work left). The state lives in
// `<plan>.loop/state.json`; `<plan>.loop/state.md` is written from it after every command, for
// people and for the viewer (loop-view.mjs). Edits to state.md are lost at the next command.
//
// Usage: node loop-state.mjs <plan.md> <command> [arguments]
//
//   init --harness <claude-code|cursor|antigravity> --start <commit> --integration-branch <branch>
//        --integration-worktree <path> [--session <id>] [--round-limit 3]
//                               starts the state and takes the lock
//   lock --harness <name> [--session <id>] [--take-over]
//                               takes the lock again (a resume); --take-over from another session
//   release                     releases the lock; running packages go back to todo
//   step <name> [words…] [--waiting <question>]
//                               the step that is starting: plan, contract, implement, merge,
//                               verify, review <stage>, decide, revise, final, cleanup
//   wave <label> <id…> [--limit <n>]
//                               puts packages in a wave (new, or the wave their fixes belong to)
//   round <label> [--extra]     a new round for that wave; --extra past its limit, with the
//   round --final [--extra]     user's ok. --final: a round of the final review
//   set <id> [status] [--branch b] [--worktree w] [--base c] [--agent a] [--commit c] [--note t]
//                               status: todo, running, merged, failed (passed comes from `pass`)
//   verdict <round>-<stage> [--wave <label>] [--judged <commit>] [--summary <text>]
//                               records `verdict-<round>-<stage>.md`; PASS or FAIL is read from it
//   pass <label>                the wave's packages are passed: needs spec and quality PASS
//   pass --final                every merged package is passed: needs the final review PASS
//   note [--section log|findings|deferred|decisions] <text>
//   close [--open <what stays open>]
//                               ends the loop and releases the lock: needs every package of the
//                               plan passed and the final review PASS, or --open with the reason
//   show [--json]               the state as it is
//
// The session id comes from --session, else $ANTIGRAVITY_CONVERSATION_ID, $CLAUDE_CODE_SESSION_ID
// or $CURSOR_CONVERSATION_ID. Antigravity's comes first: it is set only inside an Antigravity
// command, while the others can be inherited from the terminal Antigravity was started in.
// Exit code: 0 done, 1 refused (the message says why and what to do), 2 wrong usage.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const STATUSES = ["todo", "running", "merged", "passed", "failed"];
const STEPS = ["plan", "contract", "implement", "merge", "verify", "review", "decide", "revise", "final", "cleanup"];
const SECTIONS = { log: "Log", findings: "Own findings", deferred: "Deferred findings", decisions: "Decisions" };
const HARNESSES = ["claude-code", "cursor", "antigravity"];
const BOOLEANS = new Set(["take-over", "extra", "final", "json"]);

const usage = (message) => {
  if (message) console.error(message);
  console.error("Usage: node loop-state.mjs <plan.md> <command> [arguments]. Commands: init, lock, release, step, wave, round, set, verdict, pass, note, close, show. The head of the script describes each.");
  process.exit(2);
};
const refuse = (message) => {
  console.error(`refused: ${message}`);
  process.exit(1);
};

// ---------------------------------------------------------------- arguments
const [planArg, command, ...rest] = process.argv.slice(2);
if (!planArg || !command) usage();
const words = [];
const flags = {};
for (let i = 0; i < rest.length; i++) {
  const a = rest[i];
  if (!a.startsWith("--")) words.push(a);
  else if (BOOLEANS.has(a.slice(2))) flags[a.slice(2)] = true;
  else if (a.includes("=")) flags[a.slice(2, a.indexOf("="))] = a.slice(a.indexOf("=") + 1);
  else if (rest[i + 1] === undefined) usage(`${a} needs a value`);
  else flags[a.slice(2)] = rest[++i];
}

const plan = resolve(planArg);
const dir = `${plan}.loop`;
const jsonPath = join(dir, "state.json");
const mdPath = join(dir, "state.md");
const now = () => new Date().toISOString().slice(0, 16) + "Z";
const callerSession =
  flags.session ?? process.env.ANTIGRAVITY_CONVERSATION_ID ?? process.env.CLAUDE_CODE_SESSION_ID ?? process.env.CURSOR_CONVERSATION_ID ?? null;

/** The ids of the plan's `json packages` block. */
function planIds() {
  let text;
  try {
    text = readFileSync(plan, "utf8");
  } catch (e) {
    refuse(`cannot read the plan ${plan}: ${e.message}`);
  }
  const block = /^[ \t]*(`{3,}|~{3,})[ \t]*json[ \t]+packages[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*\1[ \t]*$/m.exec(text);
  try {
    return new Set(JSON.parse(block[2]).map((p) => String(p.id).trim()));
  } catch {
    refuse(`the plan ${plan} has no readable \`json packages\` block: the planner writes it first`);
  }
}

// ---------------------------------------------------------------- the state
let state = null;
if (existsSync(jsonPath)) state = JSON.parse(readFileSync(jsonPath, "utf8"));

function save() {
  state.lock.updated = now();
  mkdirSync(dir, { recursive: true });
  for (const [path, content] of [[jsonPath, JSON.stringify(state, null, 2) + "\n"], [mdPath, markdown()]]) {
    writeFileSync(`${path}.tmp`, content);
    renameSync(`${path}.tmp`, path);
  }
}

/** The loop must be started and its lock held by the caller. */
function mine() {
  if (!state) refuse(`this loop has no state yet: start it with \`init\``);
  if (state.lock.released) refuse("the lock is released: take it with `lock --harness <name>` before changing the state");
  if (callerSession && state.lock.session && callerSession !== state.lock.session) {
    refuse(`the lock belongs to another session (${state.lock.harness}, session ${state.lock.session}, updated ${state.lock.updated}). Two orchestrators on the same worktrees destroy each other's work: ask the user, then \`lock --take-over\``);
  }
}

const waveOf = (label) => state.waves.find((w) => w.label === label);
const needWave = (label) => waveOf(label) ?? refuse(`no wave "${label}". The waves: ${state.waves.map((w) => `"${w.label}"`).join(", ") || "none yet"}`);
const isFinal = (stage) => stage === "final" || stage.startsWith("final-");
const idsWith = (...statuses) => Object.entries(state.packages).filter(([, p]) => statuses.includes(p.status)).map(([id]) => id);

/** The final review passed: every verdict of its last round does. */
function finalPassed() {
  const finals = state.verdicts.filter((v) => isFinal(v.stage));
  if (finals.length === 0) return false;
  const last = Math.max(...finals.map((v) => v.round));
  return finals.filter((v) => v.round === last).every((v) => v.result === "PASS");
}

// ---------------------------------------------------------------- state.md
function markdown() {
  const out = [];
  const lock = state.lock;
  out.push(`# Loop state: ${basename(plan).replace(/\.md$/, "")}`, "");
  out.push("Written by loop-state.mjs from state.json after every command. Do not edit: change the state with the script.", "");
  out.push(lock.released
    ? `Orchestrator: released, last ${lock.harness}, session ${lock.session}, updated ${lock.updated}`
    : `Orchestrator: ${lock.harness}, session ${lock.session}, since ${lock.since}, updated ${lock.updated}`);
  if (state.step) {
    const s = state.step;
    out.push(`Step: ${[s.name + (s.stage ? ` ${s.stage}` : ""), s.detail, s.waiting ? `waiting for the user: ${s.waiting}` : ""].filter(Boolean).join(", ")}`);
  }
  out.push("", "## Setup", `- Plan: ${plan}`, `- Start commit: ${state.setup.start}`);
  out.push(`- Integration: branch ${state.setup.integration_branch}, worktree ${state.setup.integration_worktree}`);
  out.push(`- Round limit: ${state.setup.round_limit} per wave. Round counter: ${state.round}`);
  out.push(`- Sessions: ${state.sessions.map((s) => `${s.harness} session ${s.session} (since ${s.since})`).join("; ")}`);
  if (state.final_rounds.length > 0) out.push(`- Final review rounds: ${state.final_rounds.join(", ")}`);
  if (state.closed) out.push(`- Closed: ${state.closed.at}${state.closed.open ? `, left open: ${state.closed.open}` : ""}`);
  const cell = (text) => String(text ?? "").replaceAll("|", "/").replace(/\s+/g, " ");
  for (const w of state.waves) {
    out.push("", `## ${w.label} (rounds used ${w.rounds.length}/${w.limit}${w.rounds.length > 0 ? `, round ${w.rounds.at(-1)}` : ""})`);
    out.push("| Package | Status | Branch | Worktree | Base | Agent | Last commit |", "|---|---|---|---|---|---|---|");
    for (const id of w.packages) {
      const p = state.packages[id];
      out.push(`| ${id} | ${p.status}${p.note ? ` (${cell(p.note)})` : ""} | ${cell(p.branch)} | ${cell(p.worktree)} | ${cell(p.base)} | ${cell(p.agent)} | ${cell(p.commit)} |`);
    }
    const judged = Object.entries(w.judged).map(([stage, j]) => `${stage}${j.commit ? ` ${j.commit}` : ""} (${j.result} round ${j.round})`);
    if (judged.length > 0) out.push("", `Review judged up to: ${judged.join(", ")}`);
  }
  if (state.verdicts.length > 0) {
    out.push("", "## Verdicts");
    for (const v of state.verdicts) out.push(`- ${v.file}: ${v.result}${v.wave ? ` (${v.wave})` : ""}${v.summary ? `: ${v.summary}` : ""}`);
  }
  for (const [key, title] of Object.entries(SECTIONS)) {
    if (state.notes[key].length === 0) continue;
    out.push("", `## ${title}`);
    for (const n of state.notes[key]) out.push(`- ${n.at}: ${n.text}`);
  }
  return out.join("\n") + "\n";
}

// ---------------------------------------------------------------- commands
const commands = {
  init() {
    if (state) refuse(`this loop already has a state (${jsonPath}): resume it with \`lock\`, read it with \`show\``);
    if (existsSync(mdPath)) refuse(`${mdPath} was written by hand, by an older version of the skill: finish that loop by hand, or move the file away to start again`);
    for (const flag of ["harness", "start", "integration-branch", "integration-worktree"]) if (!flags[flag]) usage(`init needs --${flag}`);
    if (!HARNESSES.includes(flags.harness)) usage(`--harness is one of ${HARNESSES.join(", ")}`);
    if (!callerSession) usage("init needs the session id: --session, or the harness's variable");
    const limit = Number(flags["round-limit"] ?? 3);
    if (!Number.isInteger(limit) || limit < 1) usage("--round-limit is a number, 1 or more");
    planIds();
    const at = now();
    state = {
      version: 1,
      plan,
      lock: { harness: flags.harness, session: callerSession, since: at, updated: at, released: false },
      sessions: [{ harness: flags.harness, session: callerSession, since: at }],
      step: { name: "contract", stage: null, detail: "", waiting: null, at },
      setup: { start: flags.start, integration_branch: flags["integration-branch"], integration_worktree: flags["integration-worktree"], round_limit: limit },
      round: 0,
      final_rounds: [],
      waves: [],
      packages: {},
      verdicts: [],
      notes: { log: [], findings: [], deferred: [], decisions: [] },
      closed: null,
    };
    save();
    console.log(`state started: ${mdPath}`);
  },

  lock() {
    if (!state) refuse("this loop has no state yet: start it with `init`");
    if (!HARNESSES.includes(flags.harness)) usage(`lock needs --harness, one of ${HARNESSES.join(", ")}`);
    if (!callerSession) usage("lock needs the session id: --session, or the harness's variable");
    const lock = state.lock;
    if (!lock.released && lock.session !== callerSession && !flags["take-over"]) {
      refuse(`the lock belongs to ${lock.harness}, session ${lock.session}, updated ${lock.updated}; running: ${idsWith("running").join(", ") || "nothing"}. Ask the user; with their ok, \`lock --take-over\`, then check \`git status\` in each package worktree before touching it`);
    }
    const at = now();
    state.lock = { harness: flags.harness, session: callerSession, since: at, updated: at, released: false };
    if (!state.sessions.some((s) => s.session === callerSession)) state.sessions.push({ harness: flags.harness, session: callerSession, since: at });
    state.closed = null;
    save();
    console.log(`lock taken. Running when the last orchestrator left: ${idsWith("running").join(", ") || "nothing"}`);
  },

  release() {
    mine();
    const back = idsWith("running");
    for (const id of back) state.packages[id].status = "todo";
    state.lock.released = true;
    save();
    console.log(`lock released${back.length > 0 ? `; back to todo: ${back.join(", ")}` : ""}`);
  },

  step() {
    mine();
    const [name, ...detail] = words;
    if (name === "done") refuse("the loop ends with `close`, which checks that nothing is left");
    if (!STEPS.includes(name)) usage(`step is one of ${STEPS.join(", ")}`);
    let stage = null;
    if (name === "review") {
      stage = detail.shift() ?? usage("`step review` needs the stage: spec, quality, or a specialist's name");
    }
    state.step = { name, stage, detail: detail.join(" "), waiting: flags.waiting ?? null, at: now() };
    save();
    console.log(`step: ${name}${stage ? ` ${stage}` : ""}`);
  },

  wave() {
    mine();
    const [label, ...ids] = words;
    if (!label || ids.length === 0) usage("wave needs a label and the package ids");
    const known = planIds();
    const strangers = ids.filter((id) => !known.has(id));
    if (strangers.length > 0) refuse(`not in the plan's \`json packages\`: ${strangers.join(", ")}. A package enters the loop through the plan: the planner adds it first`);
    const elsewhere = ids.filter((id) => state.packages[id] && state.packages[id].wave !== label);
    if (elsewhere.length > 0) refuse(`already in another wave: ${elsewhere.map((id) => `${id} ("${state.packages[id].wave}")`).join(", ")}. A package that runs again keeps its wave`);
    let wave = waveOf(label);
    if (!wave) {
      const limit = Number(flags.limit ?? state.setup.round_limit);
      if (!Number.isInteger(limit) || limit < 1) usage("--limit is a number, 1 or more");
      wave = { label, limit, rounds: [], packages: [], judged: {} };
      state.waves.push(wave);
    }
    for (const id of ids) {
      if (state.packages[id]) continue;
      state.packages[id] = { wave: label, status: "todo", branch: "", worktree: "", base: "", agent: "", commit: "", note: "" };
      wave.packages.push(id);
    }
    save();
    console.log(`wave "${label}": ${wave.packages.join(", ")}`);
  },

  round() {
    mine();
    if (flags.final) {
      // The skill gives the final review one fix wave: a first round, and one after the fixes.
      if (state.final_rounds.length >= 2 && !flags.extra) {
        refuse(`the final review already ran ${state.final_rounds.length} times (rounds ${state.final_rounds.join(", ")}). Stop, report what is open and ask the user; with their ok for another fix round, \`round --final --extra\``);
      }
      state.final_rounds.push(++state.round);
    } else {
      const wave = needWave(words[0] ?? usage("round needs the wave's label, or --final"));
      if (wave.rounds.length >= wave.limit && !flags.extra) {
        refuse(`"${wave.label}" has used its ${wave.limit} rounds (${wave.rounds.join(", ")}). Stop and ask the user; with their ok for one more, \`round "${wave.label}" --extra\``);
      }
      if (wave.rounds.length >= wave.limit) state.notes.decisions.push({ at: now(), text: `round ${state.round + 1}: one more round for "${wave.label}" past its limit of ${wave.limit}, with the user's ok` });
      wave.rounds.push(++state.round);
    }
    save();
    console.log(`round ${state.round}`);
  },

  set() {
    mine();
    const [id, status] = words;
    const p = state.packages[id ?? usage("set needs a package id")];
    if (!p) refuse(`${id} is in no wave yet: put it in one with \`wave <label> ${id}\``);
    if (status === "passed") refuse(`a package passes with its wave's reviews: \`pass "${p.wave}"\`, or \`pass --final\` after the final review`);
    if (status !== undefined && !STATUSES.includes(status)) usage(`status is one of ${STATUSES.filter((s) => s !== "passed").join(", ")}`);
    if (status !== undefined && p.status === "passed") refuse(`${id} has passed and stays passed: what a later review finds in it is repaired by a fix package`);
    if (status !== undefined) p.status = status;
    for (const field of ["branch", "worktree", "base", "agent", "commit", "note"]) if (flags[field] !== undefined) p[field] = flags[field];
    save();
    console.log(`${id}: ${p.status}`);
  },

  verdict() {
    mine();
    const name = /^(\d+)-([a-z0-9][a-z0-9-]*)$/.exec(words[0] ?? "") ?? usage("verdict needs <round>-<stage>, e.g. 2-spec");
    const [round, stage] = [Number(name[1]), name[2]];
    const file = `verdict-${round}-${stage}.md`;
    let text;
    try {
      text = readFileSync(join(dir, file), "utf8");
    } catch {
      refuse(`${join(dir, file)} does not exist: the reviewer writes the verdict file first`);
    }
    const result = /^#\s*Verdict\b.*\b(PASS|FAIL)\s*$/im.exec(text)?.[1] ?? refuse(`${file} has no first line \`# Verdict: <stage>, round <n>: PASS | FAIL\`: send it back to the reviewer`);
    if (round > state.round) refuse(`round ${round} has not started: the counter is at ${state.round}. Start it with \`round\``);
    let wave = null;
    if (!isFinal(stage)) {
      wave = needWave(flags.wave ?? usage(`the verdict of a wave's stage needs --wave <label>`));
      wave.judged[stage] = { commit: flags.judged ?? null, result, round };
    }
    state.verdicts = state.verdicts.filter((v) => v.file !== file);
    state.verdicts.push({ file, round, stage, result, wave: wave?.label ?? null, summary: flags.summary ?? "" });
    save();
    console.log(`${file}: ${result}`);
  },

  pass() {
    mine();
    if (flags.final) {
      if (!finalPassed()) refuse("the final review has not passed: its last round needs every verdict PASS, recorded with `verdict`");
      const open = idsWith("todo", "running", "failed");
      if (open.length > 0) refuse(`not merged yet: ${open.join(", ")}. The final review judges merged work only`);
      const merged = idsWith("merged");
      for (const id of merged) state.packages[id].status = "passed";
      // Worth a line in the report: these waves never had a clean verdict of their own.
      const unreviewed = state.waves.filter((w) => w.packages.some((id) => merged.includes(id)) && !["spec", "quality"].every((stage) => w.judged[stage]?.result === "PASS")).map((w) => `"${w.label}"`);
      if (unreviewed.length > 0) state.notes.decisions.push({ at: now(), text: `passed with the final review, without a spec and quality PASS of their own: ${unreviewed.join(", ")}` });
      save();
      console.log(`passed with the final review: ${merged.join(", ") || "nothing was left"}`);
      if (unreviewed.length > 0) console.log(`note for the report: ${unreviewed.join(", ")} passed on the final review alone, without a spec and quality PASS of their own`);
      return;
    }
    const wave = needWave(words[0] ?? usage("pass needs the wave's label, or --final"));
    const open = wave.packages.filter((id) => !["merged", "passed"].includes(state.packages[id].status));
    if (open.length > 0) refuse(`"${wave.label}" still has ${open.map((id) => `${id} (${state.packages[id].status})`).join(", ")}: a wave passes when all its packages are merged`);
    const missing = ["spec", "quality"].filter((stage) => !wave.judged[stage]);
    if (missing.length > 0) refuse(`"${wave.label}" has no ${missing.join(" and no ")} verdict recorded: \`verdict <round>-<stage> --wave "${wave.label}"\``);
    const failing = Object.entries(wave.judged).filter(([, j]) => j.result !== "PASS").map(([stage, j]) => `${stage} (round ${j.round})`);
    if (failing.length > 0) refuse(`"${wave.label}" has a failing review: ${failing.join(", ")}. Its fixes run, then the stage judges again`);
    for (const id of wave.packages) state.packages[id].status = "passed";
    save();
    console.log(`"${wave.label}" passed: ${wave.packages.join(", ")}`);
  },

  note() {
    mine();
    const section = flags.section ?? "log";
    if (!SECTIONS[section]) usage(`--section is one of ${Object.keys(SECTIONS).join(", ")}`);
    if (words.length === 0) usage("note needs its text");
    state.notes[section].push({ at: now(), text: words.join(" ") });
    save();
    console.log(`noted under ${SECTIONS[section]}`);
  },

  close() {
    mine();
    const left = [];
    const never = [...planIds()].filter((id) => !state.packages[id]);
    if (never.length > 0) left.push(`never ran: ${never.join(", ")}`);
    for (const status of ["todo", "running", "failed", "merged"]) {
      const ids = idsWith(status);
      if (ids.length > 0) left.push(`${status}: ${ids.join(", ")}`);
    }
    if (!finalPassed()) left.push("the final review has not passed");
    if (left.length > 0 && !flags.open) {
      refuse(`the loop is not through. ${left.join("; ")}. Finish it, or close it as it is with --open "<what stays open and why>", which goes into the report`);
    }
    for (const id of idsWith("running")) state.packages[id].status = "todo";
    state.step = { name: "done", stage: null, detail: left.length > 0 ? `closed with work left: ${left.join("; ")}` : "", waiting: null, at: now() };
    state.closed = { at: now(), open: flags.open ? `${flags.open} (${left.join("; ")})` : null };
    state.lock.released = true;
    save();
    console.log(left.length > 0 ? `closed with work left: ${left.join("; ")}` : "closed: every package passed and the final review passed");
  },

  show() {
    if (!state) refuse("this loop has no state yet: start it with `init`");
    console.log(flags.json ? JSON.stringify(state, null, 2) : markdown());
  },
};

if (!commands[command]) usage(`Unknown command ${command}`);
commands[command]();
