// The optional block of loop-flows that runs a step's agent as a session of its own, of any
// harness, in a herdr pane: `"run": { "harness": "agy", "model": "gemini-4-neon-high" }` on a step
// done by an agent (a parallel branch, an each step). Without `run` a step is a subagent of the
// orchestrator's harness and nothing here is used.
//
// The step's contract does not change: the agent gets the prompt `next` prints (in a file, which
// it is told to read), works in the step's worktree and writes the step's result file with its
// `Outcome:` line; `done` reads it, runs the checks and merges the worktree, as for a subagent.
//
// The panes of a run sit in one herdr tab. A step that comes back (a loop's next round, a fix)
// gets its prompt in the same pane, so its agent keeps what it did before. Panes close when their
// step is left for good and when the run ends or stops.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * The harnesses whose flags the flow knows. `agent`: the flag that starts the session as one of
 * the harness's custom agents (agy needs it defined with `mainAgent: true`); null when the harness
 * has none, and then the step's agent is `default`. Any other herdr agent kind runs with `args`.
 */
export const HARNESSES = {
  agy: { agent: "--agent", model: "--model", addDir: "--add-dir" },
  claude: { agent: "--agent", model: "--model", addDir: "--add-dir" },
  codex: { agent: null, model: "--model", addDir: "--add-dir" },
  cursor: { agent: null, model: "--model", addDir: "--add-dir" },
};
const KIND = /^[a-z][a-z0-9-]*$/;

const filled = (value) => typeof value === "string" && value.trim() !== "";

/** What is wrong with a step's `run`, as error sentences. */
export function runErrors(id, step, kind, steps = {}) {
  if (step.run === undefined) return [];
  const run = step.run;
  if (!run || typeof run !== "object" || Array.isArray(run)) return [`step "${id}": "run" is an object, { "harness": "<herdr agent kind>", "model": "<model>" }`];
  const errors = [];
  if (kind !== "agent" && kind !== "each") errors.push(`step "${id}": "run" belongs to a step done by an agent: it runs that agent in a herdr pane`);
  if (!filled(run.harness) || !KIND.test(run.harness)) errors.push(`step "${id}": "run" needs "harness", the kind of agent herdr starts (${Object.keys(HARNESSES).join(", ")}, or another kind of \`herdr agent\`)`);
  const known = HARNESSES[run.harness];
  if (!(filled(run.harness) && KIND.test(run.harness))) return [...errors, ...(step.model !== undefined ? [`step "${id}": a step that runs in a pane takes its model in "run.model", not "model"`] : [])];
  if (run.model !== undefined && !filled(run.model)) errors.push(`step "${id}": "run.model" is the model the session runs on`);
  if (run.model !== undefined && filled(run.harness) && !known) errors.push(`step "${id}": the flow does not know the model flag of ${run.harness}: pass it in "run.args"`);
  if (run.args !== undefined && !(Array.isArray(run.args) && run.args.every((a) => typeof a === "string"))) errors.push(`step "${id}": "run.args" is a list of the harness's own flags, each a string`);
  if (known && !known.agent && step.agent !== "default") errors.push(`step "${id}": ${run.harness} has no custom agents to start: write "agent": "default" (the harness's own agent), and put what it is in the task`);
  if (!known && filled(run.harness) && step.agent !== "default") errors.push(`step "${id}": the flow does not know how ${run.harness} starts a custom agent: write "agent": "default" and pass any flag in "run.args"`);
  if (step.model !== undefined) errors.push(`step "${id}": a step that runs in a pane takes its model in "run.model", not "model"`);
  if (run.pane !== undefined) {
    // The pane of another step, so that its agent goes on with what it did there (a fix in the
    // pane of the package it fixes). It must be the same session: harness, agent, model.
    const other = steps[run.pane];
    if (!other || other === step) errors.push(`step "${id}": "run.pane" names the step whose panes it goes back to, and "${run.pane}" is not another step`);
    else if (!other.run) errors.push(`step "${id}": "run.pane" is "${run.pane}", a step that runs no pane`);
    else if (other.run.harness !== run.harness || (other.run.model ?? null) !== (run.model ?? null) || other.agent !== step.agent) errors.push(`step "${id}": "run.pane" goes back to the panes of "${run.pane}", which run another session (${other.run.harness}${other.run.model ? ` on ${other.run.model}` : ""}, agent ${other.agent}): give both the same harness, model and agent`);
    else if ((other.each !== undefined) !== (step.each !== undefined)) errors.push(`step "${id}": "run.pane" pairs a step done for each item with another one done for each item (the same item, by its first word, goes back to the same pane)`);
  }
  for (const key of Object.keys(run)) if (!["harness", "model", "args", "pane"].includes(key)) errors.push(`step "${id}": "run" has no "${key}" (it has harness, model, args and pane)`);
  return errors;
}

