#!/usr/bin/env node
// Tells the session what the user did in the designer of a flow since its last message: Claude
// Code runs it as UserPromptSubmit and adds what it prints to the user's message as context.
// While the session designs a flow (loop-flow.mjs design), the user can go back to an earlier
// version in the page, change the flow by hand there, or leave notes on it: the next message
// they send carries that, so the agent goes on from where the user is. Each thing is told once.
// A session that designs no flow gets nothing. Fails open: a problem of the hook adds nothing.
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const quiet = () => process.exit(0);
try {
  const input = JSON.parse(readFileSync(0, "utf8").replace(/^﻿/, "") || "{}");
  const flag = process.argv.indexOf("--harness");
  const cursor = input.cursor_version !== undefined || /^[a-z]/.test(String(input.hook_event_name ?? ""));
  if (cursor || (flag !== -1 && process.argv[flag + 1] !== "claude")) quiet();
  const session = input.session_id;
  if (typeof session !== "string") quiet();
  const held = join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "loop-flows", "sessions", `${session.replace(/[^\w.-]/g, "_")}.json`);
  if (!existsSync(held)) quiet();

  const base = (file) => file.replace(/\.(md|markdown|json)$/i, "");
  const tool = join(dirname(fileURLToPath(import.meta.url)), "loop-flow.path");
  const script = existsSync(tool) ? readFileSync(tool, "utf8").trim() : "loop-flow.mjs";
  const lines = [];
  for (const file of JSON.parse(readFileSync(held, "utf8")).designs ?? []) {
    const at = `${base(file)}.design.json`;
    if (!existsSync(at)) continue;
    const design = JSON.parse(readFileSync(at, "utf8"));
    const dir = `${base(file)}.versions`;
    const next = Math.max(0, ...(existsSync(dir) ? readdirSync(dir) : []).map((name) => Number(/^(\d+)\.json$/.exec(name)?.[1] ?? 0))) + 1;
    const news = (design.events ?? []).slice(design.read ?? 0).map((e) =>
      e.type === "back"
        ? `the user went back to version ${e.n}${e.note ? ` ("${e.note}")` : ""}${e.from ? `, from version ${e.from}` : ""}: the flow file holds version ${e.n} again. Go on from it. The later versions are kept, and the next one you record is ${next}.`
        : `the user changed the flow by hand and saved it${e.n ? ` as version ${e.n}` : ""}. Read the flow file again before you change it.`,
    );
    const notes = `${base(file)}.notes.json`;
    if (existsSync(notes)) {
      const sent = JSON.parse(readFileSync(notes, "utf8"));
      if (sent.at && sent.at > (design.notesRead ?? "")) {
        const count = sent.notes?.length ?? 0;
        news.push(`the user left ${count} note${count === 1 ? "" : "s"} on the flow: read ${count === 1 ? "it" : "them"} with \`node ${script} ${file} notes\` and do what ${count === 1 ? "it asks" : "they ask"}, with what they say in this message.`);
        design.notesRead = sent.at;
      }
    }
    if (news.length === 0) continue;
    design.read = (design.events ?? []).length;
    writeFileSync(`${at}.tmp`, `${JSON.stringify(design, null, 2)}\n`);
    renameSync(`${at}.tmp`, at);
    lines.push(`In the designer of the flow ${file}, since your last message:`, ...news.map((line) => `- ${line}`));
  }
  if (lines.length === 0) quiet();
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: lines.join("\n") } }));
} catch {
  quiet();
}
