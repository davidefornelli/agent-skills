---
name: loop-engineering
description: Runs a plan through a closed loop of subagents until a reviewer passes it - a planner splits the work into packages and waves, implementers work in parallel in their own git worktrees, a reviewer verifies in two stages, the planner revises the plan from the verdict, and the fixes run again. For Claude Code, Cursor and Antigravity CLI. Use when the user asks to execute a plan "in loop", with loop engineering, or with planner, implementers and reviewer. Not for small changes. Also sets up, checks and repairs what the loop needs on a machine - use when the user asks to install, configure, update or uninstall loop engineering, to change the model of the planner, an implementer or the reviewer, or to bring one of their agents into the loop as a specialist.
---

# Loop engineering

The main session is the **orchestrator**: it launches the subagents, merges their branches, runs
the full verification once per wave and keeps the loop's state. Implementing and judging belong to
the subagents. The orchestrator needs a strong model at high effort: on a smaller one, tell the
user once and go on.

## When not to use it

A loop costs 3 to 5 times a direct implementation. Do the work directly, and say why, when:
- the change is small (one package, a few files);
- no acceptance criterion can be a command with an expected result;
- the work is exploratory (the design is still open) or the folder is not a git repository.

## Roles

| Role | Subagent type | Writes |
| --- | --- | --- |
| Orchestrator | the main session | the loop state, merges |
| Planner | `loop-planner` | the plan file |
| Implementer | the type the wave calculator prints per package: `loop-implementer`, `loop-implementer-senior` or a specialist `loop-implementer-<name>` | its worktree and branch |
| Reviewer | `loop-reviewer`; a specialist `loop-reviewer-<name>` per extra stage the calculator prints | the verdict file |

Each role's model is the `model:` line of its agent file: launch these types without a model
argument. Each agent's own file holds its role's rules: your prompts carry the inputs listed below.

**Specialists** are the user's own agents adopted into the loop (`setup.md` in this
skill's folder says how): the `loop-implementer-<name>` and `loop-reviewer-<name>` types your subagent tool
offers. The plan assigns packages and extra review stages to them.

## Your harness

The loop is the same in Claude Code, Cursor and Antigravity CLI. Where the steps below say
*launch*, *resume*, *session id* or `<config>`, use your harness's column:

| | Claude Code | Cursor | Antigravity CLI |
| --- | --- | --- | --- |
| Launch a subagent | `Agent` tool, `subagent_type` | `Task` tool, `subagent_type` | `invoke_subagent`, `TypeName`, `Workspace: "inherit"` |
| In the background | `run_in_background: true` | `run_in_background: true` | always: reports arrive as messages |
| Its agent id | the id the tool returns | the id the tool returns | its `conversationId` |
| Resume the same agent | `SendMessage` to its agent id | `Task` with `resume` = its agent id | `send_message`, `Recipient` = its agent id |
| Session id | `$CLAUDE_CODE_SESSION_ID` | `$CURSOR_CONVERSATION_ID` | `$ANTIGRAVITY_CONVERSATION_ID` |
| `<config>` | `~/.claude` | `~/.cursor` | `~/.gemini/config` |
| Harness name in the lock | `claude-code` | `cursor` | `antigravity` |

In Antigravity the loop's worktrees are the only ones: launch every loop agent with `Workspace:
"inherit"` (its own `branch` or `share` workspace is not the package's worktree) and without
`Model` (its agent file sets it). Waiting is free: the next report wakes you, `manage_subagents`
with `list` shows who is still running.

## Setup (once per machine and harness)

Before the first launch of a session, run `node <this skill's folder>/install.mjs --check`. Exit 0:
go on. Otherwise show the user its output and set the machine up as `setup.md` in
this skill's folder says, then ask the user to
restart the harness. When your subagent tool does not offer the `loop-*` types after that, stop: the roles run on these agents only.

## Files

- **Plan**: the path the user gives, else `<repository>/plans/<slug>.md`. Its `json packages` block
  is the source of the waves.
- **State**: `<plan>.loop/state.json`, kept by `node <this skill's folder>/loop-state.mjs <plan>
  <command>` (written `state <command>` below). You change the state only through these commands:
  never edit the file, nor `state.md`, which the script rewrites beside it after every command for
  you to read at a resume and for the viewer. A refusal (exit 1) is a rule of the loop: do what
  the message says, never work around it. The commands:
  - `init --harness <harness name> --start <commit> --integration-branch <branch>
    --integration-worktree <path>`: starts the state and takes the lock (step 2);
  - `step <name> [what is at work]`: the step you are about to start, **before** you start it, so
    that whoever reads the state sees what is in progress. Names: `plan`, `contract`, `implement`,
    `merge`, `verify`, `review <stage>`, `decide`, `revise` (the planner on a failed verdict),
    `final`, `cleanup`. When you stop to ask the user: `--waiting "<the question>"`;
  - `wave "<label>" <ids>`: the packages of a wave, before they run. Label the waves `Wave 1`,
    `Wave 2`… A fix package joins the wave of the package it repairs; fixes asked by the final
    review go to the wave `Final fixes`;
  - `round "<label>"`: a new round for that wave, before its packages run or run again; it prints
    the round number. `round --final` before a final review;
  - `set <id> <status> [--branch b] [--worktree w] [--base c] [--agent id] [--commit c]
    [--note text]`: a package becomes `todo`, `running`, `merged` or `failed`;
  - `verdict <round>-<stage> --wave "<label>" [--judged <commit>] [--summary <text>]`: records a
    verdict file once the reviewer has written it (no `--wave` for the final stage);
  - `pass "<label>"`: the wave's packages are `passed`. `pass --final`: after a final review that
    passes, every package still `merged` is `passed`;
  - `note [--section findings|deferred|decisions] <text>`: your own findings, the minor findings
    that wait, what the user decided. Without a section: a line of the log;
  - `release`, `lock`, `close`, `show`: see below.
  A `state.md` without a `state.json` is a loop of an older version of this skill: finish it by
  hand, as its state file describes.
