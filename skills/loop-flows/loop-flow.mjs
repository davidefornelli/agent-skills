#!/usr/bin/env node
// Runs a flow the user designed: steps done by subagents, by the user, by several agents at once,
// by a skill or by another flow; loops with a limit of rounds, one inside another; and branches
// chosen by each step's outcome.
//
//   node loop-flow.mjs <flow.md> check            is the flow well made? prints it as text
//   node loop-flow.mjs <flow.md> start [--new]    begins a run, prints the first step
//   node loop-flow.mjs <flow.md> next             the step to do now, again
//   node loop-flow.mjs <flow.md> done [outcome] [--note "<words>"]
//                                                 records the step's result, prints the next step
//   node loop-flow.mjs <flow.md> pane [--message "<text>"] [--timeout <min>] [--close]
//                                                 runs the step's agent in a herdr pane (a step
//                                                 with "run") and waits for its result; --message
//                                                 resumes it; --close closes the run's panes
//   node loop-flow.mjs <flow.md> stop "<reason>"  ends the run where it is
//   node loop-flow.mjs <flow.md> lock [--take-over]
//                                                 this session takes the run: one session moves a
//                                                 run at a time; --take-over from another session
//   node loop-flow.mjs <flow.md> show [--json]    where the run is and what happened
//   node loop-flow.mjs <flow.md> view [--open] [--read-only]
//                                                 the flow as a diagram in the browser, to follow
//                                                 a run and to draw or change the flow
//   node loop-flow.mjs hub [--port 4748]          the one page server of this machine, started by
//                                                 `view` and `design` when it is not running:
//                                                 every flow in a list at /, each at /f/<project>/<flow>/
//   node loop-flow.mjs <flow.md> design [--no-open]
//                                                 begins or resumes a design session: opens the
//                                                 page, where the user watches the flow being
//                                                 drawn, and prints what they did there since
//   node loop-flow.mjs <flow.md> version "<what changed>"
//                                                 records the flow as its next version: the page
//                                                 shows it as ready
//   node loop-flow.mjs <flow.md> versions [--restore <n>]
//                                                 the versions; --restore puts one back in the file
//   node loop-flow.mjs <flow.md> notes [--json]   the notes the user left in the page, each with
//                                                 the part of the flow it is about
//
// The flow is the `json flow` block of a Markdown file (or a whole .json file). The run lives in
// `<flow>.run/`: `state.json`, and one result file per step done. The notes the user sent from
// the page are in `<flow>.notes.json`, the versions of a design in `<flow>.versions/` and the
// design session in `<flow>.design.json`. No dependencies.
//
// Kinds of step: "agent", "human", "parallel" (agents at once), "each" (one agent per item of a
// list a step before wrote), "command" (run by the flow itself), "wait" (for a command to
// succeed), "skill" and "flow". `check` says what each needs.
//
// Guards a step can ask for:
//   "verify": ["npm test"]   commands that check the step's work: `done` runs them and refuses to
//                            go on while one fails;
//   "rules" and "verify" on the flow itself: sentences every agent is told, and checks run for
//                            every agent that works in a worktree;
//   "worktree": true         the agent works in its own git worktree and branch; `done` merges its
//                            commits into the run's branch (`flow/<name>/run`, in a worktree of its
//                            own next to the repository), never into the user's branch.
// Where a step's agent runs: a subagent of the orchestrator's harness, or, with
//   "run": { "harness": "agy", "model": "…", "args": [] }, a session of that harness in a herdr
//   pane, driven by `pane` (panes.mjs). Optional: it needs herdr only when a flow uses it.
// Exit code: 0 done, 1 refused (the message says what to do instead), 2 wrong usage.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { closePanes, herdrMissing, paneSteps, paneWords, runErrors, runPanes } from "./panes.mjs";

const SELF = fileURLToPath(import.meta.url);
const HERE = path.dirname(SELF);
const END = "end";
const NAME = /^[a-z][a-z0-9-]*$/;

class Refusal extends Error {}
const refuse = (message) => {
  throw new Refusal(message);
};

// ---------------------------------------------------------------- the flow

const BLOCK = /```json flow[^\n]*\n([\s\S]*?)\n```/;

/** The flow written in a file: the `json flow` block of a Markdown file, or a .json file. */
function readFlow(file) {
  if (!fs.existsSync(file)) refuse(`no file at ${file}`);
  const written = fs.readFileSync(file, "utf8");
  let source = written;
  if (!file.endsWith(".json")) {
    const block = written.match(BLOCK);
    if (!block) refuse(`${file} has no \`json flow\` block: the flow goes in a fenced block that opens with \`\`\`json flow`);
    source = block[1];
  }
  try {
    return JSON.parse(source);
  } catch (error) {
    refuse(`the flow of ${file} is not valid JSON: ${error.message}`);
  }
}

/** Writes a flow into its file, leaving the rest of a Markdown file as it is. */
function writeFlow(file, flow) {
  const json = JSON.stringify(flow, null, 2);
  let written;
  if (file.endsWith(".json")) written = `${json}\n`;
  else {
    const block = `\`\`\`json flow\n${json}\n\`\`\``;
    const old = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    if (old === null) written = `# ${flow.name ?? "Flow"}\n\n${flow.goal ? `${flow.goal}\n\n` : ""}${block}\n`;
    else if (BLOCK.test(old)) written = old.replace(BLOCK, () => block);
    else written = `${old.replace(/\s*$/, "")}\n\n${block}\n`;
  }
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, written);
  fs.renameSync(`${file}.tmp`, file);
}

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const stepsOf = (flow) => (isObject(flow.steps) ? flow.steps : {});
const loopsOf = (flow) => (isObject(flow.loops) ? flow.loops : {});
const filled = (value) => typeof value === "string" && value.trim() !== "";
/** The commands that check a step's work. */
const checksOf = (step) => (Array.isArray(step?.verify) ? step.verify : filled(step?.verify) ? [step.verify] : []);
/** The rules of the whole flow, told to every agent. */
const rulesOf = (flow) => (Array.isArray(flow?.rules) ? flow.rules : filled(flow?.rules) ? [flow.rules] : []);
const listed = (value) => filled(value) || (Array.isArray(value) && value.length > 0 && value.every(filled));

/** What kinds a step claims to be: a well made step is exactly one. */
function kindsOf(step) {
  const kinds = [];
  if (filled(step.each)) kinds.push("each");
  else if (filled(step.agent)) kinds.push("agent");
  if (filled(step.command)) kinds.push("command");
  if (filled(step.wait)) kinds.push("wait");
  if (step.human === true) kinds.push("human");
  if (Array.isArray(step.parallel)) kinds.push("parallel");
  if (filled(step.skill)) kinds.push("skill");
  if (filled(step.flow)) kinds.push("flow");
  return kinds;
}
const kindOf = (step) => kindsOf(step)[0];

/** The group each branch step belongs to: a branch is a step listed in a step's "parallel". */
function groupOfSteps(flow) {
  const of = {};
  for (const [id, step] of Object.entries(stepsOf(flow))) if (Array.isArray(step?.parallel)) for (const branch of step.parallel) of[branch] ??= id;
  return of;
}

/** The outcomes a step can end with, each with the step it leads to. A plain `next` is "done". */
function outcomesOf(step) {
  if (isObject(step.outcomes)) return step.outcomes;
  return typeof step.next === "string" ? { done: step.next } : {};
}

/** The loops a step is in, the innermost first. */
function loopsAround(flow, step) {
  return Object.entries(loopsOf(flow))
    .filter(([, loop]) => Array.isArray(loop.steps) && loop.steps.includes(step))
    .sort(([, a], [, b]) => a.steps.length - b.steps.length)
    .map(([id]) => id);
}

/** The loop that going from `from` to `to` repeats: the innermost one that holds both and starts at `to`. */
function repeated(flow, from, to) {
  return loopsAround(flow, to).find((id) => flow.loops[id].steps[0] === to && flow.loops[id].steps.includes(from));
}

/**
 * Every arrow of the flow. An arrow back to the first step of a loop is a `repeat`: it starts a
 * new round. A `limit` arrow is the way out when the rounds are used up; when that way out is
 * itself the repeat of a loop around, `repeat` says so and the next way out follows.
 */
function arrowsOf(flow) {
  const groups = groupOfSteps(flow);
  const arrows = [];
  for (const [id, step] of Object.entries(stepsOf(flow))) {
    if (groups[id]) continue;
    for (const [outcome, to] of Object.entries(outcomesOf(step))) {
      let loop = to === END ? undefined : repeated(flow, id, to);
      arrows.push({ from: id, to, outcome, kind: loop ? "repeat" : "go", loop });
      const seen = new Set();
      while (loop && !seen.has(loop)) {
        seen.add(loop);
        const out = flow.loops[loop].then;
        const around = out === END ? undefined : repeated(flow, id, out);
        arrows.push({ from: id, to: out, outcome, kind: "limit", loop, repeat: Boolean(around) });
        loop = around;
      }
    }
  }
  return arrows;
}

