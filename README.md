# agent-skills

Agent skills by Davide Fornelli, installable with [skills.sh](https://skills.sh).

## loop-engineering

For Claude Code, Cursor and Antigravity CLI. Runs a plan through a closed loop of subagents until a reviewer passes
it: a planner splits the work into packages and waves, implementers work in parallel in their own
git worktrees, a reviewer verifies in two stages (spec, then quality), the planner revises the plan
from the verdict, and the fixes run again. It costs 3 to 5 times a direct implementation: it is
meant for large changes with checkable acceptance criteria, not for small ones.

```bash
# Claude Code (use -a cursor for Cursor, -a antigravity for Antigravity CLI)
npx skills add davidefornelli/agent-skills --skill loop-engineering -a claude-code -g
```

Cursor also reads `~/.claude/skills`: with both harnesses on one machine, install the skill once.
Antigravity reads only `~/.gemini/config/skills`: install it there too, or link that folder to
the copy you already have.

Then install the subagents and hooks the loop relies on (once per machine), and restart the
harness. Either ask the agent ("set up loop engineering": the skill asks
which harness and which models, and verifies the result), or run the installer yourself:

```bash
cd ~/.claude/skills/loop-engineering    # -a cursor: ~/.agents/skills/…, -a antigravity: ~/.gemini/config/skills/…
node install.mjs --dry-run              # preview
node install.mjs                        # every harness found on the machine
node install.mjs --check                # what is installed, exit 0 when ready
```

| Installed | Claude Code | Cursor | Antigravity CLI (one plugin: `~/.gemini/config/plugins/loop-engineering/`) |
| --- | --- | --- | --- |
| `loop-planner`, `loop-implementer`, `loop-implementer-senior`, `loop-reviewer` | `~/.claude/agents/` | `~/.cursor/agents/` | the plugin's `agents/` |
| hooks `agent-guard`, `subagent-verify`, `subagent-audit` | `~/.claude/hooks/loop-engineering/` | `~/.cursor/hooks/loop-engineering/` | the plugin's `hooks/` |
| hook entries | `settings.json`: PreToolUse on Agent, SubagentStop | `hooks.json`: subagentStart, subagentStop | the plugin's `hooks.json`: PreToolUse on invoke_subagent and send_message, Stop |
| your specialists (`--adopt`): `loop-implementer-<name>`, `loop-reviewer-<name>` | `~/.claude/agents/` | `~/.cursor/agents/` | the plugin's `agents/` |

### Choosing the models

The agents are named after their role, not after a model. Each role runs on the `model:` line of
its agent file, which you set with the installer or by hand; a later install keeps it.

| Role | Agent | Claude Code default | Cursor default | Antigravity default |
| --- | --- | --- | --- | --- |
| `planner` | `loop-planner` | `opus` | `inherit` | `inherit` |
| `implementer` | `loop-implementer` (most packages) | `sonnet` | `inherit` | `inherit` |
| `senior` | `loop-implementer-senior` (risky packages, second fixes) | `opus` | `inherit` | `inherit` |
| `reviewer` | `loop-reviewer` | `opus` | `inherit` | `inherit` |

```bash
node install.mjs --target claude --model implementer=haiku --model senior=sonnet
node install.mjs --target cursor --model planner=<id> --model implementer=<id>   # ids: cursor-agent --list-models
node install.mjs --target antigravity --model planner=pro            # inherit, flash or pro
```

`inherit` follows the model of the conversation that launches the agent. Antigravity takes only
`inherit`, `flash` and `pro` (its own tiers): to run the loop on a given model, start the
orchestrator on it (`agy --model gemini-4-argon-high`) and leave the roles on `inherit`.

### Your own agents as specialists

An agent you already have (a frontend developer, a security auditor, a CI expert) can join the
loop next to the bundled ones, as an implementer the plan gives packages to or as an extra review
stage after quality:

```bash
node install.mjs --target claude --adopt frontend-dev=implementer:frontend
node install.mjs --target claude --adopt security-auditor=reviewer:security
```

Each `--adopt <agent>=<role>[:<name>]` writes a generated copy, `loop-implementer-frontend` or
`loop-reviewer-security`, next to your agent, which stays as it is. The copy is the role's rules
from the skill (worktree, commits, report, verdict format) followed by your agent's text, with its
model and tools; where the two disagree, the loop's rules win. Your agent stays the source: edit
it, run the installer again, and the copy follows (`--check` warns when it is out of date). The
planner sees the specialists and assigns them in the plan; the planner itself and the spec,
quality and final reviews stay the bundled agents. To drop a specialist, delete its file.

Before anything is launched, the loop shows you the waves with each package's implementer and the
extra review stages, and waits for your ok. A plan that names a specialist the harness does not
have still runs: the standard implementer takes the package, or the review stage is skipped. The
loop says so with a `fallback:` line, both when it asks for your ok and in its final report.

To compare a specialist with the bundled agents, read the final report: it gives the time and the
tool calls per agent type. The numbers come from `hooks/logs/subagents.jsonl` in `~/.claude`,
`~/.cursor` or `~/.gemini/config`, one line per finished subagent (type, model, seconds, tool
calls; in Antigravity one line per turn of a subagent that is resumed).

Asking the agent to adopt one does the same, and it first reads the agent for instructions that
fight the loop (pushing, asking the user for confirmation, its own worktree isolation).

Other options: `--project <dir>` copies only the agents, specialists included, into a project (`<dir>/.cursor/agents` or
`<dir>/.claude/agents`; the Cursor CLI loads subagents only from its workspace; with `--target
antigravity` the whole plugin goes into `<dir>/.agents/plugins/`), `--force` replaces
agents you edited (keeping their model) and deletes those of older versions, `--with-permissions`
adds `permissions.ask` in Claude Code for `git push`, `npm publish`, `git reset --hard`, `git
branch -D` and `git clean -f`, `--uninstall` removes the hooks, their entries, the unedited
agents and the adopted copies. The installer touches only its own hook entries and backs the hook file up first. Requires
`node` and `git`.

### Waves without a task tracker

The plan is one Markdown file. Its packages sit in a fenced `json packages` block, and
`plan-waves.mjs` (no dependencies) turns them into the execution order:

````markdown
```json packages
[
  { "id": "P1", "title": "Add the parser", "touches": ["src/parser.ts"], "blocked_by": [] },
  { "id": "P2", "title": "Use the parser in the CLI", "touches": ["src/cli.ts"], "blocked_by": ["P1"], "implementer": "senior" },
  { "id": "P3", "title": "Docs", "touches": ["docs/**"], "priority": "low" },
  { "id": "P4", "title": "Login form", "touches": ["web/login/**"], "implementer": "frontend", "review": ["security"] }
]
```
````

```bash
node ~/.claude/skills/loop-engineering/plan-waves.mjs plans/my-plan.md            # all the waves
node ~/.claude/skills/loop-engineering/plan-waves.mjs plans/my-plan.md --done P1  # what is next
```

```text
plans/my-plan.md: 4 packages, 0 done, 4 to run in 2 waves
wave 1:
  P1  Add the parser  [loop-implementer]
  P4  Login form  [loop-implementer-frontend]
  P3  Docs  [loop-implementer, low]
  review after quality: loop-reviewer-security on P4
wave 2:
  P2  Use the parser in the CLI  [loop-implementer-senior]
```

A package waits for its `blocked_by`; two packages whose `touches` overlap (same file, a directory
and a file in it, matching globs) never share a wave; `priority` orders a wave; a package with
`fixes` repairs another one and runs before anything else; `"implementer": "senior"` sends a
package to the senior implementer, and so does the second fix of the same package;
`"implementer": "<name>"` sends it to a specialist and `"review": ["<name>"]` adds a specialist's
review stage, which the package's fixes inherit. `--agents <types|none>` says which specialists
the harness has: a missing one becomes a `fallback:` line (the standard implementer runs the
package, the stage is skipped). `--json` gives the same result to a program, `--strict` refuses
packages without `touches`.

### Watching a loop

`loop-view.mjs` shows in the browser how far a loop is. Run it in the repository
the loop works on, in a terminal of your own:

```bash
node ~/.claude/skills/loop-engineering/loop-view.mjs --open                  # the loops of this repository
node ~/.claude/skills/loop-engineering/loop-view.mjs plans/my-plan.md --open # one plan
```

The page follows the loop by itself. It shows:
- where the loop is in its own flow (plan, implement, merge and verify, spec review, quality
  review, decide, final review), with one sentence on what is happening and on which packages;
- the wave at work, then the waves still to come, then the earlier ones, folded;
- each package with its status (to do, running, merged, passed, failed), its implementer, what it
  fixes and the result of each review stage. Point at a package to see what it waits for and what
  waits for it; click it for its branch, worktree, commits and files;
- the same packages as a graph (the Graph tab): an arrow from each package to the ones that wait
  for it, dashed towards its fixes, the packages at work ringed;
- the graph in space (the Graph 3D tab), with every connection of the plan drawn and lights
  running along those of the packages at work;
- the loop as a city (the City 3D tab): each wave a platform along a road, each package a tower
  coloured by its status, the packages at work under a beam of light;
- the two 3D tabs alone load libraries, from cdn.jsdelivr.net, when one is first opened: three.js,
  and 3d-force-graph for the graph;
- the reviews, newest first, with the failed packages and the findings by severity;
- the agents the loop launched, with their time and tool calls.

The viewer only reads: the plan's `json packages` block, `<plan>.loop/state.md` (its tables and
its `Step` line, written by `loop-state.mjs`), the verdict files and the hooks' audit log. It listens on `127.0.0.1` only (`--port` to choose the
port). `--json` prints the same data once, for a script.

