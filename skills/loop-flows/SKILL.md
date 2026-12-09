---
name: loop-flows
description: Designs and runs a custom flow of subagents - steps done by the agents the user names, alone or several at the same time, loops that repeat up to a number of rounds (one agent makes, another reviews), also one inside another, steps where the user is asked and decides (human in the loop), steps that run a skill such as loop-engineering or another flow, and branches that send the flow to a different step or loop by each step's outcome. Optionally, with herdr, a step can run as a session of another harness (Antigravity, Claude Code, Cursor, Codex) on its own model in a terminal pane. The user can draw the flow in the browser. For Claude Code and Cursor. Use when the user describes a flow, a pipeline or a loop of their own to design or to run ("an agent draws mocks, another reviews them, three rounds, then ask me"). For only executing one code plan with implementers in worktrees, use loop-engineering.
---

# Loop flows

A **flow** is a file the user and you write together: who does each step, which steps repeat and
how many times, where the user decides, and where the flow goes by each outcome. You, the main
session, are the **orchestrator**: you launch each step's agent, ask the user at their steps, and
move the flow with `loop-flow.mjs`. The work of a step belongs to its agent, never to you.

Written `flow <command>` below:

```bash
node <this skill's folder>/loop-flow.mjs <flow file> <command>
```

## The flow file