- **Verdicts**: `<plan>.loop/verdict-<round>-<stage>.md`.
- **Waves**: `node <this skill's folder>/plan-waves.mjs <plan> --done <merged and passed ids>
  --agents <the specialist types your subagent tool offers, comma-separated, or none>`.
  Run it before every wave and execute its first wave, with the implementer it prints per package;
  a `review after quality:` line is an extra review stage of that wave (step 6).
  `deferred` lines are informative; `error`, `blocked` or `unknown_scope` go back to the planner.
  A `fallback:` line is a specialist the plan names and this harness lacks: the package runs on
  `loop-implementer`, the stage is skipped. Tell the user, in the contract and in the final report.
- **View**: `node <this skill's folder>/loop-view.mjs <plan> --open` is the user's to run, in a
  terminal of their own. It serves a local, read-only page that follows the loop: the waves, each
  package's status and reviews, the dependency graph, the verdicts, the agents launched. Give them the command with the
  contract, and when they ask where the loop is.

## One orchestrator at a time

Claude Code, Cursor and Antigravity sessions can hand a loop over to each other through the state.
Before launching anything, run `state show`, and look for another state of the same plan
(`~/.claude/plans/*.loop/`, `~/.cursor/plans/*.loop/`). To resume your own loop: `state lock
--harness <harness name>`. It refuses a lock held by another session: ask the user, giving the
lock's `updated` age. Two orchestrators on the same worktrees destroy each other's work. With
their ok, `state lock --harness <harness name> --take-over`, then run `git worktree list` and `git
status` in each package worktree, and report uncommitted work before touching it. When you stop
before the end: `state release` (running packages go back to `todo`).

## The loop

1. **Plan.** Without a plan file, launch `loop-planner` with the user's request, `PLAN: <absolute
   path>`, `WAVES: node <this skill's folder>/plan-waves.mjs` and `SPECIALISTS:` followed by one
   line per specialist type, with its description (`SPECIALISTS: none` without any). Done when the
   wave calculator exits 0 on the plan with `--strict`.
2. **Contract.** On the first run of a plan, show the user the waves (packages, implementers,
   extra review stages, `fallback:` lines), the Execution setup and the round limit (default 3 per
   wave), and wait for their ok. Then create the integration branch and its worktree from the
   start commit, and the state: `state init`.
3. **Execute the wave.** `state wave`, `state round`, `state step implement`. Per package: `git
   worktree add -b <branch> <path> <integration head>`, then the install step, then `state set
   <id> running` with its branch, worktree, base and, once launched, its agent id. A `failed` package that runs again keeps its worktree and branch. Launch
   one implementer per package, all in one message, in the background. Each prompt gives: the plan
   path, the package id, `WORKTREE: <absolute path>`, `BASE: <commit the branch started from>`,
   one `VERIFY: <command>` line per command of the plan's fast check (none when it is `auto` or
   `none`), the branch, the round, the commit trailer (the attribution lines your harness or the
   project asks for, else `none`) and, for a fix or a rerun, the findings to close with their ids.
4. **Read each status line.**
   - `DONE`: go on. `DONE_WITH_CONCERNS`: the concerns go into the reviewer's prompt.
   - `NEEDS_CONTEXT`: answer from the plan or the code and resume the same agent; ask the user
     what only they can answer.
   - `BLOCKED`: `state set <id> failed`; record your own finding (below) quoting the report.
