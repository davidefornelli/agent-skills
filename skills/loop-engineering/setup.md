# Loop engineering: setup

How to set up, check and repair what the loop needs on a machine: its subagents and hooks in
Claude Code, Cursor and Antigravity CLI, the model of each role, and the user's own agents adopted
as specialists.

Everything goes through one script, `install.mjs`, in this skill's folder. `node install.mjs
--help` lists every option; it needs `node` and `git`.

The script installs, per harness, four agents (`loop-planner`, `loop-implementer`,
`loop-implementer-senior`, `loop-reviewer`) into `<config>/agents` and three hooks into
`<config>/hooks/loop-engineering`, registered in `settings.json` (Claude Code, `~/.claude`) or
`hooks.json` (Cursor, `~/.cursor`). It touches only its own hook entries, backs the hook file up
(`<file>.bak-loop-engineering`), and keeps the model of every agent already installed. It also
writes the specialists: the user's own agents adopted into the loop (section Specialists).

In Antigravity CLI everything is one plugin, `~/.gemini/config/plugins/loop-engineering`: the
agents in its `agents/`, the hooks in its `hooks/` and its own `hooks.json` (PreToolUse on
`invoke_subagent` and `send_message`, Stop). The user's `~/.gemini/config/hooks.json` is not
touched; `agy plugin disable loop-engineering` switches the loop's agents and hooks off together.

## Set up

1. **Check.** `node install.mjs --check`. Read which harness is installed, each role's model, and
   the `FAIL` and `warn` lines. Exit 0 and nothing the user wants changed: report and stop.
2. **Ask the user**, in one round, only what the check leaves open:
   - the harness: Claude Code, Cursor, Antigravity CLI, or several (default: each one found on the
     machine);
   - the model of each role (table below), or the defaults;
   - Cursor CLI (`cursor-agent`): the projects where they run loops from it;
   - Claude Code: whether to add the confirmation rules (`--with-permissions`);
   - on a first install, the user's other agents (the check's `note` line): whether one joins the
     loop as a specialist.
3. **Preview.** Run the install command with `--dry-run` and show the lines that are not `=`.
   Lines: `+` new, `~` changed, `=` unchanged, `-` removed, `!` needs a decision (below).
4. **Install.** The same command without `--dry-run`, once per harness when models are given:
   `node install.mjs --target <claude|cursor|antigravity> [--model <role>=<model> ...] [--adopt ...]`.
5. **Verify.** `node install.mjs --check --target <each harness set up>` exits 0 and prints the
   models the user chose. Then tell the user to restart the harness: agents and hooks load at
   start. Antigravity also needs the skill where it looks (the check warns otherwise): `npx skills
   add davidefornelli/agent-skills --skill loop-engineering -a antigravity -g`, or a link
   `~/.gemini/config/skills/loop-engineering` to the copy installed for another harness.

## Models

| Role | Agent | Wants | Claude Code default | Cursor default | Antigravity default |
| --- | --- | --- | --- | --- | --- |
| `planner` | `loop-planner` | the strongest model, high effort | `opus` | `inherit` | `inherit` |
| `implementer` | `loop-implementer` | a fast, cheaper model: most packages | `sonnet` | `inherit` | `inherit` |
| `senior` | `loop-implementer-senior` | a strong model: risky packages, second fixes | `opus` | `inherit` | `inherit` |
| `reviewer` | `loop-reviewer` | the strongest model, high effort | `opus` | `inherit` | `inherit` |

- Claude Code takes `opus`, `sonnet`, `haiku`, `inherit` or a full model id.
- Cursor takes `inherit` (the model of the conversation that launches the agent) or an id from
  `cursor-agent --list-models`. With `inherit` everywhere, `loop-implementer` and
  `loop-implementer-senior` run on the same model: offer the user two different ones.
- Antigravity takes only `inherit` (the model the orchestrator was started with, `agy --model
  <id>`), `flash` and `pro` (Antigravity's own tiers, today Gemini 4 Hydrogen), in the agent file
  and in `invoke_subagent` alike: it ignores an agent with any other model, so a model id such as
  `gemini-4-neon-high` cannot be set per role. With `inherit` everywhere the whole loop runs on
  the orchestrator's model: choose that model when starting `agy`.
- The choice is the `model:` line of `<config>/agents/<agent>.md` (Antigravity:
  `~/.gemini/config/plugins/loop-engineering/agents/<agent>.md`). Change one role later with
  `node install.mjs --target <harness> --model <role>=<model>`, or edit that line; in Claude Code
  the `effort:` line works the same way. A later install keeps both.
- A specialist runs on the `model:` of the agent it is adopted from: change it there.

## Specialists

A specialist is one of the user's own agents (a file in `<config>/agents`) adopted into the loop,
so a plan can give it packages (`"implementer": "frontend"`) or an extra review stage after
quality (`"review": ["security"]`). `--adopt <agent>=<implementer|reviewer>[:<name>]` writes
`loop-<role>-<name>.md` next to the original, which stays. The copy is generated: the role's rules
from the skill, then the original's text, model and tools. The original is the source: edits go
there, and every install run writes the copy again.

1. **Choose the role and the name.** Implementer: an agent that writes code in one area (frontend,
   migrations, CI). Reviewer: an agent that judges one aspect (security, accessibility,
   performance). The planner and the spec, quality and final stages stay the bundled agents'. The
   name is the word a plan will say: short, lowercase, the same in every harness. Taken:
   `standard`, `senior`, `sonnet`, `opus` for implementers; `spec`, `quality`, `final` for
   reviewers.
2. **Read the original and report conflicts** before adopting. In the copy the loop's rules win
   over the original's text, but the user should know what gets overruled, and front matter is
   copied as it is. Look for:
   - text that pushes, releases, deploys or writes to live services; that asks the user to
     confirm; that works on the main branch or picks its own folder; that launches subagents;
   - front matter that changes where or how the agent runs (`isolation`, `permissionMode`,
     `background`, `hooks`): the loop gives each implementer its worktree. The user removes the
     line from the original, or the agent stays out;
   - a description that does not say what the agent is for: the planner assigns work from it.
3. **Preview** with `--dry-run`. The installer refuses an implementer that cannot both edit files
   and run commands (adopt it as a reviewer), and says what it changes for a reviewer (`Bash` and
   `Write` added in Claude Code, `readonly` dropped in Cursor, `run_command` and `write_to_file`
   added in Antigravity: it writes a verdict file). In Antigravity the originals are the user's
   agents in `~/.gemini/config/agents` (`<name>.md` or `<name>/agent.md`) and the copies go into
   the plugin; an original whose model is not `inherit`, `flash` or `pro` is refused. Show these
   lines to the user.
4. **Adopt** once per harness, then `--check`: `ok loop-<role>-<name>  model: …  (adopted from …)`.
   Restart the harness.

Later:
- **`warn` out of date**: the original or the skill changed. Run the install again.
- **`warn` its original is gone**: the copy still works. Restore the original, or delete the copy.
- **Drop a specialist**: delete `loop-<role>-<name>.md`. A plan that still names it falls back to
  the standard implementer, or skips the stage, and the loop tells the user.
- **Compare** a specialist with the bundled agents: `<config>/hooks/logs/subagents.jsonl` has one
  line per finished subagent (type, model, seconds, tool calls).

## Cases

- **`!` an agent differs from the bundled one.** The user edited it, or it comes from an older
  version. Show the difference (`diff <installed> <skill>/agents/<name>.md`, below the front
  matter). Edited on purpose: leave it. Otherwise add `--force`: it replaces the text and keeps the
  model.
- **`!` agents of an older version** (`loop-implementer-sonnet`, `loop-implementer-opus`): no
  longer used; `--force` deletes them. Plans that say `"implementer": "sonnet"` or `"opus"` still
  run, with a warning: the new values are `standard` and `senior`.
- **Update.** After updating the skill (`npx skills update`), run the set-up steps again: the check
  shows hooks out of date, the install refreshes them.
- **Cursor CLI.** `cursor-agent` loads subagents only from its workspace. Per project:
  `node install.mjs --target cursor --project <dir>` copies the agents to `<dir>/.cursor/agents`
  with the models of the user's copies, specialists included. Hooks stay in `~/.cursor`. Ask
  before adding files to a repository other people share.
- **Cursor sees two loop-engineering skills** (a `warn` of the check): Cursor reads
  `~/.cursor/skills`, `~/.claude/skills` and `~/.agents/skills`. Keep one copy; ask the user before
  deleting the other.
- **Confirmation rules.** `--with-permissions` adds `permissions.ask` in Claude Code for `git
  push`, `npm publish`, `git reset --hard`, `git branch -D` and `git clean -f`. Cursor has no
  equivalent here: there the loop's own rule (push and release belong to the user) is the only
  guard.
- **Antigravity: one project only.** `node install.mjs --target antigravity --project <dir>` writes
  the whole plugin into `<dir>/.agents/plugins/loop-engineering` (Antigravity loads a workspace's
  `.agents`); its logs go to `<dir>/.agents/hooks/logs`. Ask before adding files to a repository
  other people share.
- **Antigravity: confirmation rules.** `--with-permissions` is Claude Code's only; in Antigravity,
  as in Cursor, the loop's own rule (push and release belong to the user) is the guard.
- **Uninstall.** `node install.mjs --uninstall [--target <harness>]` removes the hook entries, the
  hooks folder, the unedited agents and the adopted copies; edited agents, the user's own agents
  and `permissions.ask` stay.
- **The loop's agents do not appear after a restart.** `--check` again; in Claude Code look at
  `/agents`, in Cursor at the subagent list of a new chat, in Antigravity ask the agent which
  subagent types it has (its `/agents` panel lists only agents that can be the main one). A project copy of an agent
  (`<project>/.claude/agents`, `<project>/.cursor/agents`) wins over the user's.