### The state of a loop

The orchestrator does not write the loop's state by hand. Every change goes through
`loop-state.mjs` (no dependencies), which keeps `<plan>.loop/state.json` and rewrites a readable
`state.md` beside it after every command:

```bash
node ~/.claude/skills/loop-engineering/loop-state.mjs plans/my-plan.md show    # where the loop is
```

The script refuses what the loop does not allow, and says what to do instead:
- a status that does not exist, or a package the plan does not have;
- a round past a wave's limit (default 3) without `--extra`, which stands for your ok;
- a wave marked passed without a spec and a quality verdict that pass. The result is read from
  the verdict file, not from what the orchestrator says;
- a change by a session that does not hold the lock;
- a loop closed while a package of the plan has not passed or the final review has not passed.
  `close --open "<what stays open>"` closes it as it is, and the words go into the report.

So a finished loop reads as finished, and one that stopped half way says where. A loop started by
an older version of the skill has only a hand-written `state.md`: it is finished by hand.

### The implementers' fast check

When an implementer stops (in Antigravity: when it sends its report), a hook runs a fast check in
its worktree and sends it back to fix a failure. The check is, in order: the commands the plan
names (passed as `VERIFY:` lines), the commands in `<worktree>/.claude/verify-fast`,
`.cursor/verify-fast` or `.agents/verify-fast` (one per line), or
`tsc` plus `vitest related` when the project uses them. After two failed attempts the implementer
stops and the reviewer sees the result.