5. **Integrate.** `state step merge`. In the integration worktree, merge the wave's branches in
   the calculator's order (`git merge --no-ff <branch>`), each followed by `state set <id> merged
   --commit <its last commit>`. On a conflict: `git merge --abort`, `state set <id> failed`,
   record your finding. Then `state step verify` and run the full verification once,
   with nothing else running (in the background when it is long). A red check goes to the reviewer
   as it is; one that passes when its files run alone is recorded as `environment`.
   Your own findings get the id `R<round>-C<n>`, severity blocker, cause `plan`, and the evidence
   (the conflicting files, the implementer's words): `state note --section findings`.
6. **Review, two stages.** Before each stage `state step review <stage>`; after it `state verdict
   <round>-<stage> --wave "<label>" --judged <integration head>`. Launch `loop-reviewer` with
   `STAGE: spec`, `ROUND`, `PLAN`,
   `PACKAGES: <the wave's merged packages and their fixes>`, `WORKTREE: <integration worktree>`,
   `RANGE: <from>..<to>`, `VERDICT: <path>`, your notes (concerns, the verification's result) and,
   when earlier verdicts of the same stage and wave have open findings, `PREVIOUS: <their paths>`.
   RANGE is what that stage has not judged yet: the whole wave the first time, then the fix commits.
   - Spec FAIL: step 7 with that verdict.
   - Spec PASS: a new `loop-reviewer` with `STAGE: quality` and its own RANGE, VERDICT and
     PREVIOUS. On FAIL: step 7 with that verdict.
   - Quality PASS: the wave's extra stages, one after the other. A stage runs when it has not
     passed yet, or when the calculator printed it for the fix wave just merged. Launch the
     stage's agent (`loop-reviewer-<stage>`) with `STAGE: <stage>`, `PACKAGES: <the stage's
     packages and their fixes>` and its own RANGE, VERDICT and PREVIOUS. Every stage runs; step 7
     gets all their verdicts.
7. **Decide.** `state step decide`. Copy the verdicts' minor findings to the deferred ones (`state
   note --section deferred`), then:
   - Every verdict PASS and no `failed` package: `state pass "<label>"`. Next wave (step 3), or
     step 8 when the calculator has none left.
   - Otherwise: `state step revise` and launch `loop-planner` in revision mode (`PLAN`,
     `WAVES`, `ROUND`, `VERDICT: <each failing verdict>`, `MERGED: <merged and passed ids>`, your
     own findings). Rerun the calculator: fix packages come first, alone. Run them from step 3:
     `state wave` with the label of the wave they repair, then `state round` for it. Rounds count
     across the whole loop, so finding ids stay unique; a wave and its fixes share one limit.
   - Stop and ask the user (`state step decide --waiting "<the question>"`) when: `state round`
     refuses because the wave's limit is reached; a finding is NOT ADDRESSED in two rounds in a
     row; a finding needs a decision only they can take. One more round past the limit needs their
     ok: `state round "<label>" --extra`. When they tell you to go on to the next wave instead,
     the wave's packages stay `merged` until the final review.
8. **Final review.** `state round --final`, `state step final`. One `loop-reviewer` with `STAGE:
   final`, `RANGE: <start commit>..<integration head>`, every package, and the deferred findings;
   then `state verdict <round>-final`.
   - PASS: `state pass --final`.
   - FAIL: one revision by the planner, one fix wave (`state wave "Final fixes" <ids>`) through
     steps 3 to 6, then the final review once more. `state round --final` refuses a third one:
     report what is open and ask the user (`--extra` with their ok).
9. **Clean up.** `state step cleanup`. For every `passed` package: `git worktree remove <path>`
   and `git branch -d <branch>`, both without force; whatever they refuse stays and goes into the
   report, like the `failed` packages. The integration branch and its worktree stay for the user.
   Then `state close`: it ends the loop and releases the lock, and refuses while a package of the
   plan is not `passed` or the final review has not passed. When the user accepts the loop as it
   is: `state close --open "<what stays open and why>"`, and the same words go into the report.

## Guards

- Push, release, deploy and writes to live data or services belong to the user: the loop ends on
  the integration branch.
- Code changes come from implementers, verdicts from the reviewer, plan changes from the planner.
  A check you cannot get green goes back through the loop.
- One implementer per package; a merge conflict between two packages of a wave is a `plan` finding.
- Keep your own context small: read reports and verdicts, leave the diffs to the reviewer.
- The hooks back this up (logs in `<config>/hooks/logs/`):
  - `agent-guard`, at the launch of a loop agent, refuses an implementer (specialists included)
    without `WORKTREE:` and `BASE:`, and a model argument that contradicts the agent file. Fix
    the cause it names and launch the same type again.
  - `subagent-verify`, when an implementer stops, runs the fast check on the changes since BASE
    (the `VERIFY:` lines, else `<worktree>/.claude/verify-fast`, `.cursor/verify-fast` or
    `.agents/verify-fast`, else type check and `vitest related`) and sends the implementer back to
    fix a failure, at most twice. In Antigravity it runs when the implementer sends you its
    `STATUS: DONE` report and holds the report back until the check passes: the report you
    receive is the checked one. Log: `subagent-verify.jsonl`.
  - `subagent-audit` writes one line per finished subagent to `subagents.jsonl` (harness, type,
    model, seconds, tool calls, `session`).

## Final report to the user

Per package: passed or not, the round it passed in, its commits. The open findings and the
deferred ones left. Rounds used; time and tool calls per agent type (the audit log's lines whose
`session` is yours): with specialists, that is their comparison with the bundled agents. The
`fallback:` lines. Worktrees and branches left behind. What waits for the user: the merge of the
integration branch, release, data migrations.
