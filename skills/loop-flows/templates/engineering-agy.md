# Engineering on Antigravity: plan on Argon, build on Neon

A change planned and reviewed by Antigravity on Gemini 4 Argon and built by Antigravity on Gemini 4
Neon, each agent a session of its own in a herdr pane. The planner splits the change into packages
that are built at the same time, each in its own worktree; the reviewer judges the merged work and
lists fixes per package; each fix goes back to the pane of the agent that built that package; at
most three rounds of review, then you decide.

To use it: copy this file into the project (`flows/<name>.md`), replace `GOAL` (what to change)
and the `verify` commands (the project's tests and type check), and run it from the repository with
the loop-flows skill. It needs herdr and the agents of `node <loop-flows>/install.mjs --target
antigravity`.

```json flow
{
  "name": "Engineering on Antigravity",
  "goal": "GOAL",
  "start": "plan",
  "rules": [
    "Every package owns its files: no package edits a file another package owns.",
    "Every change is covered by a test that fails without it."
  ],
  "verify": ["npm test"],
  "steps": {
    "plan": {
      "stage": "Plan",
      "agent": "flow-planner",
      "task": "Plan the goal of this flow. Write the plan to plans/plan.md in the repository folder you start in, then list its packages for the build step.",
      "run": { "harness": "agy", "model": "gemini-4-argon-high" },
      "next": "build"
    },
    "build": {
      "stage": "Build",
      "each": "plan",
      "max": 6,
      "agent": "flow-implementer",
      "task": "Build this package of plans/plan.md (read the plan first): {item}",
      "worktree": true,
      "run": { "harness": "agy", "model": "gemini-4-neon-high" },
      "next": "review"
    },
    "review": {
      "stage": "Review",
      "agent": "flow-reviewer",
      "task": "Review the merged work of every package of plans/plan.md against the plan, the goal and the rules. pass when every package meets its acceptance checks and the rules; fail otherwise, with the list of fixes per package.",
      "reads": ["plan", "build", "fix"],
      "run": { "harness": "agy", "model": "gemini-4-argon-high" },
      "outcomes": { "fail": "fix", "pass": "ask" }
    },
    "fix": {
      "stage": "Review",
      "each": "review",
      "agent": "flow-implementer",
      "task": "Fix the findings of the last review (read it first) for this package of plans/plan.md: {item}",
      "worktree": true,
      "run": { "harness": "agy", "model": "gemini-4-neon-high", "pane": "build" },
      "next": "review"
    },
    "ask": {
      "human": true,
      "task": "The work passed the review (or used its rounds). Keep the run's branch, or stop?",
      "outcomes": { "keep": "end", "stop": "end" }
    }
  },
  "loops": {
    "repair": { "steps": ["review", "fix"], "rounds": 3, "then": "ask" }
  }
}
```