A Markdown file (ask where, default `flows/<name>.md`) with the user's own description on top and
one fenced block that opens with ` ```json flow `:

```json
{
  "name": "Settings page",
  "goal": "A settings page the user approved, built and tested.",
  "start": "design",
  "steps": {
    "design":  { "agent": "general-purpose", "task": "Search Mobbin for settings screens, then draw three HTML mocks in mocks/.", "next": "review" },
    "review":  { "agent": "frontend-reviewer", "task": "Open each mock in Chrome, test it, judge it against the goal.", "outcomes": { "pass": "approve", "fail": "design" } },
    "approve": { "human": true, "task": "Which mock do we build, and what should change?", "outcomes": { "approve": "build", "again": "design", "stop": "end" } },
    "build":   { "agent": "general-purpose", "task": "Build the mock the user chose.", "next": "end" }
  },
  "loops": {
    "mock": { "steps": ["design", "review"], "rounds": 3, "then": "approve" }
  }
}
```

- **A step** has an id and who does it, one of:
  - `"agent": "<subagent type>"` with a `task` (and an optional `"model"`);
  - `"human": true`, where `task` is the question for the user;
  - `"parallel": ["<step>", "<step>"]`: agents that work at the same time. Each branch is a step
    of its own with `agent` and `task`, and no `next`;
  - `"each": "<step>"` with `agent` and `task`: one agent for each item of the list that step
    left, at the same time. `{item}` in the task becomes the item; `"max"` is the most items it
    takes (10 without it), the rest is left out and you tell the user;
  - `"command": "<command>"`: the flow runs it itself, no agent. With the outcomes `pass` and
    `fail` it branches; with a `next` it goes on only when the command succeeds;
  - `"wait": "<command>"`: the flow waits for something outside it (CI, an approval, a deploy),
    ready when the command succeeds. `"every"` and `"timeout"` are minutes (2 and 60 without
    them); its outcomes are `ready` and `timeout`;
  - `"skill": "<skill>"` with a `task`: you do the step yourself, following that skill;
  - `"flow": "<flow file>"`: another flow, run to its end as one step.
- **Where it goes next**: `"next": "<step>"`, or `"outcomes"`, one step per outcome. This is the
  if / then / else: name the outcomes after what they mean (`pass`, `fail`, `needs-data`). `"end"`
  ends the flow.
- **A loop** lists its steps, first step first, with `rounds` and `then`. A step that leads back to
  the loop's first step starts a new round. When the rounds are used up the flow goes to `then`
  instead. Coming into a loop from outside starts its rounds again.
- **A loop inside another**: a second loop that lists some of the first one's steps. Two loops are
  apart, or one holds every step of the other.
- **One loop after another**: an outcome that leads to the first step of the next loop.
- `"reads": ["<step>"]` hands a step the last result of other steps. It always gets the result of
  the step before it and its own last one.
- `"vote"` on a `parallel` or `each` step says which outcome wins: `"majority"` (the one most
  agents wrote) or `"unanimous"` (theirs when all agree). When there is no such winner the outcome
  is `split`, if the step lists it: lead it to a human step to have the user decide.
- `"stage": "<name>"` on a step groups steps under a name the user sees while the flow runs
  ("Research", "Build"). Give one to every step of a long flow.
- `"notify": "<command>"`, on the flow itself: run when the flow stops at a human step, to reach a
  user who is away. It gets `FLOW_NAME`, `FLOW_STEP` and `FLOW_QUESTION` in its environment.
- `"rules": ["<sentence>"]`, on the flow itself: the quality rules of the whole work, told to every
  agent ("every new feature is tried in the browser before it passes"). A rule a command can
  measure (a coverage threshold) also goes in a `verify` or a `command` step, so that it is
  checked and not only promised; a rule that needs judgement gets a reviewer step whose task says
  what `pass` means.
- `"verify": ["<command>"]`, on the flow itself: checks run for every agent that works in a
  worktree, before its work is merged, with the step's own.
- `"verify": ["<command>"]` on a step done by agents or a skill: commands that fail when the work
  is not right (tests, a type check). `flow done` runs them and refuses to go on while one fails.
- `"worktree": true` on an agent step or a branch: that agent works in its own git worktree and
  branch. Give it to every agent that changes the repository, always to branches that write at the
  same time. See "Work in worktrees".
- `"run": { "harness": "<kind>", "model": "<model>", "args": ["<flag>"] }` on an agent step, a
  branch or an `each` step: the agent is not a subagent of this session but a session of that
  harness in a herdr pane, on that exact model. Optional, and only where herdr runs: see "Agents of
  other harnesses". `agent` is then the harness's own agent: a custom agent in agy (defined with
  `mainAgent: true`) or Claude Code, `default` in Cursor and Codex, which have none. The model goes
  in `run.model`, not in `model`; `args` are the harness's own flags (approvals, sandbox).
  `"pane": "<step>"` sends the step back to the panes of another step with the same harness,
  agent and model, so that the same agent goes on: a `fix` step done for each item of a review
  goes to the pane that built that item (the items are matched by their first word, `P2: …`).

What decides each kind's outcome, when the step has `outcomes`:

| Step | Its outcome |
| --- | --- |
| agent | the `Outcome:` line the agent wrote in its result file |
| human | the choice the user made |
| parallel, each | every agent writes one of the step's outcomes: the first outcome listed that any of them wrote wins. List the worst first: `{"fail": …, "pass": …}` fails when one fails. With `vote`, the majority or the unanimous one, else `split`. An `each` step with an empty list ends `empty` when it lists that outcome, else with its last one |
| command | `pass` when the command succeeds, `fail` when it does not |
| wait | `ready` when its command succeeds, `timeout` when the time is up |
| skill | the `Outcome:` line you write in the result file. With `"skill": "loop-engineering"` and `"plan": "<plan file>"` it is read from that plan's loop: `passed` (closed, every package passed) or `open` (closed with work left) |
| flow | the outcome of the other flow's last step, or `stopped` |

A circle of steps needs a loop with `rounds` or a human step in it: `check` refuses a flow that
could run without end. Paths (`plan`, `flow`) are from the folder you run in. `layout` is where the
user put the steps in the page: leave it as it is.

## Designing a flow

The user describes the flow in words and watches you draw it: the page shows every step and arrow
as you write it, and marks the flow as ready when you record a version.

1. **Open the designer first**, before any question: `flow design`. It opens the page in the
   user's browser and prints its address: tell them the address. Run it again at any time to learn
   what they did in the page since you last looked.
   One page server serves every flow of the machine, each at an address of its own
   (`/f/<project>/<flow>/`), with the list of them all at `/`: `flow design` and `flow view`
   start it when it is not running.
2. Ask what is missing from the user's description, and only that: who does each step, what makes
   a step go one way or the other, how many rounds, where they want to be asked, which steps
   change the repository and what proves their work (the project's test or check commands).
3. **Write the flow file in several saves**, in the order the flow runs: the first steps, then the
   next ones with their arrows, then the loops, then the rules and checks. Each save appears in
   the page, so one big save at the end shows the user nothing while you work. A save may be
   incomplete (`check` need not pass yet), but it is always valid JSON.
   - For each agent step use a subagent type your subagent tool offers. If a step needs tools (a
     browser, Mobbin, a database), choose a type that has them and name the tools in the `task`.
   - Write each `task` for an agent that knows nothing else: what to do, with what, what to make
     and where to put it, and what each outcome means ("`pass` when every mock works at phone
     width").
   - Steps that change the repository get `worktree` and `verify`; a flow that writes no code
     needs neither. Use a `command` step for what a command can decide, a `wait` step for what
     happens outside, `each` when the number of items is found on the way, `vote` for a jury.
   - Leave `layout` alone: it is where the user put the steps in the page.
4. `flow check`. Correct what it refuses.
5. **Record the version**: `flow version "<what this version is>"`. The page shows the flow as
   ready. Tell the user it is ready and what it holds, in a few lines.
6. **Suggest what would make the flow better.** The user described what they had in mind; you
   know every kind of step and option above, and the skills, subagent types and tools of this
   session. Read the flow you drew as its reviewer and offer three to six suggestions, the most
   useful first. Each one names the step or loop it is about, what to add or change with which
   component, and what it buys, in one or two lines the user can accept without knowing the
   file's format ("`build` changes the code but nothing proves it works: add the checks `npm
   test` and a coverage threshold of 90%, so the flow refuses work that fails them"). Look for:
   - work that is only promised: a step that writes code with no `verify`, a quality rule in
     words that a `command` step could measure (tests, branch coverage, lint, a type check);
   - a user interface nobody tries: no step that opens it in a browser as a user (a UAT step
     with the browser tools) before it passes;
   - agents that write at the same time, or change the repository, without `worktree`;
   - a judgement that rests on one agent where a jury would be safer (`parallel` with `vote`), or
     a maker that reviews its own work;
   - a costly or irreversible step with no human step before it, and a human step with no
     `notify` when the flow runs for long;
   - a number of items fixed in the flow that is only known on the way (`each`), something
     outside the flow it should wait for (`wait`: CI, a deploy, an approval);
   - a step whose work a skill or subagent type of this session does better than
     `general-purpose`: name it;
   - a long flow with no `stage` names, a loop with too few or too many `rounds`, a way out
     that is missing (what happens when the rounds are used up, or the user says stop).
   Suggest only what this flow needs: no suggestion for the sake of using a component. Put them
   to the user with your question tool, several choices allowed, and apply only the ones they
   pick, as in the next step. Suggest again after a large change, not after every version.
7. **Their feedback** comes in this session, as notes left in the page, or as a version they went
   back to there. Before you apply any feedback, know where they are: in Claude Code with the
   hooks installed, their message already carries what they did in the page; otherwise run `flow
   design`, which prints it. Then:
   - they went back to a version: the file holds that version again. Go on from it, never from
     the later one you remember; read the file again;
   - they changed the flow by hand: read the file again, complete what they drew (a missing task,
     an agent type), do not rearrange it;
   - they left notes: `flow notes` prints each note with the part it is about: the steps whole,
     the loops inside it, the arrows that come in and go out. Do what each note and their message
     ask, and only that. A note with no words only points at a part.
   Apply the change in the file, `flow check`, and record it: `flow version "<what changed>"`.
8. Start a run only when they say the flow is right.

`flow versions` lists the versions; `flow versions --restore <n>` puts one back in the file when
they ask you to, in words, to go back. The versions are in `<flow>.versions/`.

The page's **Design** tab is also an editor: the user can add steps, connect them, wrap them in
loops and save, or draw a flow from nothing. What they save is recorded as a version of theirs.

## Running a flow

1. `flow start`. It prints the first step. `flow next` prints the current step again at any time,
   also in a new session: the run is in `<flow>.run/`.
2. Do what the step says, and only that:
   - **LAUNCH**: launch that subagent type with the prompt printed, whole. Add nothing that
     changes the task. Do not do the step yourself, and do not launch a different type because
     this one is missing: tell the user.
   - **LAUNCH … TOGETHER**: launch every listed subagent in one message, each with its own
     prompt, and wait for all of them.
   - **THE FLOW RUNS THIS STEP ITSELF** (a command): run `flow done`, with a timeout as long as
     the step says. Do not run the command by hand.
   - **THE FLOW WAITS**: run `flow done` to check. While it refuses with "not ready yet", wait
     the minutes it says without launching anything, and run it again, until it goes on.
   - **THE LIST IS MISSING**: the step before did not leave its list. Resume its agent and have
     it add the `json items` block to its result file, then `flow next`.
   - **DO THIS YOURSELF**: load the named skill and follow it for the task. With a plan of
     loop-engineering, run that loop to its `close`: this flow reads the result from its state.
   - **RUN THE FLOW**: start the other flow with the command printed and follow it step by step
     to its end, then come back.
   - **ASK THE USER**: put the question and the choices to them with your question tool, with a
     short summary of the results they are judging and where the files are. Wait. Never choose
     for them, also when the answer looks obvious or they are away. When they may be away and the
     step says the flow's `notify` command did not tell them, tell them with your notification
     tool, when you have one.
3. `flow done` when the step is done: the outcome is read from where the table above says, not
   from you. `flow done <choice> --note "<their words>"` for the user's step: the note is what the
   next agent reads as their feedback, so keep their words.
4. It prints the next step. Repeat from 2 until it says the run has ended, then tell the user what
   was made and where.

### Work in worktrees

At the first step with `worktree`, the flow makes the run's branch `flow/<name>/run` from the
commit the repository is at, in a worktree next to the repository (`<repository>-worktrees/`). Run
the flow from the repository its agents change. Uncommitted changes of the user's checkout are not
in it: tell them before you start.

- Each such agent gets a worktree and branch of its own from the run's branch, as `WORKTREE:` and
  `BASE:` lines in its prompt. It commits there. Its `VERIFY:` lines are the step's checks.
- `flow done` refuses work that is not committed, runs the checks in the agent's worktree, then
  merges its branch into the run's branch and removes the worktree. The next agents start from there;
  the steps without a worktree are told where the work so far is, to read and test it.
- When two agents changed the same lines, `done` refuses with the files and the command to merge
  by hand: tell the user, and settle it only as they say.
- A check that fails: resume that agent with the output and have it repair its work. Never
  weaken or remove a check to get past it: a wrong check is the user's to change.
- At the end the work is on the run's branch. Never merge it into the user's branch, and never
  push it, unless they ask.

### Agents of other harnesses

A step with `run` is done by a session of another harness in a herdr pane, on its own model:
agy on Gemini 4 Neon builds, agy on Argon reviews, Claude, Cursor and Codex give a second opinion.
It needs this session to run inside herdr; `start` refuses such a flow otherwise. Without `run`
nothing here applies.

- `next` prints **RUN IN A PANE** (or **RUN IN PANES** for branches and items): launch no
  subagent. Run `flow pane`, in the background when your harness can: it opens a herdr tab for the
  run, starts each session in a pane with the step's agent, model and flags, hands it the prompt
  `next` printed (in a file next to the result) and waits until each has written its result. Then
  `flow done`, as for any step. A parallel step that mixes subagents and panes: launch the
  subagents and run `pane` at the same time.
- When the step comes back (a loop's next round, a fix) `pane` goes back to the same pane, and its
  agent keeps what it did before. Where the rules say to resume an agent (a failed check, a missing
  outcome): `flow pane --message "<what to do>"`.
- `pane` stops and says so when a session waits for something only the user can answer: trusting
  a folder, signing in, approving a command. Tell the user which pane and what it asks, have them
  answer there, then run `pane` again. Never answer it yourself. Each harness asks to trust a new
  folder once; `args` can avoid it where the harness has a flag for it (Cursor `--trust`), with the
  user's ok.
- Panes close when the flow can no longer come back to a step that uses them, and all of them at
  the end or at `stop`; `flow pane --close` closes them by hand.
- Antigravity's agents for these steps, `flow-planner`, `flow-implementer` and `flow-reviewer`,
  come with `node <this skill's folder>/install.mjs --target antigravity` (a plugin in
  `~/.gemini/config/plugins/loop-flows`): a planner that leaves its packages as the list of an
  `each` step, an implementer that works in its worktree, a reviewer that leaves the fixes per
  package. `templates/engineering-agy.md` in this skill's folder is a whole flow with them: plan on
  Gemini 4 Argon, build on Neon in parallel, review on Argon, fixes back in the builders' panes, at
  most three rounds, then the user. Offer it when the user wants a code change done this way: copy
  it into their `flows/`, fill in the goal and the checks with them.

### One session at a time

The session that starts or resumes a run holds it. `next`, `done` and `stop` from another session
are refused, with the time the holder last moved the run: ask the user whether that session is
still at work, and only with their ok run `flow lock --take-over`.

### The launch guard

`node <this skill's folder>/install.mjs` (once per machine, `--check` to see, `--uninstall` to
remove; restart the harness after) installs a hook that refuses the launch of a step's agent with
another subagent type, another model, or a prompt without the step's task or worktree. Do what its
message says: launch the step as `next` prints it. In Claude Code it also installs the hook that
adds to the user's message what they did in the designer. Offer the install to the user the first time
they run a flow whose steps name agents; the flows run without it too.

A refusal (exit 1) is a rule of the flow, and its message says what to do instead: do that. Do not
edit `state.json` or a result file to get past it. If an agent wrote no outcome or a wrong one,
resume that agent and have it correct its file.

The user may change the flow file while it runs (a different task, more rounds, a new branch): run
`flow check`, then go on. `flow stop "<reason>"` ends a run where it is; `flow start --new` runs
the flow again and keeps the old run aside in `<flow>.run-<n>/`.