/** Who does a step in a pane, in a few words. */
export const paneWords = (run, agent) => `${run.harness} in a herdr pane${agent && agent !== "default" ? `, as ${agent}` : ""}${run.model ? `, on ${run.model}` : ""}`;

/** The flow's steps that run in a pane. */
export const paneSteps = (steps) => Object.entries(steps).filter(([, s]) => s && typeof s === "object" && s.run !== undefined).map(([id]) => id);

/** Why herdr cannot run panes here, or null. */
export function herdrMissing() {
  if (process.env.HERDR_ENV !== "1") return "this session is not in a herdr pane (HERDR_ENV is not 1)";
  const probe = spawnSync("herdr", ["--version"], { encoding: "utf8" });
  if (probe.status !== 0) return `the herdr command does not answer${probe.error ? `: ${probe.error.message}` : ""}`;
  return null;
}

function herdr(...args) {
  const run = spawnSync("herdr", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  let json = null;
  for (const text of [run.stdout, run.stderr]) {
    try {
      json = JSON.parse(String(text ?? "").trim());
      break;
    } catch {
      // not JSON
    }
  }
  return { ok: run.status === 0 && !json?.error, json, text: String(run.stdout ?? ""), error: json?.error?.message ?? json?.error?.code ?? (run.status === 0 ? null : `${run.stderr ?? ""}`.trim() || run.error?.message || `exit ${run.status}`), code: json?.error?.code };
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** A herdr agent name for a step of a run: [a-z][a-z0-9_-]{0,31}, unique per run. */
function agentName(slug, key) {
  const clean = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return `f-${clean(slug).slice(0, 10)}-${clean(key)}`.slice(0, 32).replace(/-$/, "");
}

/** The command line arguments of a harness session for a step. */
function sessionArgs(said, dirs) {
  const flags = HARNESSES[said.run.harness];
  const args = [];
  if (flags?.agent && said.agent !== "default") args.push(flags.agent, said.agent);
  if (flags && said.run.model) args.push(flags.model, said.run.model);
  if (flags?.addDir) for (const dir of dirs) args.push(flags.addDir, dir);
  return [...args, ...(said.run.args ?? [])];
}

const hasResult = (file) => fs.existsSync(file) && fs.readFileSync(file, "utf8").trim() !== "";
const tail = (pane) => herdr("pane", "read", pane, "--source", "visible").text.trim().split("\n").slice(-12).map((l) => `    ${l}`).join("\n");

// Antigravity can be idle for herdr while a command it moved to the background still runs: its
// pane then shows the task as a line like `● [14:43:44] cd … running`. Such an agent is not done.
const BACKGROUND = /^\s*●\s*\[\d{1,2}:\d{2}(?::\d{2})?\].*\brunning\b/m;
const runningInBackground = (pane) => BACKGROUND.test(herdr("pane", "read", pane, "--source", "visible").text);

/** The pane of a key, alive, or null. */
function alive(entry) {
  if (!entry) return null;
  const got = herdr("agent", "get", entry.agent);
  return got.ok && got.json?.result?.agent?.pane_id ? { ...entry, pane: got.json.result.agent.pane_id } : null;
}

/**
 * Runs the units (the step, or its pane branches) in their panes and waits for their results.
 * `units`: { key, said, file, prompt (text), own (worktree or undefined) }. `ctx`: { panes (the
 * run's state.panes, changed in place), slug, name, flowFile, cwd, dirs, message, timeout, log }.
 * Returns { done, problems }: problems are lines for the orchestrator when a unit did not finish.
 */
export function runPanes(units, ctx) {
  const say = ctx.log;
  const panes = ctx.panes;
  panes.agents ??= {};
  const problems = [];
  const started = [];
  // Two items of the same package (two fixes for P5) share one pane and one agent: they go one
  // after the other, never typed into the agent together.
  const later = new Map();
  const launch = (unit) => {
    // The prompt goes in a file: a long prompt typed into a terminal is fragile.
    const promptFile = unit.file.replace(/\.md$/, ".prompt.txt");
    fs.writeFileSync(promptFile, `${unit.prompt}\n`);
    let entry = alive(panes.agents[unit.key]);
    if (!entry) {
      // One tab for the run's panes; the first one is its root pane, the others split from the last.
      // A pane whose agent has exited (it is back at its shell) starts the agent again.
      let pane = panes.agents[unit.key] && herdr("pane", "get", panes.agents[unit.key].pane).ok ? panes.agents[unit.key].pane : null;
      const env = ["--env", `FLOW_FILE=${ctx.flowFile}`, "--env", `FLOW_STEP=${unit.key}`, "--env", `FLOW_RUN=${ctx.slug}`];
      const tab = panes.tab && herdr("tab", "get", panes.tab).ok ? panes.tab : null;
      if (pane) say(`${unit.key}: its agent had exited; starting it again in pane ${pane}.`);
      else if (!tab) {
        const made = herdr("tab", "create", "--cwd", ctx.cwd, "--label", `flow ${ctx.name}`.slice(0, 40), "--no-focus", ...env);
        if (!made.ok) { problems.push(`herdr could not make the tab of the run: ${made.error}`); return; }
        panes.tab = made.json.result.tab.tab_id;
        pane = made.json.result.root_pane.pane_id;
      } else {
        const last = Object.values(panes.agents).map(alive).filter(Boolean).at(-1)?.pane;
        const count = Object.keys(panes.agents).length;
        const made = herdr("pane", "split", ...(last ? [last] : []), "--direction", count % 2 === 1 ? "right" : "down", "--cwd", ctx.cwd, "--no-focus", ...env);
        if (!made.ok) { problems.push(`herdr could not open a pane for ${unit.key}: ${made.error}`); return; }
        pane = made.json.result.pane.pane_id;
      }
      herdr("pane", "rename", pane, `${ctx.name} · ${unit.key}`.slice(0, 40));
      const name = agentName(ctx.slug, unit.key);
      const args = sessionArgs(unit.said, ctx.dirs);
      const start = herdr("agent", "start", name, "--kind", unit.said.run.harness, "--pane", pane, "--timeout", "90000", "--", ...args);
      panes.agents[unit.key] = { agent: name, pane, harness: unit.said.run.harness, model: unit.said.run.model ?? null, args, started: new Date().toISOString() };
      if (!start.ok) {
        problems.push(`${unit.key}: the ${unit.said.run.harness} session in pane ${pane} did not start (${start.error}). It may ask something before it starts (trusting the folder, signing in):\n${tail(pane)}\nAsk the user to answer it in that pane, then run \`pane\` again`);
        return;
      }
      say(`${unit.key}: ${paneWords(unit.said.run, unit.said.agent)}, pane ${pane}, agent ${name}.`);
      entry = panes.agents[unit.key];
    } else say(`${unit.key}: back to its pane ${entry.pane} (agent ${entry.agent}), which keeps what it did before.`);
    const text = ctx.message
      ? `${ctx.message}\n\nYour task is still the one in ${promptFile}; finish it and write ${unit.file} again.`
      : `You do step "${unit.key}" of the flow "${ctx.name}". Your task is in ${promptFile}: read it whole and do it, in the folder it names. When you have written ${unit.file}, stop.`;
    const sent = herdr("agent", "prompt", entry.agent, text);
    if (!sent.ok) {
      problems.push(`${unit.key}: the prompt did not reach agent ${entry.agent} in pane ${entry.pane} (${sent.error})${sent.code === "agent_blocked" ? `. It waits for an answer:\n${tail(entry.pane)}\nAsk the user to answer it in that pane, then run \`pane\` again` : ""}`);
      return;
    }
    started.push({ unit, entry, at: Date.now(), working: false, written: hasResult(unit.file) ? fs.statSync(unit.file).mtimeMs : 0 });
    return started.at(-1);
  };
  for (const unit of units) {
    unit.file = path.resolve(unit.file);
    if (hasResult(unit.file) && !ctx.message) {
      say(`${unit.key}: its result is already written (${unit.file}).`);
      continue;
    }
    if (started.some((one) => one.unit.key === unit.key) || later.has(unit.key)) {
      later.set(unit.key, [...(later.get(unit.key) ?? []), unit]);
      say(`${unit.key}: one more item for the same agent (${path.basename(unit.file)}); it gets it when the one before is done.`);
      continue;
    }
    launch(unit);
  }

  // Wait for every agent that got a prompt: its result written and the agent no longer working.
  const until = Date.now() + ctx.timeout * 60000;
  const open = new Set(started);
  while (open.size > 0) {
    for (const one of [...open]) {
      const got = herdr("agent", "get", one.entry.agent);
      let status = got.json?.result?.agent?.agent_status ?? "gone";
      if ((status === "idle" || status === "done") && runningInBackground(one.entry.pane)) status = "working";
      if (status === "working") one.working = true;
      const fresh = hasResult(one.unit.file) && fs.statSync(one.unit.file).mtimeMs > one.written;
      if (status === "blocked") {
        problems.push(`${one.unit.key}: the agent in pane ${one.entry.pane} waits for an answer:\n${tail(one.entry.pane)}\nAsk the user to answer it there, then run \`pane\` again (it waits for the result without a new prompt once the result is written)`);
        open.delete(one);
      } else if (status === "gone") {
        problems.push(`${one.unit.key}: the agent of pane ${one.entry.pane} is gone (closed, or it exited). Run \`pane\` again to start a new one`);
        open.delete(one);
      } else if (fresh && status !== "working") {
        say(`${one.unit.key}: done, result in ${one.unit.file}.`);
        open.delete(one);
        const next = later.get(one.unit.key)?.shift();
        if (next) {
          // The next item builds on the one before: its worktree takes that branch first, so that
          // their two branches do not change the same lines apart and clash at the merge.
          if (one.unit.own?.path && next.own?.path) {
            const merged = spawnSync("git", ["-C", next.own.path, "merge", "--no-edit", one.unit.own.branch], { encoding: "utf8" });
            say(merged.status === 0 ? `${next.key}: ${path.basename(next.own.path)} takes the work of ${path.basename(one.unit.own.path)} first.` : `${next.key}: ${path.basename(next.own.path)} could not take ${one.unit.own.branch} (${(merged.stderr || merged.stdout).trim().split("\n").at(-1)}); it starts from the run's branch.`);
            if (merged.status !== 0) spawnSync("git", ["-C", next.own.path, "merge", "--abort"]);
          }
          const got = launch(next);
          if (got?.unit === next) open.add(got);
        }
      } else if (!fresh && (status === "idle" || status === "done") && (one.working || Date.now() - one.at > 120000)) {
        problems.push(
          one.working
            ? `${one.unit.key}: the agent in pane ${one.entry.pane} stopped without writing ${one.unit.file}. Its last words:\n${tail(one.entry.pane)}\nHave it finish: \`pane --message "<what it must still do>"\``
            : `${one.unit.key}: the agent in pane ${one.entry.pane} never started on its prompt: a dialog of the harness (trusting the folder, signing in) may have taken it. Its screen:\n${tail(one.entry.pane)}\nAsk the user to settle it in that pane, then run \`pane\` again: it sends the prompt again`,
        );
        open.delete(one);
      }
    }
    if (open.size === 0) break;
    if (Date.now() > until) {
      for (const one of open) problems.push(`${one.unit.key}: no result after ${ctx.timeout} minutes; the agent in pane ${one.entry.pane} is still at work. Run \`pane\` again to wait more`);
      break;
    }
    sleep(5000);
  }
  for (const [key, rest] of later) for (const unit of rest) problems.push(`${key}: ${unit.file} not started, because the item before it for the same agent did not finish. Run \`pane\` again`);
  return { done: problems.length === 0, problems };
}

/** Closes the panes of these keys (all of them without keys), and the tab when it is empty. */
export function closePanes(panes, keys, log = () => {}) {
  if (!panes?.agents) return;
  for (const key of keys ?? Object.keys(panes.agents)) {
    const entry = alive(panes.agents[key]);
    if (entry) {
      herdr("pane", "close", entry.pane);
      log(`Closed the pane of ${key} (${entry.pane}).`);
    }
    delete panes.agents[key];
  }
  if (Object.keys(panes.agents).length === 0 && panes.tab) {
    if (herdr("tab", "get", panes.tab).ok) herdr("tab", "close", panes.tab);
    delete panes.tab;
  }
}