## loop-flows

For Claude Code and Cursor. A flow of your own, designed in words and run step by step: agents you
name do the steps, some steps repeat in a loop up to a number of rounds, some steps are yours
(the flow stops and asks you), and each step's outcome chooses where the flow goes next.

```bash
npx skills add davidefornelli/agent-skills --skill loop-flows -a claude-code -g
```

Describe the flow to the agent ("an agent searches Mobbin and draws three mocks, another opens
them in Chrome and reviews them, at most three rounds, then ask me; if I approve, build it"). It
writes the flow as a `json flow` block in a Markdown file:

```json
{
  "name": "Settings page",
  "start": "design",
  "steps": {
    "design":  { "agent": "general-purpose", "task": "Search Mobbin, draw three mocks in mocks/.", "next": "review" },
    "review":  { "agent": "frontend-reviewer", "task": "Open each mock in Chrome and judge it.", "outcomes": { "pass": "approve", "fail": "design" } },
    "approve": { "human": true, "task": "Which mock do we build?", "outcomes": { "approve": "build", "again": "design", "stop": "end" } },
    "build":   { "agent": "general-purpose", "task": "Build the chosen mock.", "next": "end" }
  },
  "loops": { "mock": { "steps": ["design", "review"], "rounds": 3, "then": "approve" } }
}
```

- `outcomes` is the if / then / else: one step per outcome, with the names you choose.
- A loop repeats while a step leads back to its first step, up to `rounds`; then the flow goes to
  `then`. An outcome that leads to another loop's first step runs one loop after another. A loop
  that lists some steps of another loop runs inside it.
- A `human` step is yours: the agent asks, waits, and records your choice and your words, which
  the next agent reads as feedback.
- `"parallel": ["mock-a", "mock-b"]` runs several agents at the same time and goes on when all
  have finished. With outcomes, the first one listed that any of them wrote wins.
- `"skill": "loop-engineering", "plan": "plans/x.md"` runs a plan through loop-engineering as one
  step: its outcome, `passed` or `open`, is read from that loop's state. Any other skill works
  the same way, with the outcome the orchestrator writes.
- `"flow": "flows/other.md"` runs another flow as one step.
- `"run": { "harness": "agy", "model": "gemini-4-neon-high" }` (optional, needs the terminal
  multiplexer herdr) runs a step as a session of another harness in a
  terminal pane, on that exact model: Antigravity, Claude Code, Cursor or Codex, side by side in one
  flow. The flow starts each session in a herdr tab of its own, hands it the step's prompt, waits
  for its result, goes back to the same pane when the step comes back in a loop, and closes the
  panes when it is done with them:

  ```json
  "build":  { "agent": "builder", "task": "…", "worktree": true, "run": { "harness": "agy", "model": "gemini-4-neon-high" }, "next": "review" },
  "review": { "agent": "judge", "task": "…", "run": { "harness": "agy", "model": "gemini-4-argon-high" }, "outcomes": { "pass": "end", "fail": "build" } },
  "second": { "agent": "default", "task": "…", "run": { "harness": "codex", "args": ["-a", "never"] }, "next": "end" }
  ```

  In agy the agent is a custom agent defined with `mainAgent: true`; Cursor and Codex have no
  custom agents (`"agent": "default"`). A session that asks something only you can answer (trusting
  a folder, signing in) stops the step until you answer it in its pane. `"pane": "build"` in a
  step's `run` sends it back to the panes of `build`: a fix goes to the agent that built that
  package.

  `node ~/.claude/skills/loop-flows/install.mjs --target antigravity` installs three agy agents for
  these steps (`flow-planner`, `flow-implementer`, `flow-reviewer`), and
  `skills/loop-flows/templates/engineering-agy.md` is a ready flow with them: plan on Gemini 4
  Argon, packages built in parallel on Neon, review on Argon, fixes back in the builders' panes,
  three rounds at most, then you.
- `"each": "list-screens"` runs one agent for each item of the list that step left (`"max"` caps
  how many): for work whose size is found on the way.
- `"command": "npm test"` is a step the flow runs itself, with no agent: `pass` or `fail`.
- `"wait": "gh pr checks --required"` waits for something outside the flow, checking every few
  minutes up to a timeout: `ready` or `timeout`.
- `"vote": "majority"` (or `"unanimous"`) on a step done by several agents makes it a jury; when
  they do not agree the outcome is `split`, which can lead to a step of yours.
- `"stage": "Build"` groups steps under a name shown while the flow runs, and `"notify":
  "<command>"` on the flow runs a command of yours when the flow stops to ask you.
- `"verify": ["npm test"]` on a step: the flow does not go on while one of these commands fails.
- `"rules"` and `"verify"` on the flow itself are its quality rules: sentences every agent is told,
  and commands run for every agent that works in a worktree (a coverage threshold, the tests).
- `"worktree": true` on an agent step: that agent works in its own git worktree and branch. When
  the step is done its commits are merged into the run's branch (`flow/<name>/run`, in a worktree
  next to the repository), never into yours, and agents that work at the same time do not
  overwrite each other.