/** What is wrong with a flow (errors stop a run) and what looks odd (warnings). */
function check(flow) {
  const errors = [];
  const warnings = [];
  if (!isObject(flow)) return { errors: ["the flow is not an object"], warnings };
  const steps = stepsOf(flow);
  const ids = Object.keys(steps);
  const groups = groupOfSteps(flow);
  const top = ids.filter((id) => !groups[id]);
  const target = (to, where) => {
    if (to === END) return;
    if (!steps[to]) errors.push(`${where} leads to "${to}", which is not a step (the steps are: ${top.join(", ")}; "${END}" ends the flow)`);
    else if (groups[to]) errors.push(`${where} leads to "${to}", a branch of the parallel step "${groups[to]}": lead to "${groups[to]}" instead`);
  };

  if (ids.length === 0) errors.push('the flow has no steps: "steps" is an object of step id → step');
  if (ids.includes(END)) errors.push(`"${END}" is the end of the flow: no step can have that id`);
  if (!flow.start) errors.push('the flow has no "start": the id of its first step');
  else if (!steps[flow.start]) errors.push(`"start" is "${flow.start}", which is not a step`);
  else if (groups[flow.start]) errors.push(`"start" is "${flow.start}", a branch of the parallel step "${groups[flow.start]}": start at "${groups[flow.start]}"`);

  for (const [id, step] of Object.entries(steps)) {
    if (!NAME.test(id)) errors.push(`step id "${id}": use lower-case letters, digits and dashes, starting with a letter`);
    if (!isObject(step)) {
      errors.push(`step "${id}" is not an object`);
      continue;
    }
    const kinds = kindsOf(step);
    if (kinds.length !== 1) errors.push(`step "${id}" needs exactly one of "agent": "<subagent type>", "human": true, "parallel": [<steps>], "each": "<step>", "command": "<command>", "wait": "<command>", "skill": "<skill>" or "flow": "<flow file>"${kinds.length > 1 ? ` (it has ${kinds.join(" and ")})` : ""}`);
    const kind = kinds[0];
    if (!["parallel", "flow", "command", "wait"].includes(kind) && !filled(step.task)) errors.push(`step "${id}" has no "task": what is done, or what the user is asked`);
    if (kind === "each") {
      if (!filled(step.agent)) errors.push(`step "${id}" runs one agent for each item: it needs "agent": "<subagent type>"`);
      if (!steps[step.each]) errors.push(`step "${id}" works through the list of "${step.each}", which is not a step`);
      if (step.max !== undefined && (!Number.isInteger(step.max) || step.max < 1)) errors.push(`step "${id}": "max" is how many items it takes at most, a whole number from 1`);
    } else if (step.max !== undefined) errors.push(`step "${id}": "max" belongs to an "each" step`);
    for (const key of ["every", "timeout"]) {
      if (step[key] === undefined) continue;
      if (kind !== "wait" && !(key === "timeout" && kind === "command")) errors.push(`step "${id}": "${key}" belongs to a "wait" step${key === "timeout" ? ' or a "command" step' : ""}`);
      else if (typeof step[key] !== "number" || !(step[key] > 0)) errors.push(`step "${id}": "${key}" is a number of minutes above 0`);
    }
    if (step.vote !== undefined) {
      if (kind !== "parallel" && kind !== "each") errors.push(`step "${id}": "vote" belongs to a step done by several agents ("parallel" or "each")`);
      else if (!["worst", "majority", "unanimous"].includes(step.vote)) errors.push(`step "${id}": "vote" is "worst" (the first outcome listed that any agent wrote, the default), "majority" or "unanimous"`);
    }
    if (step.stage !== undefined && !filled(step.stage)) errors.push(`step "${id}": "stage" is the name of the stage the step belongs to`);
    if (step.plan !== undefined && kind !== "skill") errors.push(`step "${id}": "plan" belongs to a "skill" step that runs loop-engineering`);
    for (const read of step.reads ?? []) if (!steps[read]) errors.push(`step "${id}" reads "${read}", which is not a step`);
    if (step.verify !== undefined) {
      if (kind === "human" || kind === "flow") errors.push(`step "${id}": "verify" checks the work of an agent or a skill, not of ${kind === "human" ? "the user" : "another flow: put it on that flow's steps"}`);
      else if (!filled(step.verify) && !(Array.isArray(step.verify) && step.verify.length > 0 && step.verify.every(filled))) errors.push(`step "${id}": "verify" is a command, or a list of commands, that fails when the work is not right`);
    }
    if (step.worktree !== undefined) {
      if (typeof step.worktree !== "boolean") errors.push(`step "${id}": "worktree" is true or false`);
      else if (step.worktree && kind !== "agent" && kind !== "each") errors.push(`step "${id}": "worktree" belongs to a step done by an agent: it gives that agent its own copy of the repository`);
    }
    errors.push(...runErrors(id, step, kind, steps));

    if (groups[id]) {
      // A branch only does its task: where the flow goes is said by its parallel step.
      if (kind && kind !== "agent") errors.push(`step "${id}" is a branch of the parallel step "${groups[id]}": a branch is done by an agent`);
      if (step.next !== undefined || step.outcomes !== undefined) errors.push(`step "${id}" is a branch of the parallel step "${groups[id]}": it has no "next" or "outcomes" of its own, "${groups[id]}" says where the flow goes`);
      if (Object.values(steps).filter((s) => Array.isArray(s?.parallel) && s.parallel.includes(id)).length > 1) errors.push(`step "${id}" is a branch of two parallel steps: a branch belongs to one`);
      continue;
    }
    if (kind === "parallel") {
      if (step.parallel.length < 2) errors.push(`parallel step "${id}" needs at least two branches in "parallel"`);
      for (const branch of step.parallel) {
        if (!steps[branch]) errors.push(`parallel step "${id}" lists "${branch}", which is not a step`);
        else if (branch === id) errors.push(`parallel step "${id}" lists itself`);
      }
      if (new Set(step.parallel).size !== step.parallel.length) errors.push(`parallel step "${id}" lists a branch twice`);
    }
    if ((step.next === undefined) === (step.outcomes === undefined)) errors.push(`step "${id}" needs exactly one of "next": "<step>" or "outcomes": { "<outcome>": "<step>" }`);
    const outcomes = outcomesOf(step);
    if (step.outcomes !== undefined && Object.keys(outcomes).length === 0) errors.push(`step "${id}" has empty "outcomes"`);
    for (const [outcome, to] of Object.entries(outcomes)) {
      if (!NAME.test(outcome)) errors.push(`step "${id}", outcome "${outcome}": use lower-case letters, digits and dashes`);
      target(to, `step "${id}", outcome "${outcome}",`);
    }
    for (const [of, names] of [["command", ["pass", "fail"]], ["wait", ["ready", "timeout"]]]) {
      const odd = kind === of && step.outcomes !== undefined ? Object.keys(outcomes).filter((o) => !names.includes(o)) : [];
      if (odd.length > 0) errors.push(`step "${id}" is a "${of}" step: its outcomes can be "${names[0]}" and "${names[1]}", not ${odd.map((o) => `"${o}"`).join(", ")}`);
    }
    if (kind === "skill" && step.plan !== undefined && step.outcomes !== undefined) {
      const odd = Object.keys(outcomes).filter((o) => o !== "passed" && o !== "open");
      if (odd.length > 0) errors.push(`step "${id}" runs a loop-engineering plan: its outcomes can be "passed" and "open", not ${odd.map((o) => `"${o}"`).join(", ")}`);
    }
  }

  if (flow.rules !== undefined && !listed(flow.rules)) errors.push('"rules" is a sentence, or a list of sentences, every agent of the flow is told');
  if (flow.verify !== undefined && !listed(flow.verify)) errors.push('"verify" on the flow is a command, or a list of commands, run for every agent that works in a worktree');
  if (flow.notify !== undefined && !filled(flow.notify)) errors.push('"notify" is a command the flow runs when it stops to ask the user');
  const loops = Object.entries(loopsOf(flow));
  for (const [id, loop] of loops) {
    if (!isObject(loop)) {
      errors.push(`loop "${id}" is not an object`);
      continue;
    }
    const members = Array.isArray(loop.steps) ? loop.steps : [];
    if (members.length === 0) errors.push(`loop "${id}" has no "steps"`);
    for (const step of members) {
      if (!steps[step]) errors.push(`loop "${id}" lists "${step}", which is not a step`);
      else if (groups[step]) errors.push(`loop "${id}" lists "${step}", a branch of the parallel step "${groups[step]}": list "${groups[step]}" instead`);
    }
    if (!Number.isInteger(loop.rounds) || loop.rounds < 1) errors.push(`loop "${id}" needs "rounds": how many times it may run, a whole number from 1`);
    if (typeof loop.then !== "string") errors.push(`loop "${id}" needs "then": where the flow goes when the rounds are used up`);
    else {
      target(loop.then, `loop "${id}", when its rounds are used up,`);
      if (members.includes(loop.then)) errors.push(`loop "${id}": "then" is "${loop.then}", a step of the loop itself. It must lead out of the loop`);
    }
  }
  // Two loops are apart, or one is inside the other.
  for (let a = 0; a < loops.length; a++) {
    for (let b = a + 1; b < loops.length; b++) {
      const [one, two] = [loops[a], loops[b]].map(([, loop]) => new Set(Array.isArray(loop?.steps) ? loop.steps : []));
      const shared = [...one].filter((step) => two.has(step)).length;
      if (shared === 0) continue;
      if (shared === one.size && shared === two.size) errors.push(`loops "${loops[a][0]}" and "${loops[b][0]}" hold the same steps: keep one`);
      else if (shared !== one.size && shared !== two.size) errors.push(`loops "${loops[a][0]}" and "${loops[b][0]}" cross: two loops are apart, or one holds every step of the other`);
    }
  }
  if (errors.length > 0) return { errors: [...new Set(errors)], warnings };

  const arrows = arrowsOf(flow);
  for (const [id, loop] of loops) {
    if (!arrows.some((a) => a.kind === "repeat" && a.loop === id)) warnings.push(`loop "${id}" never repeats: no step in it leads back to its first step, "${loop.steps[0]}"`);
  }

  // Everything can be reached, and the end can be reached.
  const seen = new Set([flow.start]);
  const queue = [flow.start];
  while (queue.length > 0) {
    const at = queue.pop();
    for (const a of arrows) if (a.from === at && !seen.has(a.to)) seen.add(a.to), queue.push(a.to);
  }
  for (const id of top) if (!seen.has(id)) warnings.push(`step "${id}" is never reached from "${flow.start}"`);
  if (!seen.has(END)) errors.push(`the flow never ends: no step leads to "${END}"`);

  // A circle with no limit: one that no loop counts and where the user is never asked.
  const free = arrows.filter((a) => (a.kind === "go" || (a.kind === "limit" && !a.repeat)) && a.to !== END && steps[a.from].human !== true);
  const colour = {};
  const trail = [];
  const visit = (id) => {
    colour[id] = 1;
    trail.push(id);
    for (const a of free) {
      if (a.from !== id) continue;
      if (colour[a.to] === 1) {
        const circle = [...trail.slice(trail.indexOf(a.to)), a.to].join(" → ");
        errors.push(`these steps can repeat without end: ${circle}. Put them in a loop with "rounds", whose first step is the one they go back to, or put a human step among them`);
      } else if (!colour[a.to]) visit(a.to);
    }
    trail.pop();
    colour[id] = 2;
  };
  for (const id of top) if (!colour[id]) visit(id);
  return { errors: [...new Set(errors)], warnings };
}

/** Who does a step, in a few words. */
function doer(step) {
  const kind = kindOf(step);
  if (kind === "human") return "the user";
  if (kind === "agent" && step.run !== undefined) return `${paneWords(step.run, step.agent)}${step.worktree === true ? ", in its own worktree" : ""}`;
  if (kind === "agent") return `agent ${step.agent}${step.model ? ` (${step.model})` : ""}${step.worktree === true ? ", in its own worktree" : ""}`;
  if (kind === "parallel") return `${step.parallel.length} agents at once${step.vote && step.vote !== "worst" ? `, ${step.vote} vote` : ""}`;
  if (kind === "each" && step.run !== undefined) return `one ${paneWords(step.run, step.agent)} for each item of "${step.each}", at most ${step.max ?? 10}${step.worktree === true ? ", each in its own worktree" : ""}${step.vote && step.vote !== "worst" ? `, ${step.vote} vote` : ""}`;
  if (kind === "each") return `one agent ${step.agent} for each item of "${step.each}", at most ${step.max ?? 10}${step.worktree === true ? ", each in its own worktree" : ""}${step.vote && step.vote !== "worst" ? `, ${step.vote} vote` : ""}`;
  if (kind === "command") return `the command \`${step.command}\``;
  if (kind === "wait") return `waits for \`${step.wait}\`, checked every ${step.every ?? 2} min, at most ${step.timeout ?? 60} min`;
  if (kind === "skill") return `the orchestrator, with the skill ${step.skill}${step.plan ? ` on ${step.plan}` : ""}`;
  return `the flow ${step.flow}`;
}