One session moves a run at a time: a second one is refused until you say it may take over. An
optional hook refuses the launch of a step's agent with another subagent type, model or prompt
than the step's:

```bash
node ~/.claude/skills/loop-flows/install.mjs          # Claude Code and Cursor; --check, --uninstall
```

### Drawing and watching a flow

When you ask the agent for a flow, it opens the designer in your browser and draws there while
you watch: each step and arrow appears as it is written, and the page says when the flow is
ready. Answer in the session, or leave notes on parts of the flow in the page. Every round is
recorded as a version (the Version menu at the top of the page): pick one to go back to it, and
the agent goes on from there. You can open the page yourself too:

```bash
node ~/.claude/skills/loop-flows/loop-flow.mjs flows/settings.md view --open
```

One page server serves every flow of the machine, whatever session or project it belongs to.
`http://127.0.0.1:4748/` lists them all, the ones that wait for you first, and each flow has an
address of its own, `/f/<project>/<flow>/`. It starts when a flow is first opened and stays up;
`LOOP_FLOWS_PORT` changes the port.

- **Run** follows a run: the step at work, the round of each loop, the arrows taken, and each
  step's result.
- **Design** is an editor. Add steps from the left, drag from a step's dot to another step to
  connect them (dropped on the empty canvas, it makes a new step), shift-click some steps and
  press Loop to repeat them, and fill each step in on the right. Drag the end of an arrow to
  another step to point it there; click an arrow and press Delete to remove it. Dragging a loop
  by its name moves its steps. Undo, redo, save. It writes the `json flow` block of the file and
  leaves the rest of the file alone. On a file that does not exist yet you start from an empty
  canvas.

The canvas is drawn with [React Flow](https://reactflow.dev). React and React Flow come with the
skill, as one file in `vendor/` (their licences are in `vendor/LICENSES.md`, and
`vendor/README.md` says how the file is made): the page loads nothing from the network and
nothing has to be installed or built. It listens on `127.0.0.1` only, and only the page it served
can save; `--read-only` turns saving off.

The run is moved by `loop-flow.mjs` (no dependencies), not by the agent's memory: it says which
step is next, counts the rounds, and keeps each step's result in `<flow>.run/`. It refuses a flow
that could run without end, a step recorded before its agent wrote a result, and an outcome that
differs from the one written.

The editor and the format borrow from [OpenAI's agent builder](https://mobbin.com/screens/b2658a5e-6cc1-4260-b2bc-874e257ee261)
(a palette of step kinds), [AirOps](https://mobbin.com/screens/019b71bc-e538-4054-afab-0cf729a580a9)
(a loop as a box around its steps), n8n (a dot per outcome), AWS Step Functions and XState
(parallel branches that join), and [Archon](https://github.com/coleam00/Archon) (a flow as a step).