/** The flow as lines of text. */
function describe(flow) {
  const groups = groupOfSteps(flow);
  const lines = [`${flow.name ?? "Flow"}${flow.goal ? `: ${flow.goal}` : ""}`, `Starts at: ${flow.start}`];
  for (const rule of rulesOf(flow)) lines.push(`Rule: ${rule}`);
  if (checksOf(flow).length > 0) lines.push(`Every agent in a worktree is checked by: ${checksOf(flow).join("; ")}`);
  lines.push("");
  for (const [id, step] of Object.entries(stepsOf(flow))) {
    if (groups[id]) continue;
    const around = loopsAround(flow, id);
    lines.push(`${id}  [${doer(step)}]${filled(step.stage) ? `  stage ${step.stage}` : ""}${around.length > 0 ? `  in loop ${around.map((l) => `"${l}"`).join(", inside ")}` : ""}`);
    for (const branch of step.parallel ?? []) lines.push(`    at once: ${branch}  [${doer(flow.steps[branch])}]${checksOf(flow.steps[branch]).length > 0 ? `  checked by: ${checksOf(flow.steps[branch]).join("; ")}` : ""}`);
    if (checksOf(step).length > 0) lines.push(`    checked by: ${checksOf(step).join("; ")}`);
    for (const [outcome, to] of Object.entries(outcomesOf(step))) lines.push(`    ${outcome} → ${to}`);
  }
  for (const [id, loop] of Object.entries(loopsOf(flow))) {
    lines.push("", `loop "${id}": ${loop.steps.join(", ")}. At most ${loop.rounds} round${loop.rounds === 1 ? "" : "s"}, then → ${loop.then}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------- the run

const runDir = (file) => `${file.replace(/\.(md|markdown|json)$/i, "")}.run`;
const stateFile = (file) => path.join(runDir(file), "state.json");
const now = () => new Date().toISOString();
const command = (file) => {
  const near = path.relative(process.cwd(), SELF);
  return `node ${near.startsWith("..") ? SELF : near} ${file}`;
};

const notesFile = (file) => `${file.replace(/\.(md|markdown|json)$/i, "")}.notes.json`;

/**
 * A part of the flow the user pointed at in the page, as the flow has it now: the steps (a loop
 * brings its steps), the loops that are whole inside it, and the arrows that come in and go out.
 */
function partOf(flow, picked) {
  const steps = stepsOf(flow), loops = loopsOf(flow), groups = groupOfSteps(flow);
  const asked = [...new Set([...(picked.steps ?? []), ...(picked.loops ?? []).flatMap((id) => loops[id]?.steps ?? [])])];
  const here = asked.filter((id) => steps[id]);
  const inside = new Set(here.flatMap((id) => [id, ...(steps[id].parallel ?? [])]));
  const whole = Object.keys(loops).filter((id) => Array.isArray(loops[id].steps) && loops[id].steps.length > 0 && loops[id].steps.every((s) => inside.has(s)));
  const arrows = arrowsOf(flow).filter((a) => a.kind !== "limit").map(({ from, outcome, to }) => ({ from, outcome, to }));
  for (const [id, loop] of Object.entries(loops)) if (filled(loop.then)) arrows.push({ loop: id, rounds: loop.rounds, to: loop.then });
  const from = (a) => (a.loop ? whole.includes(a.loop) : inside.has(a.from));
  const arrow = picked.arrow && arrows.find((a) => (picked.arrow.loop ? a.loop === picked.arrow.loop : a.from === picked.arrow.from && a.outcome === picked.arrow.outcome));
  return {
    steps: here.filter((id) => !(groups[id] && here.includes(groups[id]))),
    loops: whole,
    arrow: arrow ?? null,
    gone: [...asked.filter((id) => !steps[id]), ...(picked.loops ?? []).filter((id) => !loops[id]), ...(picked.arrow && !arrow ? ["the arrow it pointed at"] : [])],
    in: arrows.filter((a) => !from(a) && inside.has(a.to)),
    out: arrows.filter((a) => from(a) && !inside.has(a.to)),
  };
}

/** The notes the user left in the page, each with its part of the flow. */
function notesOf(file, flow) {
  const at = notesFile(file);
  if (!fs.existsSync(at)) return null;
  const sent = JSON.parse(fs.readFileSync(at, "utf8"));
  return { file, at: sent.at, changed: fs.statSync(file).mtime.toISOString() > sent.at, notes: (sent.notes ?? []).map((note) => ({ text: note.text ?? "", ...partOf(flow, note) })) };
}

const arrowText = (a) => (a.loop ? `loop "${a.loop}", after ${a.rounds} round${a.rounds === 1 ? "" : "s"} → ${a.to}` : `${a.from} —${a.outcome}→ ${a.to}`);

function describeNotes(flow, sent) {
  const steps = stepsOf(flow);
  const one = (id) => {
    const step = steps[id];
    const around = loopsAround(flow, id);
    const lines = [`${id}  [${doer(step)}]${around.length > 0 ? `  in loop ${around.map((l) => `"${l}"`).join(", inside ")}` : ""}`];
    if (filled(step.task)) lines.push(`    task: ${step.task}`);
    if (Array.isArray(step.reads) && step.reads.length > 0) lines.push(`    reads: ${step.reads.join(", ")}`);
    for (const branch of step.parallel ?? []) if (steps[branch]) lines.push(`    at once: ${branch}  [${doer(steps[branch])}]${filled(steps[branch].task) ? `: ${steps[branch].task}` : ""}`);
    for (const [outcome, to] of Object.entries(outcomesOf(step))) lines.push(`    ${outcome} → ${to}`);
    return lines;
  };
  const minutes = Math.round((Date.now() - Date.parse(sent.at)) / 60000);
  const count = sent.notes.length;
  const lines = [`${count} note${count === 1 ? "" : "s"} from the page of ${sent.file}, sent ${minutes < 1 ? "just now" : minutes < 120 ? `${minutes} min ago` : `at ${sent.at}`}.${sent.changed ? " The flow file has changed since then." : ""}`];
  sent.notes.forEach((note, i) => {
    const about = [note.steps.length > 0 ? `step${note.steps.length === 1 ? "" : "s"} ${note.steps.join(", ")}` : "", note.loops.length > 0 ? `loop${note.loops.length === 1 ? "" : "s"} ${note.loops.join(", ")}` : "", note.arrow ? `the arrow ${arrowText(note.arrow)}` : ""].filter(Boolean).join("; ");
    const part = [];
    for (const id of note.steps) part.push(...one(id));
    for (const id of note.loops) part.push(`loop "${id}": ${flow.loops[id].steps.join(", ")}. At most ${flow.loops[id].rounds} round${flow.loops[id].rounds === 1 ? "" : "s"}, then → ${flow.loops[id].then}`);
    if (note.steps.length > 0) part.push(`comes in from: ${note.in.map(arrowText).join("; ") || "nothing"}${note.steps.includes(flow.start) ? " (the flow starts here)" : ""}`, `goes out to: ${note.out.map(arrowText).join("; ") || "nothing"}`);
    lines.push("", `${i + 1}. ${note.text ? `"${note.text}"` : "(no words: the user only points at this part)"}`, `   About: ${about || (note.gone.length > 0 ? "a part the flow no longer has" : "the whole flow")}${note.gone.length > 0 ? `. No longer in the flow: ${note.gone.join(", ")}` : ""}`, ...part.map((l) => `     ${l}`));
  });
  return lines.join("\n");
}

// ---------------------------------------------------------------- designing: the session and the versions

const designFile = (file) => `${file.replace(/\.(md|markdown|json)$/i, "")}.design.json`;
const versionsDir = (file) => `${file.replace(/\.(md|markdown|json)$/i, "")}.versions`;
const sameFlow = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function readDesign(file) {
  try {
    return JSON.parse(fs.readFileSync(designFile(file), "utf8"));
  } catch {
    return null;
  }
}
function writeDesign(file, design) {
  const at = designFile(file);
  fs.mkdirSync(path.dirname(path.resolve(at)), { recursive: true });
  fs.writeFileSync(`${at}.tmp`, `${JSON.stringify(design, null, 2)}\n`);
  fs.renameSync(`${at}.tmp`, at);
}
const newDesign = () => ({ started: now(), session: SESSION, current: null, events: [], read: 0 });

/** The recorded versions of a flow, the oldest first: { n, at, by, note, flow }. */
function versionsOf(file) {
  const dir = versionsDir(file);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => /^\d+\.json$/.test(name)).sort().map((name) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
    } catch {
      return null;
    }
  }).filter(Boolean);
}

/** Records the flow as the next version, by "agent" or "you" (the user, in the page). */
function addVersion(file, flow, by, note) {
  const design = readDesign(file) ?? newDesign();
  const n = Math.max(0, ...versionsOf(file).map((v) => v.n)) + 1;
  fs.mkdirSync(versionsDir(file), { recursive: true });
  fs.writeFileSync(path.join(versionsDir(file), `${String(n).padStart(3, "0")}.json`), `${JSON.stringify({ n, at: now(), by, note, from: design.current, flow }, null, 2)}\n`);
  const from = design.current;
  design.current = n;
  if (by === "you") design.events.push({ at: now(), type: "edited", n, from });
  writeDesign(file, design);
  return n;
}

/** Puts a version back in the flow file. The versions after it stay. */
function restoreVersion(file, n, by) {
  const version = versionsOf(file).find((v) => v.n === n);
  if (!version) refuse(`the flow has no version ${n}. Its versions: ${versionsOf(file).map((v) => v.n).join(", ") || "none"}`);
  const design = readDesign(file) ?? newDesign();
  writeFlow(file, version.flow);
  if (by === "you" && design.current !== n) design.events.push({ at: now(), type: "back", n, from: design.current, note: version.note });
  design.current = n;
  writeDesign(file, design);
  return version;
}

/** What the page shows of the design: the versions, the one the file holds, and whether it is ready. */
function designView(file, flow) {
  const design = readDesign(file);
  if (!design) return null;
  const versions = versionsOf(file);
  const now = versions.find((v) => v.n === design.current);
  return { current: design.current, ready: Boolean(now && flow && sameFlow(now.flow, flow)), versions: versions.map(({ n, at, by, note }) => ({ n, at, by, note })) };
}

/** What the user did in the page that the session has not been told yet, as lines. Marks it as told. */
function pageNews(file) {
  const design = readDesign(file);
  if (!design) return [];
  const next = Math.max(0, ...versionsOf(file).map((v) => v.n)) + 1;
  const out = design.events.slice(design.read ?? 0).map((e) =>
    e.type === "back"
      ? `In the page the user went back to version ${e.n}${e.note ? ` ("${e.note}")` : ""}${e.from ? `, from version ${e.from}` : ""}: the flow file holds version ${e.n} again. Go on from it. The later versions are kept, and the next one you record is ${next}.`
      : `In the page the user changed the flow by hand and saved it${e.n ? ` as version ${e.n}` : ""}. Read the flow file again before you change it.`,
  );
  const notes = notesFile(file);
  if (fs.existsSync(notes)) {
    const sent = JSON.parse(fs.readFileSync(notes, "utf8"));
    if (sent.at && sent.at > (design.notesRead ?? "")) {
      out.push(`In the page the user left ${sent.notes?.length ?? 0} note${sent.notes?.length === 1 ? "" : "s"} on the flow: read ${sent.notes?.length === 1 ? "it" : "them"} with \`${command(file)} notes\` and do what ${sent.notes?.length === 1 ? "it asks" : "they ask"}.`);
      design.notesRead = sent.at;
    }
  }
  if (out.length > 0) {
    design.read = design.events.length;
    writeDesign(file, design);
  }
  return out;
}

/** Runs a line of Node and says whether it ended well: a way to ask the network without waiting in this process. */
const probe = (code, ...argv) => spawnSync(process.execPath, ["-e", code, ...argv], { timeout: 4000 }).status === 0;
// ---------------------------------------------------------------- the hub: one page server for every flow

const STATE_DIR = path.join(process.env.XDG_STATE_HOME ?? path.join(os.homedir(), ".local", "state"), "loop-flows");
const hubFile = path.join(STATE_DIR, "hub.json");
const STAMP = String(Math.round(fs.statSync(SELF).mtimeMs));   // which script a running hub was started from
const plainName = (text) => text.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "flow";
function readHub() {
  try {
    const hub = JSON.parse(fs.readFileSync(hubFile, "utf8"));
    return hub && typeof hub === "object" && hub.flows && typeof hub.flows === "object" ? hub : { ...hub, flows: {} };
  } catch {
    return { flows: {} };
  }
}
function writeHub(hub) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(`${hubFile}.${process.pid}.tmp`, `${JSON.stringify(hub, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(`${hubFile}.${process.pid}.tmp`, hubFile);
}
/** The flow's place in the hub. Its id, "<project folder>/<flow file's name>", is its address there. */
function register(file, more = {}) {
  const hub = readHub();
  const whole = path.resolve(file);
  let id = Object.keys(hub.flows).find((known) => hub.flows[known].path === whole);
  if (!id) {
    const base = `${plainName(path.basename(process.cwd()))}/${plainName(path.basename(file).replace(/\.(md|markdown|json)$/i, ""))}`;
    id = base;
    for (let n = 2; hub.flows[id]; n++) id = `${base}-${n}`;
  }
  hub.flows[id] = { ...hub.flows[id], path: whole, cwd: process.cwd(), file, seen: now(), ...more };
  writeHub(hub);
  return id;
}
const flowUrl = (port, id) => `http://127.0.0.1:${port}/f/${id}/`;
/** 0: the hub of this script answers on the port. 3: a hub started from an older script. 4: this hub, and the flow's page is open. Else: no hub. */
const askHub = (port, id = "") => spawnSync(process.execPath, ["-e", "fetch(`http://127.0.0.1:${process.argv[1]}/api/hub?id=${encodeURIComponent(process.argv[3])}`).then((r) => r.json()).then((j) => process.exit(j.hub !== true ? 1 : j.stamp !== process.argv[2] ? 3 : j.watched ? 4 : 0)).catch(() => process.exit(1))", String(port), STAMP, id], { timeout: 4000 }).status;
const wait = (ms) => spawnSync(process.execPath, ["-e", `setTimeout(() => {}, ${ms})`]);
/** The hub's port, with the hub running there: started when there is none, started again when the script changed. */
function ensureHub(wanted) {
  const hub = readHub();
  let port = hub.port ?? Number(wanted ?? process.env.LOOP_FLOWS_PORT ?? 4748);
  if (!Number.isInteger(port) || port < 1 || port > 65000) usage("--port needs a port number");
  const there = askHub(port);
  if (there === 0 || there === 4) return port;
  if (there === 3) {
    probe("fetch(`http://127.0.0.1:${process.argv[1]}/api/quit`, { method: 'POST', headers: { 'x-loop-flow': process.argv[2], 'content-type': 'application/json' }, body: '{}' }).then(() => process.exit(0)).catch(() => process.exit(1))", String(port), String(hub.key ?? ""));
    for (let tries = 0; tries < 20 && !free(port); tries++) wait(150);
  }
  for (let tries = 0; !free(port); port++) if (++tries > 60) refuse(`no free port from ${port - tries + 1} on: name one with --port`);
  spawn(process.execPath, [SELF, "hub", "--port", String(port)], { detached: true, stdio: "ignore" }).unref();
  for (let tries = 0; tries < 30 && askHub(port) !== 0; tries++) wait(150);
  if (askHub(port) !== 0) refuse(`the page server did not start on port ${port}. Start it by hand to see why: node ${SELF} hub --port ${port}`);
  return port;
}
const openInBrowser = (url) => spawn(process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open", [url], { stdio: "ignore", detached: true }).on("error", () => {}).unref();

const free = (port) => probe("require('node:net').createServer().once('error', () => process.exit(1)).listen(Number(process.argv[1]), '127.0.0.1', function () { this.close(() => process.exit(0)); })", String(port));

function readState(file) {
  const at = stateFile(file);
  return fs.existsSync(at) ? JSON.parse(fs.readFileSync(at, "utf8")) : null;
}

function writeState(file, state) {
  fs.mkdirSync(runDir(file), { recursive: true });
  const at = stateFile(file);
  fs.writeFileSync(`${at}.tmp`, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(`${at}.tmp`, at);
}

/** The run of a flow that is under way, or a refusal. */
function running(file) {
  const state = readState(file);
  if (!state) refuse(`this flow has no run yet. Begin one: ${command(file)} start`);
  if (state.ended) refuse(`this run has ended (${state.ended.reason}). To run the flow again: ${command(file)} start --new`);
  return state;
}

// ---------------------------------------------------------------- one session at a time

const SESSION = process.env.CLAUDE_CODE_SESSION_ID ?? process.env.CURSOR_CONVERSATION_ID ?? null;
// The runs each session holds, for the hook that guards the launch of a step's agent.
const sessionFile = (session) => path.join(process.env.XDG_STATE_HOME ?? path.join(os.homedir(), ".local", "state"), "loop-flows", "sessions", `${session.replace(/[^\w.-]/g, "_")}.json`);

/** Adds a flow to the runs a session holds, or takes it away. Never stops a command. */
function held(session, file, holds, key = "flows") {
  if (!session) return;
  try {
    const at = sessionFile(session);
    const all = fs.existsSync(at) ? JSON.parse(fs.readFileSync(at, "utf8")) : {};
    all[key] = [...new Set([...(all[key] ?? []).filter((f) => f !== path.resolve(file)), ...(holds ? [path.resolve(file)] : [])])];
    if ((all.flows ?? []).length + (all.designs ?? []).length === 0) return fs.rmSync(at, { force: true });
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.writeFileSync(at, `${JSON.stringify(all, null, 2)}\n`);
  } catch {
    // the guard then lets the launch go on
  }
}

/** The calling session holds the run from now on, or the command is refused. */
function hold(file, state, takeOver = false) {
  const holder = state.lock?.session ?? state.session ?? null;
  if (holder && SESSION && holder !== SESSION && !takeOver) {
    refuse(`this run is held by another session (${holder}, which last moved it at ${state.lock?.updated ?? state.started}). Two sessions that move one run launch the same agents twice. Ask the user; with their ok: ${command(file)} lock --take-over`);
  }
  if (holder && SESSION && holder !== SESSION) held(holder, file, false);
  state.lock = { session: SESSION ?? holder, updated: now() };
  held(state.lock.session, file, true);
}

// ---------------------------------------------------------------- worktrees and checks

function git(cwd, ...args) {
  const run = spawnSync("git", args, { cwd, encoding: "utf8" });
  return { ok: run.status === 0, out: (run.stdout ?? "").trim(), err: (run.stderr ?? "").trim() || (run.error ? run.error.message : "") };
}
function mustGit(cwd, ...args) {
  const run = git(cwd, ...args);
  if (!run.ok) refuse(`git ${args.join(" ")} failed in ${cwd}: ${run.err || run.out}`);
  return run.out;
}

function addWorktree(root, branch, at, base) {
  if (fs.existsSync(at)) return; // made by this command before it was refused
  fs.mkdirSync(path.dirname(at), { recursive: true });
  const has = git(root, "rev-parse", "-q", "--verify", `refs/heads/${branch}`).ok;
  mustGit(root, "worktree", "add", ...(has ? [at, branch] : ["-b", branch, at, base]));
}

/**
 * Where the run gathers the work of its worktree steps: a branch from the commit the repository
 * is at, in a worktree of its own. Made at the first such step. The user's branch is not touched.
 */
function gathering(file, state) {
  if (state.git) return state.git;
  const top = git(process.cwd(), "rev-parse", "--show-toplevel");
  const head = top.ok ? git(top.out, "rev-parse", "HEAD") : top;
  if (!head.ok) refuse(`a step of this flow works in its own worktree, and ${process.cwd()} is not in a git repository with a commit. Run the flow from the repository its agents change, or take "worktree" off its steps`);
  const name = path.basename(file).replace(/\.(md|markdown|json)$/i, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "flow";
  const slug = `${name}-${state.started.replace(/\D/g, "").slice(2, 12)}`;
  const dir = path.join(`${top.out}-worktrees`, `flow-${slug}`);
  const made = { root: top.out, start: head.out, slug, dir, branch: `flow/${slug}/run`, worktree: path.join(dir, "run") };
  addWorktree(made.root, made.branch, made.worktree, made.start);
  state.git = made;
  return made;
}

/** A worktree and branch for one agent, from where the run's branch is now. */
function ownWorktree(file, state, name) {
  const all = gathering(file, state);
  const made = { path: path.join(all.dir, name), branch: `flow/${all.slug}/${name}`, base: mustGit(all.worktree, "rev-parse", "HEAD") };
  addWorktree(all.root, made.branch, made.path, made.base);
  return made;
}

/** Refuses while an agent's worktree holds work that is not committed. */
function settled(id, own) {
  if (!fs.existsSync(own.path)) return;
  const dirty = mustGit(own.path, "status", "--porcelain");
  if (dirty) refuse(`step "${id}" left work that is not committed in ${own.path}:\n${dirty.split("\n").slice(0, 12).map((l) => `  ${l}`).join("\n")}\nResume its agent and have it commit its work there (and delete what is not part of it), then run \`done\` again`);
}

/** Runs a step's checks: a command that fails refuses the step. */
function verify(id, commands, cwd) {
  for (const one of commands) {
    const run = spawnSync(one, { cwd, shell: true, encoding: "utf8", timeout: 15 * 60 * 1000, maxBuffer: 64 * 1024 * 1024 });
    if (run.status === 0) {
      console.log(`Check passed for "${id}": ${one}`);
      continue;
    }
    const said = `${run.stdout ?? ""}${run.stderr ?? ""}`.trim().split("\n").slice(-40).join("\n");
    const why = run.error?.code === "ETIMEDOUT" ? "ran for more than 15 minutes" : run.error ? `could not run: ${run.error.message}` : `ended with code ${run.status}`;
    refuse(`the check of step "${id}" ${why}, in ${cwd}:\n  $ ${one}\n${said}\n\nThe step is not done. Resume its agent with this output and have it repair its work, then run \`done\` again. A check that is itself wrong is corrected in the flow file, with the user's ok`);
  }
}

/** Merges an agent's branch into the run's branch, then removes the agent's worktree. */
function gather(state, id, own) {
  const all = state.git;
  const there = git(all.root, "rev-parse", "-q", "--verify", `refs/heads/${own.branch}`).ok;
  if (there && !git(all.worktree, "merge-base", "--is-ancestor", own.branch, "HEAD").ok) {
    const dirty = mustGit(all.worktree, "status", "--porcelain");
    if (dirty) refuse(`${all.worktree} gathers the work of this run and has changes that are not committed. Commit or discard them there, then run \`done\` again`);
    const merge = git(all.worktree, "merge", "--no-ff", "--no-edit", "-m", `Step ${id}`, own.branch);
    if (!merge.ok) {
      const both = git(all.worktree, "diff", "--name-only", "--diff-filter=U").out;
      git(all.worktree, "merge", "--abort");
      refuse(`the work of step "${id}" (branch ${own.branch}) does not merge into the run's branch ${all.branch}${both ? `: both changed ${both.split("\n").join(", ")}` : `: ${merge.err || merge.out}`}. Tell the user. To settle it: in ${all.worktree} run \`git merge ${own.branch}\`, resolve the conflicts and commit, then run \`done\` again`);
    }
  }
  // The agent's own copy has served; what git will not remove stays where it is.
  if (fs.existsSync(own.path)) git(all.root, "worktree", "remove", own.path);
  git(all.worktree, "branch", "-d", own.branch);
}

const ITEMS = /```json items[^\n]*\n([\s\S]*?)\n```/;
const itemText = (item) => (typeof item === "string" ? item : JSON.stringify(item));

/** The list a step left for an "each" step: the `json items` block of its last result. */
function itemsOf(state, from) {
  for (const result of lastOf(state, from)) {
    if (!fs.existsSync(result)) continue;
    const block = fs.readFileSync(result, "utf8").match(ITEMS);
    if (!block) continue;
    try {
      const list = JSON.parse(block[1]);
      if (Array.isArray(list)) return list;
    } catch {
      // not a list: the same as none
    }
  }
  return null;
}

/** The agents of an "each" step: one for each item, up to the step's "max". */
function itemBranches(file, flow, state, id, n, own) {
  const step = flow.steps[id];
  const items = itemsOf(state, step.each);
  if (items === null) return { missing: true, branches: [] };
  const max = step.max ?? 10;
  const nn = String(n).padStart(2, "0");
  const branches = items.slice(0, max).map((item, i) => {
    const text = itemText(item);
    const task = step.task.includes("{item}") ? step.task.replaceAll("{item}", text) : `${step.task}\n  Your item: ${text}`;
    return { step: `${id}#${i + 1}`, of: id, item: text, task, file: path.join(runDir(file), `${nn}-${id}.${i + 1}.md`), ...own(id, `${id}.${i + 1}`) };
  });
  return { branches, ...(items.length > max ? { left: items.slice(max).map(itemText) } : {}) };
}

/** Tells the user the flow waits for them, with the flow's own "notify" command. */
function notify(file, flow, id, step) {
  if (!filled(flow.notify)) return {};
  const run = spawnSync(flow.notify, { shell: true, encoding: "utf8", timeout: 20000, env: { ...process.env, FLOW_NAME: flow.name ?? path.basename(file), FLOW_FILE: path.resolve(file), FLOW_STEP: id, FLOW_QUESTION: step.task ?? "" } });
  return { notified: run.status === 0, ...(run.status === 0 ? {} : { notify_error: (`${run.stderr ?? ""}`.trim() || run.error?.message || `code ${run.status}`).slice(0, 300) }) };
}

/** The outcomes an agent of the step can write: `split` and `empty` are the flow's own to give. */
const writable = (step, allowed) => allowed.filter((o) => !(o === "split" && (step.vote === "majority" || step.vote === "unanimous")) && !(o === "empty" && kindOf(step) === "each"));

/** The outcome of a step done by several agents, from the outcomes they wrote. */
function voted(step, allowed, wrote) {
  if (wrote.length === 0) return allowed.includes("empty") ? "empty" : allowed.at(-1);
  const worst = allowed.find((o) => wrote.includes(o));
  const split = allowed.includes("split") ? "split" : worst;
  if (step.vote === "unanimous") return new Set(wrote).size === 1 ? wrote[0] : split;
  if (step.vote === "majority") {
    const count = (o) => wrote.filter((w) => w === o).length;
    const top = Math.max(...allowed.map(count));
    const winners = allowed.filter((o) => count(o) === top);
    return winners.length === 1 ? winners[0] : split;
  }
  return worst;
}

/** Makes `id` the step to do now. */
function enter(file, flow, state, id) {
  const n = state.runs.length + 1;
  const at = (name) => path.join(runDir(file), `${String(n).padStart(2, "0")}-${name}.md`);
  const own = (of, name) => (flow.steps[of]?.worktree === true && ["agent", "each"].includes(kindOf(flow.steps[of])) ? { worktree: ownWorktree(file, state, `${String(n).padStart(2, "0")}-${name}`) } : {});
  const loops = loopsAround(flow, id).map((loop) => ({ id: loop, round: state.rounds[loop] ?? 1, of: flow.loops[loop].rounds }));
  const step = flow.steps[id];
  state.current = {
    n,
    step: id,
    file: at(id),
    started: now(),
    ...(filled(step.stage) ? { stage: step.stage } : {}),
    ...(kindOf(step) === "agent" ? own(id, id) : {}),
    ...(kindOf(step) === "each" ? itemBranches(file, flow, state, id, n, own) : {}),
    ...(step.human === true ? notify(file, flow, id, step) : {}),
    ...(Array.isArray(step.parallel) ? { branches: step.parallel.map((branch) => ({ step: branch, file: at(`${id}.${branch}`), ...own(branch, `${id}.${branch}`) })) } : {}),
    ...(loops.length > 0 ? { loop: loops[0].id, round: loops[0].round, loops } : {}),
  };
}

/**
 * Where the flow goes from `from` when its step points at `to`: counts the rounds of the loops,
 * and takes a loop's way out when its rounds are used up, also through the loops around it.
 */
function move(flow, state, from, to) {
  const limits = [];
  while (to !== END) {
    const loop = repeated(flow, from, to);
    if (!loop || limits.some((l) => l.loop === loop)) break;
    const round = state.rounds[loop] ?? 1;
    if (round >= flow.loops[loop].rounds) {
      limits.push({ loop, rounds: flow.loops[loop].rounds });
      to = flow.loops[loop].then;
      continue;
    }
    state.rounds[loop] = round + 1;
    break;
  }
  // Coming into a loop from outside begins its rounds again.
  if (to !== END) for (const loop of loopsAround(flow, to)) if (!flow.loops[loop].steps.includes(from)) state.rounds[loop] = 1;
  return { to, limits };
}

/** The result files of the last time a step, or a branch of a parallel step, ran. */
function lastOf(state, id) {
  for (const run of state.runs.toReversed()) {
    if (run.step === id) return run.branches ? run.branches.map((b) => b.file) : [run.file];
    const branch = run.branches?.find((b) => b.step === id);
    if (branch) return [branch.file];
  }
  return [];
}

/** Where the loop of a loop-engineering plan keeps its state. */
function loopStateOf(plan) {
  return [`${plan}.loop`, `${plan.replace(/\.(md|markdown)$/i, "")}.loop`].map((dir) => path.join(dir, "state.json")).find((at) => fs.existsSync(at));
}

/**
 * What the orchestrator has to do now, as text. With `units`, the agents of the step that run in a
 * pane are also put in it, each with its prompt: `pane` hands them over.
 */
function brief(file, flow, state, units = null) {
  if (state.ended) return `The run has ended: ${state.ended.reason}.`;
  const { n, step: id, loops = [] } = state.current;
  const step = flow.steps[id];
  const kind = kindOf(step);
  const outcomes = Object.keys(outcomesOf(step));
  const choice = step.outcomes !== undefined;
  const where = loops.length > 0 ? ` (${loops.map((l) => `round ${l.round} of ${l.of} of loop "${l.id}"`).join(", inside ")})` : "";
  const flowCommand = command(file);
  const last = state.runs.at(-1);
  const before = (own, more = []) => [...new Set([...(last ? lastOf(state, last.step) : []), ...lastOf(state, own), ...more.flatMap((s) => lastOf(state, s))])];
  const firstLine = `The first line of that file must be \`Outcome: <${writable(step, outcomes).join(" | ")}>\`, then what was done and found.`;
  const lines = [`${state.current.stage ? `Stage ${state.current.stage}. ` : ""}Step ${n}: ${id}${where}`, ""];
  // The "each" steps that work through the list this step leaves.
  const feeds = (of) => Object.entries(flow.steps).filter(([, s]) => kindOf(s) === "each" && s.each === of).map(([name]) => name);
  const listFor = (of) => (feeds(of).length > 0 ? `End that file with the list the step "${feeds(of)[0]}" works through, one entry for each item: a fenced block that opens with \`\`\`json items and holds a JSON array of strings.` : null);
  const voteLine = (said) => (said.vote === "majority" ? `The step's outcome is the one most of them wrote${outcomes.includes("split") ? "; `split` when no outcome has more than the others" : ""}.` : said.vote === "unanimous" ? `The step's outcome is theirs when they all wrote the same one${outcomes.includes("split") ? ", `split` otherwise" : `, otherwise the first of ${outcomes.join(", ")} that any of them wrote`}.` : `The step's outcome is the first of ${outcomes.join(", ")} that any of them wrote.`);

  /** The prompt of one agent, as indented lines. */
  const all = state.git;
  const soFar = all ? `The work of the steps before is in ${all.worktree} (branch ${all.branch}): read and test it there, and change no file in it.` : null;
  const prompt = (task, result, reads, own, checks) => {
    const out = [`  Task: ${task}`];
    if (flow.goal) out.push(`  Goal of the whole work: ${flow.goal}`);
    if (own) out.push(`  WORKTREE: ${own.path}`, `  BASE: ${own.base}`, `  Work only inside that folder: it is your own copy of the repository, on the branch ${own.branch}. Commit your work there before you finish. Do not push, merge or change branch.`);
    else if (soFar) out.push(`  ${soFar}`);
    if (rulesOf(flow).length > 0) out.push("  Rules of this flow, which your work keeps:", ...rulesOf(flow).map((rule) => `    - ${rule}`));
    checks = [...(own ? checksOf(flow) : []), ...checks];
    for (const one of checks) out.push(`  VERIFY: ${one}`);
    if (checks.length > 0) out.push("  The VERIFY commands run when you finish, and the step is not done while one fails: run them yourself first.");
    if (reads.length > 0) out.push("  Read first, they are the results of the steps before yours:", ...reads.map((f) => `    ${path.resolve(f)}`));
    out.push(`  Write your result to ${path.resolve(result)}`);
    out.push(choice ? `  ${firstLine}` : "  In that file say what you did, what you made and where it is.");
    if (listFor(id)) out.push(`  ${listFor(id)}`);
    return out;
  };

  if (kind === "human") {
    const reads = before(id, step.reads);
    lines.push("ASK THE USER, and wait for their answer. Do not answer for them.", `Question: ${step.task}`);
    if (all) lines.push(`The work so far is in ${all.worktree} (branch ${all.branch}).`);
    if (state.current.notified) lines.push("The flow's `notify` command has told them the flow waits here.");
    else lines.push(`${state.current.notify_error ? `The flow's \`notify\` command failed (${state.current.notify_error}). ` : ""}When they may be away from this session and you have a notification tool, tell them with it that the flow waits for them at this step.`);
    if (reads.length > 0) lines.push("Show or summarise for them what these files hold:", ...reads.map((f) => `  ${f}`));
    if (choice) {
      lines.push("Their choices:", ...Object.entries(step.outcomes).map(([outcome, to]) => `  ${outcome} → ${to === END ? "the flow ends" : `goes to "${to}"`}`));
      lines.push("", "Then record their choice, with their own words as the note:", `  ${flowCommand} done <${outcomes.join(" | ")}> --note "<what they said>"`);
    } else lines.push("", "Then record their answer:", `  ${flowCommand} done --note "<what they said>"`);
  } else if (kind === "agent" && step.run !== undefined) {
    const text = prompt(step.task, state.current.file, before(id, step.reads), state.current.worktree, checksOf(step));
    units?.push({ key: step.run.pane ?? id, base: step.run.pane ?? id, said: step, file: state.current.file, own: state.current.worktree, prompt: text.map((l) => l.replace(/^  /, "")).join("\n") });
    lines.push(`RUN IN A PANE: this step's agent is ${paneWords(step.run, step.agent)}. Launch no subagent. Run this, in the background when your harness has it (it waits for the agent's result, up to ${PANE_MINUTES} minutes):`, `  ${flowCommand} pane`);
    lines.push("", "It starts the session (or goes back to its pane when the step comes back) and hands it this prompt:", "", ...text);
    lines.push("", "When `pane` says the result is written:", `  ${flowCommand} done`, `To resume that agent (a check failed, its result says no outcome): ${flowCommand} pane --message "<what to do>"`);
  } else if (kind === "agent") {
    lines.push(`LAUNCH a subagent of type \`${step.agent}\`${step.model ? `, model \`${step.model}\`` : ""}, with this prompt:`, "");
    lines.push(...prompt(step.task, state.current.file, before(id, step.reads), state.current.worktree, checksOf(step)));
    lines.push("", "When it has finished:", `  ${flowCommand} done`);
  } else if (kind === "parallel") {
    const inPanes = state.current.branches.filter((b) => flow.steps[b.step]?.run !== undefined);
    const launched = state.current.branches.length - inPanes.length;
    if (launched > 0) lines.push(`LAUNCH these ${launched} subagents TOGETHER, in one message, so they work at the same time. Each has its own prompt:`);
    if (inPanes.length > 0) lines.push(`${launched > 0 ? "At the same time, run" : "RUN IN PANES: launch no subagent. Run"}, in the background when your harness has it, \`${flowCommand} pane\`: it starts ${inPanes.length === 1 ? "the session" : "the sessions"} of ${inPanes.map((b) => `"${b.step}"`).join(", ")} in herdr panes, hands each its prompt below and waits for their results (up to ${PANE_MINUTES} minutes).`);
    for (const branch of state.current.branches) {
      const own = flow.steps[branch.step];
      const text = prompt(own.task, branch.file, before(branch.step, [...(step.reads ?? []), ...(own.reads ?? [])]), branch.worktree, checksOf(own));
      if (own.run !== undefined) {
        units?.push({ key: own.run.pane ?? branch.step, base: own.run.pane ?? branch.step, said: own, file: branch.file, own: branch.worktree, prompt: text.map((l) => l.replace(/^  /, "")).join("\n") });
        lines.push("", `— ${branch.step}: ${paneWords(own.run, own.agent)} (\`pane\` hands it this prompt)`);
      } else lines.push("", `— ${branch.step}: type \`${own.agent}\`${own.model ? `, model \`${own.model}\`` : ""}`);
      lines.push(...text);
    }
    if (checksOf(step).length > 0) lines.push("", `When all have finished, \`done\` checks their work together: ${checksOf(step).join("; ")}`);
    if (choice) lines.push("", voteLine(step));
    lines.push("", "When all of them have finished:", `  ${flowCommand} done`);
  } else if (kind === "each") {
    const branches = state.current.branches ?? [];
    if (state.current.missing) {
      lines.push(`THE LIST IS MISSING. This step runs one agent for each item of the list step "${step.each}" leaves, and its last result holds none.`, `Have that step's agent add it to its result file (${lastOf(state, step.each).join(", ") || "it has not run yet"}): a fenced block that opens with \`\`\`json items and holds a JSON array of strings.`, "", "Then:", `  ${flowCommand} next`);
    } else if (branches.length === 0) {
      lines.push(`The list of step "${step.each}" is empty: there is nothing to do in this step.`, "", "Go on:", `  ${flowCommand} done`);
    } else {
      if (step.run !== undefined) lines.push(`RUN IN PANES: launch no subagent. Run, in the background when your harness has it, \`${flowCommand} pane\`: it starts ${branches.length} sessions, each ${paneWords(step.run, step.agent)}, one for each item, hands each its prompt below and waits for their results (up to ${PANE_MINUTES} minutes).`);
      else lines.push(`LAUNCH these ${branches.length} subagents TOGETHER, in one message, so they work at the same time: type \`${step.agent}\`${step.model ? `, model \`${step.model}\`` : ""}, one for each item. Each has its own prompt:`);
      if (state.current.left) lines.push(`(The list has ${state.current.left.length} more item${state.current.left.length === 1 ? "" : "s"} than this step's limit of ${step.max ?? 10}: tell the user these were left out: ${state.current.left.join("; ")})`);
      for (const branch of branches) {
        lines.push("", `— ${branch.step}`);
        const text = prompt(branch.task, branch.file, before(id, step.reads), branch.worktree, step.worktree === true ? checksOf(step) : []);
        // An item's pane is named after the item's first word ("P2: …" → P2), so that a later
        // step with "run.pane" naming this one finds the pane of the same item.
        const base = step.run?.pane ?? id;
        const word = /^[A-Za-z0-9][\w.-]{0,15}/.exec(branch.item ?? "")?.[0];
        if (step.run !== undefined) units?.push({ key: `${base}-${word ?? branches.indexOf(branch) + 1}`, base, said: step, file: branch.file, own: branch.worktree, prompt: text.map((l) => l.replace(/^  /, "")).join("\n") });
        lines.push(...text);
      }
      if (checksOf(step).length > 0) lines.push("", `When all have finished, \`done\` checks their work together: ${checksOf(step).join("; ")}`);
      if (choice) lines.push("", voteLine(step));
      lines.push("", "When all of them have finished:", `  ${flowCommand} done`);
    }
  } else if (kind === "command") {
    lines.push("THE FLOW RUNS THIS STEP ITSELF: launch no agent and do not run the command by hand.", `Command: ${step.command}`, `In: ${all?.worktree ?? process.cwd()}`, `It may take up to ${step.timeout ?? 15} minutes: give the call that long.`);
    lines.push(choice ? "Its outcome is `pass` when the command succeeds and `fail` when it does not." : "The flow goes on when the command succeeds.", "", "Run it:", `  ${flowCommand} done`);
  } else if (kind === "wait") {
    const until = new Date(Date.parse(state.current.started) + (step.timeout ?? 60) * 60000).toISOString();
    lines.push("THE FLOW WAITS here for something outside it: launch no agent.", `Ready when this command succeeds: ${step.wait}`, `It gives up at ${until}${choice && outcomes.includes("timeout") ? ", with the outcome `timeout`" : ""}.`);
    lines.push("", "Check now:", `  ${flowCommand} done`, `While it answers that it is not ready, wait ${step.every ?? 2} min (in the background, without launching anything) and run it again.`);
  } else if (kind === "skill") {
    const reads = before(id, step.reads);
    lines.push(`DO THIS YOURSELF, with the skill \`${step.skill}\`: load it and follow it for this task.`, `Task: ${step.task}`);
    if (flow.goal) lines.push(`Goal of the whole work: ${flow.goal}`);
    if (soFar) lines.push(soFar);
    if (rulesOf(flow).length > 0) lines.push("Rules of this flow, which this work keeps:", ...rulesOf(flow).map((rule) => `  - ${rule}`));
    if (checksOf(step).length > 0) lines.push(`\`done\` checks this step with: ${checksOf(step).join("; ")}`);
    if (reads.length > 0) lines.push("Read first, they are the results of the steps before:", ...reads.map((f) => `  ${f}`));
    if (step.plan) {
      lines.push(`The plan is ${step.plan}. Run its loop to the end, as the skill says, and close it with the skill's own state script.`);
      lines.push("This step's outcome is read from that loop's state: `passed` when it closed with every package passed, `open` when it closed with work left.");
    } else lines.push(`When it is done, write the result to ${state.current.file}`, choice ? firstLine : "In that file say what was done, what was made and where it is.", ...(listFor(id) ? [listFor(id)] : []));
    lines.push("", "Then:", `  ${flowCommand} done`);
  } else {
    lines.push(`RUN THE FLOW ${step.flow} to its end, as one step of this flow:`, `  ${command(step.flow)} start${readState(step.flow) ? " --new" : ""}`, "and follow what it prints, step by step, until it says its run has ended.");
    const reads = before(id, step.reads);
    if (reads.length > 0) lines.push("Hand its first step these files too, the results of the steps before:", ...reads.map((f) => `  ${path.resolve(f)}`));
    if (choice) lines.push(`This step's outcome is the outcome of that flow's last step (${outcomes.join(" | ")}), or \`stopped\` if its run was stopped.`);
    lines.push("", "Then, back in this flow:", `  ${flowCommand} done`);
  }
  return lines.join("\n");
}

/** The outcome written at the top of a result file. */
function outcomeIn(body) {
  for (const line of body.split("\n").slice(0, 12)) {
    const found = line.match(/^\s*(?:#+\s*)?\**outcome\**\s*:\s*[`*]*([a-z0-9-]+)/i);
    if (found) return found[1].toLowerCase();
  }
  return null;
}

/** The outcome in a result file, or a refusal that says what is missing. */
function resultOf(result, id, allowed, choice) {
  if (!fs.existsSync(result) || fs.readFileSync(result, "utf8").trim() === "") refuse(`step "${id}" has no result: ${result} is missing or empty. Do the step (\`next\` prints it again) or have its agent write the file`);
  if (!choice) return "done";
  const written = outcomeIn(fs.readFileSync(result, "utf8"));
  if (!written) refuse(`${result} does not say its outcome. Its first line must be \`Outcome: <${allowed.join(" | ")}>\`: have the agent of step "${id}" write it`);
  if (!allowed.includes(written)) refuse(`${result} says \`Outcome: ${written}\`, which step "${id}" does not have. Its outcomes are: ${allowed.join(", ")}. Have the agent correct the file`);
  return written;
}

// ---------------------------------------------------------------- the commands

function options(args, names) {
  const rest = [];
  const got = {};
  for (let i = 0; i < args.length; i++) {
    const name = args[i].startsWith("--") ? args[i].slice(2) : null;
    if (name === null) rest.push(args[i]);
    else if (!(name in names)) usage(`unknown option --${name}`);
    else if (names[name] === "flag") got[name] = true;
    else if (i + 1 >= args.length) usage(`--${name} needs a value`);
    else got[name] = args[++i];
  }
  return { rest, got };
}

function usage(message) {
  if (message) console.error(`loop-flow: ${message}\n`);
  console.error('usage: node loop-flow.mjs <flow.md> design [--no-open] | version "<what changed>" | versions [--restore <n>] | check | start [--new] | next | done [outcome] [--note "<words>"] | pane [--message "<text>"] [--timeout <min>] [--close] | stop "<reason>" | lock [--take-over] | show [--json] | view [--open] [--read-only] | notes [--json]');
  process.exit(2);
}

/** A flow that can run, or a refusal that lists what is wrong with it. */
function sound(file) {
  const flow = readFlow(file);
  const { errors } = check(flow);
  if (errors.length > 0) refuse(`the flow of ${file} cannot run:\n${errors.map((e) => `  - ${e}`).join("\n")}`);
  return flow;
}

/** The names a step of the page can choose from: the subagent types and skills of this machine. */
function known() {
  const names = (dirs, pick) => [...new Set(dirs.flatMap((dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).map(pick).filter(Boolean) : [])))].sort();
  const homes = [os.homedir(), process.cwd()].flatMap((base) => [".claude", ".cursor", ".agents"].map((dot) => path.join(base, dot)));
  return {
    agents: ["general-purpose", ...names(homes.map((h) => path.join(h, "agents")), (e) => (e.name.endsWith(".md") ? e.name.slice(0, -3) : null))],
    skills: names(homes.map((h) => path.join(h, "skills")), (e) => (e.isDirectory() || e.isSymbolicLink() ? e.name : null)),
  };
}

const PANE_MINUTES = 60;

const commands = {
  check(file) {
    const flow = readFlow(file);
    const { errors, warnings } = check(flow);
    if (errors.length > 0) refuse(`the flow of ${file} cannot run:\n${[...errors, ...warnings.map((w) => `(warning) ${w}`)].map((e) => `  - ${e}`).join("\n")}`);
    console.log(describe(flow));
    for (const warning of warnings) console.log(`\nwarning: ${warning}`);
    console.log("\nThe flow is well made.");
  },

  start(file, args) {
    const { got } = options(args, { new: "flag" });
    const flow = sound(file);
    const old = readState(file);
    if (old && !got.new) {
      refuse(old.ended ? `this flow already ran (${old.ended.reason}). To run it again, keeping the old run aside: start --new` : `this flow has a run under way, at step "${old.current.step}". Go on with \`next\`, or end it with \`stop "<reason>"\`, or put it aside with \`start --new\``);
    }
    if (old && !old.ended) hold(file, old);
    if (old) {
      let n = 1;
      while (fs.existsSync(`${runDir(file)}-${n}`)) n++;
      fs.renameSync(runDir(file), `${runDir(file)}-${n}`);
    }
    const inPanes = paneSteps(flow.steps);
    const missing = inPanes.length > 0 ? herdrMissing() : null;
    if (missing) refuse(`the steps ${inPanes.join(", ")} run in herdr panes ("run"), and ${missing}. Run the flow from a session inside herdr, or take "run" off those steps (they become subagents of this harness)`);
    register(file);           // a flow that runs is in the list of the page server
    const state = { kind: "flow", flow: file, cwd: process.cwd(), name: flow.name ?? path.basename(file), started: now(), session: process.env.CLAUDE_CODE_SESSION_ID ?? process.env.CURSOR_CONVERSATION_ID ?? null, rounds: {}, runs: [], current: null, ended: null };
    for (const loop of loopsAround(flow, flow.start)) state.rounds[loop] = 1;
    hold(file, state);
    enter(file, flow, state, flow.start);
    writeState(file, state);
    console.log(brief(file, flow, state));
  },

  next(file) {
    const flow = sound(file);
    const state = running(file);
    hold(file, state);
    // An "each" step that found no list looks again: its agent may have written it since.
    if (state.current.missing && flow.steps[state.current.step]) enter(file, flow, state, state.current.step);
    writeState(file, state);
    console.log(brief(file, flow, state));
  },

  lock(file, args) {
    const { got } = options(args, { "take-over": "flag" });
    const state = running(file);
    hold(file, state, got["take-over"]);
    writeState(file, state);
    console.log(`This session holds the run, at step "${state.current.step}". Go on: ${command(file)} next`);
  },

  done(file, args) {
    const { rest, got } = options(args, { note: "value" });
    const flow = sound(file);
    const state = running(file);
    hold(file, state);
    const { step: id, file: result } = state.current;
    const step = flow.steps[id];
    if (!step || groupOfSteps(flow)[id]) refuse(`the run is at step "${id}", which the flow no longer has as a step of its own. Put it back, or end the run: stop "<reason>"`);
    const kind = kindOf(step);
    const outcomes = outcomesOf(step);
    const allowed = Object.keys(outcomes);
    const choice = step.outcomes !== undefined;
    const said = rest[0]?.toLowerCase();
    const note = (body) => {
      fs.mkdirSync(path.dirname(result), { recursive: true });
      fs.writeFileSync(result, body);
    };
    const same = (written, source) => {
      if (said && said !== written) refuse(`you say "${said}", but ${source} says "${written}". The outcome is the one written there: run \`done\` with no outcome`);
      return written;
    };
    let outcome;
    let branches;

    if (kind === "human") {
      if (choice && !said) refuse(`"${id}" is the user's step: say which choice they made (${allowed.join(" | ")}), with their words in --note`);
      outcome = choice ? said : "done";
      if (!(outcome in outcomes)) refuse(`"${outcome}" is not a choice of step "${id}". The choices are: ${allowed.join(", ")}`);
      note(`Outcome: ${outcome}\n\nThe user's answer to "${step.task}":\n\n${got.note ?? "(no words recorded)"}\n`);
    } else if (kind === "command" || kind === "wait") {
      const run = spawnSync(step.command ?? step.wait, { cwd: state.git?.worktree ?? process.cwd(), shell: true, encoding: "utf8", timeout: (kind === "wait" ? 5 : (step.timeout ?? 15)) * 60000, maxBuffer: 64 * 1024 * 1024 });
      const output = `${run.stdout ?? ""}${run.stderr ?? ""}`.trim().split("\n").slice(-60).join("\n") || (run.error ? run.error.message : "(no output)");
      const ok = run.status === 0;
      if (kind === "wait" && !ok) {
        const until = Date.parse(state.current.started) + (step.timeout ?? 60) * 60000;
        if (Date.now() < until) {
          writeState(file, state);
          refuse(`not ready yet: \`${step.wait}\` did not succeed.\n${output}\n\nWait ${step.every ?? 2} min (in the background, launching nothing) and run \`done\` again. The step gives up at ${new Date(until).toISOString()}`);
        }
        if (!(choice && "timeout" in outcomes)) refuse(`step "${id}" has waited ${step.timeout ?? 60} minutes and \`${step.wait}\` still does not succeed:\n${output}\n\nTell the user. They can raise the step's "timeout" in the flow file (then run \`done\` again) or end the run with \`stop "<reason>"\``);
      }
      if (kind === "command" && !ok && !choice) refuse(`the command of step "${id}" ${run.error?.code === "ETIMEDOUT" ? `ran for more than ${step.timeout ?? 15} minutes` : `ended with code ${run.status}`}:\n  $ ${step.command}\n${output}\n\nThe flow goes on only when it succeeds. Tell the user what failed; nothing was recorded, so \`done\` runs it again`);
      outcome = kind === "command" ? (ok ? "pass" : "fail") : ok ? "ready" : "timeout";
      if (said && said !== outcome) refuse(`you say "${said}", but the command ended "${outcome}". Run \`done\` with no outcome`);
      const named = outcome;
      if (!choice) outcome = "done";
      else if (!(outcome in outcomes)) refuse(`step "${id}" ended "${outcome}", and it has no such outcome (it has: ${allowed.join(", ")}). Ask the user where the flow goes in that case and add the outcome to the flow file`);
      note(`Outcome: ${named}\n\n$ ${step.command ?? step.wait}\n\n${output}\n`);
    } else if (kind === "each" && state.current.missing) {
      refuse(`step "${id}" has no list to work through yet: the result of step "${step.each}" holds no \`json items\` block. \`next\` says what to do`);
    } else if (kind === "parallel" || kind === "each") {
      // The branches the flow has now, with the files the run gave them.
      branches = kind === "each" ? (state.current.branches ?? []) : step.parallel.map((branch) => state.current.branches?.find((b) => b.step === branch) ?? { step: branch, file: path.join(runDir(file), `${String(state.current.n).padStart(2, "0")}-${id}.${branch}.md`) });
      const missing = branches.filter((b) => !fs.existsSync(b.file) || fs.readFileSync(b.file, "utf8").trim() === "");
      if (missing.length > 0) refuse(`${missing.length} of the ${branches.length} branches of "${id}" ${missing.length === 1 ? "has" : "have"} no result yet: ${missing.map((b) => `${b.step} (${b.file})`).join(", ")}. Wait for them, or launch them (\`next\` prints the prompts)`);
      branches = branches.map((b) => ({ ...b, outcome: resultOf(b.file, b.step, writable(step, allowed), choice) }));
      outcome = same(choice ? voted(step, allowed, branches.map((b) => b.outcome)) : "done", "the branches' results");
      if (choice && !(outcome in outcomes)) refuse(`the agents of step "${id}" wrote no outcome the step has`);
      note(`Outcome: ${outcome}\n\nThe branches of "${id}":\n${branches.map((b) => `- ${b.step}: ${b.outcome}, ${b.file}`).join("\n")}\n`);
    } else if (kind === "skill" && step.plan) {
      const at = loopStateOf(step.plan);
      if (!at) refuse(`the loop of ${step.plan} has no state yet: run the plan with the skill \`${step.skill}\` first (\`next\` prints the step)`);
      const loop = JSON.parse(fs.readFileSync(at, "utf8"));
      if (!loop.closed) refuse(`the loop of ${step.plan} is not closed. Finish it as the skill \`${step.skill}\` says, to its \`close\`, then run \`done\` again`);
      if (loop.closed.at < state.current.started) refuse(`the loop of ${step.plan} closed at ${loop.closed.at}, before this step began (${state.current.started}): it is an earlier run. Run the plan again for this step`);
      const ending = loop.closed.open ? "open" : "passed";
      outcome = same(ending, "the loop's state");
      if (choice && !(outcome in outcomes)) refuse(`the loop of ${step.plan} ended "${outcome}", and step "${id}" has no such outcome (it has: ${allowed.join(", ")}). Ask the user where the flow goes in that case and add the outcome to the flow file`);
      if (!choice) outcome = "done";
      note(`Outcome: ${ending}\n\nThe loop of ${step.plan} closed at ${loop.closed.at}${loop.closed.open ? `, with work left: ${loop.closed.open}` : ", every package passed"}.\nIts state: ${at}\n`);
    } else if (kind === "flow") {
      const inner = readState(step.flow);
      if (!inner || inner.started < state.current.started) refuse(`the flow ${step.flow} has not run for this step yet. Run it: ${command(step.flow)} start${inner ? " --new" : ""}`);
      if (!inner.ended) refuse(`the flow ${step.flow} is still running, at step "${inner.current.step}". Follow it to its end (${command(step.flow)} next), then run \`done\` again`);
      const ending = inner.ended.stopped ? "stopped" : (inner.runs.at(-1)?.outcome ?? "done");
      outcome = same(ending, `the run of ${step.flow}`);
      if (choice && !(outcome in outcomes)) refuse(`the flow ${step.flow} ended with "${outcome}", and step "${id}" has no such outcome (it has: ${allowed.join(", ")}). Ask the user where the flow goes in that case and add the outcome to the flow file`);
      if (!choice) outcome = "done";
      note(`Outcome: ${ending}\n\nThe flow ${step.flow} ran to its end: ${inner.ended.reason}.\nIts results:\n${inner.runs.map((r) => `- ${r.step}: ${r.outcome}, ${r.file}`).join("\n")}\n`);
    } else {
      outcome = same(resultOf(result, id, allowed, choice), result);
    }

    // The checks of the step, then its agents' commits join the run's branch.
    const shared = () => state.git?.worktree ?? process.cwd();
    const units = kind === "parallel" || kind === "each" ? branches.map((b) => ({ id: b.step, own: b.worktree, checks: kind === "each" ? (b.worktree ? checksOf(step) : []) : checksOf(flow.steps[b.step]) })) : kind === "agent" ? [{ id, own: state.current.worktree, checks: checksOf(step) }] : [];
    for (const unit of units) if (unit.own) unit.checks = [...checksOf(flow), ...unit.checks];
    for (const unit of units) if (unit.own) settled(unit.id, unit.own);
    for (const unit of units) if (!unit.own || fs.existsSync(unit.own.path)) verify(unit.id, unit.checks, unit.own?.path ?? shared());
    for (const unit of units) if (unit.own) gather(state, unit.id, unit.own);
    if (kind !== "agent" && kind !== "command" && kind !== "wait") verify(id, checksOf(step), shared());

    const { to, limits } = move(flow, state, id, outcomes[outcome]);
    // A pane stays while the flow can come back to a step that uses it (its own, or one whose
    // "run.pane" names it): that step is the next one, or a loop holds it and the next one. The
    // others close, all of them at the end.
    const users = (base) => Object.keys(flow.steps).filter((s) => s === base || flow.steps[s]?.run?.pane === base);
    const left = Object.entries(state.panes?.agents ?? {})
      .filter(([, e]) => to === END || !users(e.base ?? e.of).some((s) => s === to || loopsAround(flow, s).some((loop) => flow.loops[loop].steps.includes(to))))
      .map(([key]) => key);
    if (left.length > 0) closePanes(state.panes, left, (l) => console.log(l));
    state.runs.push({ ...state.current, ...(branches ? { branches } : {}), finished: now(), outcome, to, ...(got.note ? { note: got.note } : {}), ...(limits.length > 0 ? { limit: limits[0], limits } : {}) });
    state.current = null;
    for (const limit of limits) console.log(`Loop "${limit.loop}" has used its ${limit.rounds} round${limit.rounds === 1 ? "" : "s"}: the flow leaves it.`);
    if (limits.length > 0) console.log("");
    if (to === END) {
      state.ended = { at: now(), reason: `the flow reached its end after step "${id}" (${outcome})` };
      held(state.lock?.session, file, false);
      console.log(`Step "${id}" ended with "${outcome}". ${brief(file, flow, state)}\nTell the user what was made and where: the results are in ${runDir(file)}/`);
      if (state.git) console.log(`The work is on the branch ${state.git.branch}, in ${state.git.worktree}. It is not merged into the user's branch: merge it only when they say so.`);
    } else {
      enter(file, flow, state, to);
      console.log(`Step "${id}" ended with "${outcome}".\n\n${brief(file, flow, state)}`);
    }
    writeState(file, state);
  },

  pane(file, args) {
    const { got } = options(args, { message: "value", timeout: "value", close: "flag" });
    const flow = sound(file);
    const state = running(file);
    hold(file, state);
    const log = (line) => console.log(line);
    if (got.close) {
      closePanes(state.panes, null, log);
      writeState(file, state);
      return console.log("The run's panes are closed.");
    }
    const missing = herdrMissing();
    if (missing) refuse(`\`pane\` drives herdr, and ${missing}`);
    const units = [];
    brief(file, flow, state, units);
    if (units.length === 0) refuse(`step "${state.current.step}" does not run in a pane: do what \`next\` prints`);
    const timeout = got.timeout === undefined ? PANE_MINUTES : Number(got.timeout);
    if (!(timeout > 0)) usage("--timeout is a number of minutes above 0");
    state.panes ??= {};
    // The sessions start in the folder the flow runs from; the worktrees of the run are added to it.
    const dirs = state.git ? [state.git.dir] : [];
    const { done, problems } = runPanes(units, { panes: state.panes, slug: state.git?.slug ?? state.started.replace(/\D/g, "").slice(2, 12), name: flow.name ?? path.basename(file), flowFile: path.resolve(file), cwd: state.cwd ?? process.cwd(), dirs, message: got.message, timeout, log });
    for (const unit of units) if (state.panes.agents?.[unit.key]) Object.assign(state.panes.agents[unit.key], { of: state.current.step, base: unit.base });
    writeState(file, state);
    if (!done) refuse(`not every agent of step "${state.current.step}" finished:\n${problems.map((p) => `- ${p}`).join("\n")}`);
    console.log(`\nEvery agent of step "${state.current.step}" has written its result. Then: ${command(file)} done`);
  },

  stop(file, args) {
    const reason = args.join(" ").trim();
    if (!reason) usage('stop needs the reason: stop "<why the run ends here>"');
    const state = running(file);
    hold(file, state);
    state.ended = { at: now(), reason: `stopped at step "${state.current.step}": ${reason}`, stopped: true };
    if (state.panes?.agents && Object.keys(state.panes.agents).length > 0) closePanes(state.panes, null, (l) => console.log(l));
    writeState(file, state);
    held(state.lock?.session, file, false);
    console.log(`The run has ended: ${state.ended.reason}.`);
    if (state.git) console.log(`The work gathered so far is on the branch ${state.git.branch}, in ${state.git.worktree}; the worktrees of the agents that had not finished are in ${state.git.dir}.`);
  },

  show(file, args) {
    const { got } = options(args, { json: "flag" });
    const flow = readFlow(file);
    const state = readState(file);
    if (got.json) return console.log(JSON.stringify({ flow, ...check(flow), state }, null, 2));
    if (!state) return console.log(`${flow.name ?? file}: no run yet.`);
    console.log(`${state.name}, started ${state.started}`);
    if (state.lock?.session) console.log(`  held by session ${state.lock.session}, last moved ${state.lock.updated}`);
    if (state.git) console.log(`  work gathered on ${state.git.branch}, in ${state.git.worktree}`);
    for (const run of state.runs) console.log(`  ${String(run.n).padStart(2)}. ${run.step}${run.loop ? ` (round ${run.round})` : ""} → ${run.outcome}${run.limit ? `, loop "${run.limit.loop}" out of rounds` : ""} → ${run.to}   ${run.branches ? run.branches.map((b) => b.file).join(", ") : run.file}`);
    if (state.ended) console.log(`Ended: ${state.ended.reason}.`);
    else console.log(`Now: step ${state.current.n}, ${state.current.step}${state.current.loop ? ` (round ${state.current.round} of ${flow.loops?.[state.current.loop]?.rounds})` : ""}${flow.steps?.[state.current.step]?.human === true ? ", waiting for the user" : ""}.`);
  },

  design(file, args) {
    const { got } = options(args, { port: "value", "no-open": "flag" });
    const design = readDesign(file) ?? newDesign();
    if (SESSION && design.session && design.session !== SESSION) held(design.session, file, false, "designs");
    design.session = SESSION ?? design.session;
    const id = register(file, { readOnly: false });
    design.port = ensureHub(got.port);
    // The page is opened when no browser is showing it.
    const fresh = askHub(design.port, id) !== 4;
    if (fresh && !got["no-open"]) openInBrowser(flowUrl(design.port, id));
    writeDesign(file, design);
    held(design.session, file, true, "designs");
    const url = flowUrl(design.port, id);
    const versions = versionsOf(file);
    console.log(`The designer of ${file} is at ${url}${fresh ? (got["no-open"] ? "" : ": it has been opened in the user's browser") : " (it was already open: tell the user the address if they closed it)"}.`);
    console.log("The user watches it there: every time you save the flow file, the new steps and arrows appear in the page.");
    console.log(versions.length === 0 ? "No version is recorded yet." : `Versions: ${versions.map((v) => `${v.n}${v.n === design.current ? " (in the file now)" : ""}`).join(", ")}. See them: ${command(file)} versions`);
    const news = pageNews(file);
    if (news.length > 0) console.log(`\nSince you last looked:\n${news.map((line) => `- ${line}`).join("\n")}`);
    console.log(`\nWhen the flow is right and \`check\` passes, record it: ${command(file)} version "<what this version is, or what changed>"`);
  },

  version(file, args) {
    const note = args.join(" ").trim();
    if (!note) usage('version needs a few words: version "<what this version is, or what changed>"');
    const flow = sound(file);
    const design = readDesign(file) ?? newDesign();
    const now = versionsOf(file).find((v) => v.n === design.current);
    if (now && sameFlow(now.flow, flow)) refuse(`the flow has not changed since version ${now.n} ("${now.note}"): there is nothing to record`);
    const n = addVersion(file, flow, "agent", note);
    console.log(`Version ${n} is recorded: the page shows the flow as ready. Tell the user it is ready, what this version holds, and that they can answer here, leave notes in the page, or go back to an earlier version there.`);
  },

  versions(file, args) {
    const { got } = options(args, { restore: "value" });
    if (got.restore !== undefined) {
      const version = restoreVersion(file, Number(got.restore), "agent");
      return console.log(`The flow file holds version ${version.n} again ("${version.note}"). The later versions are kept.`);
    }
    const versions = versionsOf(file);
    if (versions.length === 0) return console.log(`${file} has no recorded version yet. Record one: ${command(file)} version "<what it is>"`);
    const design = readDesign(file);
    const flow = fs.existsSync(file) ? readFlow(file) : null;
    for (const v of versions) console.log(`${String(v.n).padStart(3)}  ${v.at.slice(0, 16).replace("T", " ")}  by ${v.by === "you" ? "the user" : "the agent"}${v.from ? `, from ${v.from}` : ""}  ${v.note}${v.n === design?.current ? (flow && sameFlow(v.flow, flow) ? "   ← in the file now" : "   ← in the file now, changed since") : ""}`);
    const news = pageNews(file);
    if (news.length > 0) console.log(`\nSince you last looked:\n${news.map((line) => `- ${line}`).join("\n")}`);
  },

  notes(file, args) {
    const { got } = options(args, { json: "flag" });
    const flow = readFlow(file);
    const sent = notesOf(file, flow);
    if (!sent) refuse(`the page of ${file} has sent no notes. Ask the user to pick a part of the flow there, write a note on it and press "Send to session" (the page: ${command(file)} view --open)`);
    console.log(got.json ? JSON.stringify(sent, null, 2) : describeNotes(flow, sent));
    const design = readDesign(file);
    if (design) writeDesign(file, { ...design, notesRead: sent.at });
  },

  view(file, args) {
    const { got } = options(args, { port: "value", open: "flag", "read-only": "flag" });
    const id = register(file, { readOnly: Boolean(got["read-only"]) });
    const port = ensureHub(got.port);
    console.log(`The flow of ${file} is at ${flowUrl(port, id)}${fs.existsSync(file) ? "" : `\n${file} does not exist yet: draw the flow in the page and save it`}\nEvery flow of this machine: http://127.0.0.1:${port}/`);
    if (got.open) openInBrowser(flowUrl(port, id));
  },

  /** The one page server of this machine: a list of every flow at /, each flow at /f/<project>/<flow>/. */
  hub(nothing, args) {
    const { got } = options(args, { port: "value" });
    const port = Number(got.port ?? process.env.LOOP_FLOWS_PORT ?? 4748);
    if (!Number.isInteger(port) || port < 1 || port > 65535) usage("--port needs a port number");
    const key = readHub().key ?? crypto.randomBytes(18).toString("hex"); // only a page this server gave can write; kept, so that open pages go on working when the hub starts again
    const polled = {};        // when each flow's page last asked: a page that asks is open
    const home = process.cwd();
    /**
     * The name Claude Code gives a session: from the sessions that are open now, else the last title
     * in its transcript. A session of another harness, or one with no title yet, has only its id.
     */
    const titles = {};        // session → { at, name }: a transcript is read again only when it changed
    const claude = process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude");
    const sessionOf = (id) => {
      if (typeof id !== "string" || id === "") return null;
      const out = { id, name: null, open: false };
      try {
        for (const name of fs.readdirSync(path.join(claude, "sessions"))) {
          if (!/^\d+\.json$/.test(name)) continue;
          const live = JSON.parse(fs.readFileSync(path.join(claude, "sessions", name), "utf8"));
          if (live.sessionId !== id || !fs.existsSync(`/proc/${live.pid}`) && process.platform === "linux") continue;
          Object.assign(out, { name: live.name ?? null, open: true, busy: live.status === "busy" });
          break;
        }
      } catch { /* no such folder: no session is open */ }
      try {
        for (const project of fs.readdirSync(path.join(claude, "projects"))) {
          const transcript = path.join(claude, "projects", project, `${id}.jsonl`);
          if (!fs.existsSync(transcript)) continue;
          const { size, mtimeMs } = fs.statSync(transcript);
          if (titles[id]?.at !== mtimeMs) {
            const length = Math.min(size, 400_000), buffer = Buffer.alloc(length), fd = fs.openSync(transcript, "r");
            fs.readSync(fd, buffer, 0, length, size - length);
            fs.closeSync(fd);
            const found = [...buffer.toString("utf8").matchAll(/"type":"(?:custom-title|ai-title)","(?:customTitle|aiTitle)":"((?:[^"\\]|\\.)*)"/g)].at(-1);
            titles[id] = { at: mtimeMs, name: found ? JSON.parse(`"${found[1]}"`) : null };
          }
          // The title of the conversation says more than the name of the process.
          return { ...out, name: titles[id].name ?? out.name };
        }
      } catch { /* a transcript that cannot be read gives no name */ }
      return out;
    };
    /** Every flow the hub knows, with what it is doing now. */
    const everyFlow = () => Object.entries(readHub().flows).map(([id, entry]) => {
      const row = { id, project: path.basename(entry.cwd), cwd: entry.cwd, file: entry.file, name: path.basename(entry.file), seen: entry.seen, open: Date.now() - (polled[id] ?? 0) < 4000 };
      if (!fs.existsSync(entry.cwd)) return { ...row, status: "missing", words: "its folder is gone" };
      try {
        process.chdir(entry.cwd);
        if (!fs.existsSync(entry.file)) return { ...row, status: "missing", words: "not drawn yet" };
        const flow = readFlow(entry.file), state = readState(entry.file), design = designView(entry.file, flow);
        row.name = flow.name ?? row.name;
        // The session at work on it: the one that holds its run, else the one that designs it.
        row.session = sessionOf(state && !state.ended ? state.lock?.session ?? state.session : readDesign(entry.file)?.session ?? state?.lock?.session ?? state?.session);
        const step = state?.current?.step;
        if (state?.ended) return { ...row, status: state.ended.stopped ? "stopped" : "ended", words: state.ended.stopped ? "stopped" : "run to its end" };
        if (state && step) return flow.steps?.[step]?.human === true ? { ...row, status: "waiting", words: `waiting for you at ${step}` } : { ...row, status: "running", words: `${flow.steps?.[step]?.stage ? `${flow.steps[step].stage} · ` : ""}at ${step}` };
        if (design) return design.ready ? { ...row, status: "ready", words: `designed · version ${design.current}` } : { ...row, status: "drawing", words: "being drawn" };
        return { ...row, status: "idle", words: "not run yet" };
      } catch (error) {
        return { ...row, status: "missing", words: error.message.slice(0, 120) };
      } finally {
        process.chdir(home);
      }
    });
    const send = (response, status, type, body) => {
      response.writeHead(status, { "content-type": type, "cache-control": "no-store" });
      response.end(body);
    };
    const json = (response, value) => send(response, 200, "application/json", JSON.stringify(value));
    const judged = (flow) => {
      const problems = check(flow);
      return { ...problems, arrows: problems.errors.length === 0 ? arrowsOf(flow) : [] };
    };
    const sent = (request) =>
      new Promise((done, failed) => {
        let body = "";
        request.on("data", (chunk) => {
          body += chunk;
          if (body.length > 2_000_000) failed(new Error("too large"));
        });
        request.on("end", () => {
          try {
            done(JSON.parse(body));
          } catch {
            failed(new Error("not JSON"));
          }
        });
      });
    const server = http.createServer(async (request, response) => {
      // Only this machine's browser, asking for this page.
      if (!/^(127\.0\.0\.1|localhost):\d+$/.test(request.headers.host ?? "")) return send(response, 403, "text/plain", "forbidden");
      const url = new URL(request.url, "http://127.0.0.1");
      try {
        const posted = request.method === "POST";
        if (posted && request.headers["x-loop-flow"] !== key) return send(response, 403, "text/plain", "forbidden: reload the page");
        const flow = posted ? await sent(request) : null;
        // What the hub itself answers.
        if (url.pathname === "/api/hub") return json(response, { hub: true, stamp: STAMP, watched: Date.now() - (polled[url.searchParams.get("id")] ?? 0) < 4000 });
        if (posted && url.pathname === "/api/quit") { json(response, { bye: true }); return setTimeout(() => process.exit(0), 60); }
        if (posted && url.pathname === "/api/forget") {
          // Out of the list only: the flow's files stay where they are.
          const hub = readHub();
          delete hub.flows[String(flow.id)];
          writeHub(hub);
          return json(response, { forgotten: String(flow.id) });
        }
        if (!posted && url.pathname === "/") return send(response, 200, "text/html; charset=utf-8", fs.readFileSync(path.join(HERE, "loop-flows.html"), "utf8").replace("__LOOP_FLOW_KEY__", key));
        if (!posted && url.pathname === "/api/flows") return json(response, { flows: everyFlow(), time: now() });
        // React and React Flow, from this skill's folder: the page loads nothing from the network.
        const library = { "/vendor/react-flow.js": "text/javascript; charset=utf-8", "/vendor/react-flow.css": "text/css; charset=utf-8" }[url.pathname];
        if (library) return send(response, 200, library, fs.readFileSync(path.join(HERE, url.pathname.slice(1))));
        // One flow: /f/<project>/<flow>/ is its page, and what follows is what the page asks.
        const at = url.pathname.match(/^\/f\/([^/]+\/[^/]+)(\/.*)?$/);
        if (!at) return send(response, 404, "text/plain", "not found");
        if (!at[2]) { response.writeHead(302, { location: `${url.pathname}/` }); return response.end(); }
        const id = decodeURIComponent(at[1]), sub = at[2];
        const entry = readHub().flows[id];
        if (!entry || !fs.existsSync(entry.cwd)) return send(response, 404, "text/plain", `no flow is known here as ${id}. Every flow: /`);
        // Nothing waits from here to the answer: meanwhile the flow's folder is this process's folder.
        process.chdir(entry.cwd);
        const file = entry.file;
        if (posted) {
          if (sub === "/api/notes") {
            // The user's notes on parts of the flow, for the session to read: they change nothing of the flow.
            const names = (list) => (Array.isArray(list) ? list.filter((id) => typeof id === "string").slice(0, 500) : []);
            const notes = (Array.isArray(flow.notes) ? flow.notes : []).filter(isObject).slice(0, 200).map((note) => ({
              text: typeof note.text === "string" ? note.text.trim().slice(0, 5000) : "",
              steps: names(note.steps), loops: names(note.loops),
              arrow: isObject(note.arrow) ? (typeof note.arrow.loop === "string" ? { loop: note.arrow.loop } : { from: String(note.arrow.from), outcome: String(note.arrow.outcome) }) : null,
            })).filter((note) => note.text || note.steps.length + note.loops.length > 0 || note.arrow);
            if (notes.length === 0) return send(response, 400, "text/plain", "nothing to send");
            const at = notesFile(file);
            fs.writeFileSync(`${at}.tmp`, `${JSON.stringify({ at: now(), notes }, null, 2)}\n`);
            fs.renameSync(`${at}.tmp`, at);
            const whole = path.resolve(file);
            const said = notes.some((note) => note.text);
            return json(response, { sent: notes.length, line: `In the flow ${whole} I ${said ? `left ${notes.length} note${notes.length === 1 ? "" : "s"}` : "picked a part"}. Read ${said && notes.length > 1 ? "them" : "it"} with \`${command(whole)} notes\`.` });
          }
          if (sub === "/api/check") return json(response, judged(flow));
          if (sub === "/api/version") {
            // The user picks a version in the page: the file holds it again, and the session is told.
            if (entry.readOnly) return send(response, 403, "text/plain", "this viewer was started with --read-only");
            const version = restoreVersion(file, Number(flow.n), "you");
            return json(response, { restored: version.n });
          }
          if (sub === "/api/save") {
            if (entry.readOnly) return send(response, 403, "text/plain", "this viewer was started with --read-only");
            // { flow, base }: base is the file's flow the page started from, so that a save never
            // overwrites what was written to the file in the meantime.
            const body = isObject(flow.flow) && "base" in flow ? flow : { flow };
            if (!isObject(body.flow)) return send(response, 400, "text/plain", "not a flow");
            if (typeof body.base === "string" && fs.existsSync(file)) {
              let there = null;
              try { there = JSON.stringify(readFlow(file)); } catch { /* an unreadable file is overwritten */ }
              if (there !== null && there !== body.base) return send(response, 409, "text/plain", "the flow file changed while you were editing it");
            }
            writeFlow(file, body.flow);
            const problems = judged(body.flow);
            const last = versionsOf(file).find((v) => v.n === readDesign(file)?.current);
            if (problems.errors.length === 0 && !(last && sameFlow(last.flow, readFlow(file)))) addVersion(file, readFlow(file), "you", "changed by hand in the page");
            return json(response, { saved: now(), ...problems });
          }
          return send(response, 404, "text/plain", "not found");
        }
        if (request.method !== "GET") return send(response, 405, "text/plain", "not allowed");
        if (sub === "/") return send(response, 200, "text/html; charset=utf-8", fs.readFileSync(path.join(HERE, "loop-flow.html"), "utf8").replace("__LOOP_FLOW_KEY__", key));
        if (sub === "/api/flow") {
          polled[id] = Date.now();
          let flow = null;
          let problems = { errors: [], warnings: [], arrows: [] };
          const missing = !fs.existsSync(file);
          if (!missing) {
            try {
              flow = readFlow(file);
              problems = judged(flow);
            } catch (error) {
              problems.errors.push(error.message);
            }
          }
          return json(response, { id, file, path: path.resolve(file), missing, flow, design: designView(file, flow), ...problems, state: readState(file), readOnly: Boolean(entry.readOnly), known: known(), time: now() });
        }
        if (sub === "/api/result") {
          // Only the result files the run itself recorded.
          const state = readState(file);
          const n = Number(url.searchParams.get("n"));
          const run = state?.runs.find((r) => r.n === n) ?? (state?.current?.n === n ? state.current : null);
          const files = run ? [...(run.branches ?? []).map((b) => b.file), run.file].filter((f) => fs.existsSync(f)) : [];
          if (files.length === 0) return send(response, 404, "text/plain", "no result yet");
          return send(response, 200, "text/plain; charset=utf-8", files.map((f) => `${files.length > 1 ? `── ${path.basename(f)} ──\n` : ""}${fs.readFileSync(f, "utf8").slice(0, 100_000)}`).join("\n\n"));
        }
        send(response, 404, "text/plain", "not found");
      } catch (error) {
        send(response, 500, "text/plain", error.message);
      } finally {
        process.chdir(home);
      }
    });
    server.on("error", (error) => {
      console.error(error.code === "EADDRINUSE" ? `loop-flow: port ${port} is taken: choose another with --port, or set LOOP_FLOWS_PORT` : `loop-flow: ${error.message}`);
      process.exit(1);
    });
    server.listen(port, "127.0.0.1", () => {
      writeHub({ ...readHub(), port, key, pid: process.pid, stamp: STAMP });
      console.log(`Every flow of this machine is at http://127.0.0.1:${port}/ (Ctrl+C to stop)`);
    });
  },
};

if (process.argv[2] === "hub") commands.hub(null, process.argv.slice(3));
const [file, name, ...args] = process.argv[2] === "hub" ? ["", "hub!"] : process.argv.slice(2);
if (process.argv[2] !== "hub" && (!file || !name)) usage();
if (name !== "hub!" && !commands[name]) usage(`unknown command "${name}"`);
try {
  if (name !== "hub!") commands[name](file, args);
} catch (error) {
  if (!(error instanceof Refusal)) throw error;
  console.error(`REFUSED: ${error.message}`);
  process.exit(1);
}
