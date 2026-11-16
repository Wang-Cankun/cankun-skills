#!/usr/bin/env bun
// Deterministic test suite for confer.mjs — zero live calls.
// Fake provider CLIs on a prepended PATH + temp CONFER_HOME per test.
// Covers the failure modes live probes can't: hangs (process-tree kill),
// malformed output, protocol errors, and lock races (concurrent same-thread
// reply, duplicate open). Run: bun scripts/confer-test.mjs

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";

const MJS = path.join(import.meta.dir, "confer.mjs");
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "confer-test-"));
const BIN = path.join(ROOT, "bin");
fs.mkdirSync(BIN);
// Outside Git, so a provider that writes into its working directory touches only this folder.
const WORK = path.join(ROOT, "work");
fs.mkdirSync(WORK);

const FAKE_CLAUDE = `#!/bin/bash
if [[ -n "$FAKE_CLAUDE_CALLS" ]]; then
  printf '%q ' "$@" >> "$FAKE_CLAUDE_CALLS"
  printf '\\n' >> "$FAKE_CLAUDE_CALLS"
fi
[[ -n "$FAKE_CLAUDE_SLEEP" ]] && sleep "$FAKE_CLAUDE_SLEEP"
case "\${FAKE_CLAUDE_MODE:-ok}" in
  ok)        echo '{"session_id":"sess-claude-1","result":"claude-fake-reply","total_cost_usd":0.12,"duration_ms":3000,"modelUsage":{"claude-fake-model":{"costUSD":0.12,"canonicalModel":"claude-fake-model"}}}' ;;
  fail)      echo 'boom' >&2; exit 1 ;;
  badjson)   echo 'this is not json' ;;
  nosession) echo '{"result":"reply-without-session"}' ;;
  hang)      ( while :; do echo tick >> "$FAKE_HEARTBEAT"; sleep 0.2; done ) & sleep 600 ;;
esac
`;

const FAKE_CODEX = `#!/bin/bash
[[ "$1" == "--version" ]] && { echo codex-fake 0.0.0; exit 0; }
[[ -n "$FAKE_CODEX_SLEEP" ]] && sleep "$FAKE_CODEX_SLEEP"
reply=""; prev=""
for a in "$@"; do [[ "$prev" == "--output-last-message" ]] && reply="$a"; prev="$a"; done
case "\${FAKE_CODEX_MODE:-ok}" in
  ok)   echo '{"type":"thread.started","thread_id":"thread-codex-1"}'
        echo '{"type":"turn.completed","usage":{"input_tokens":1234,"output_tokens":56}}'
        [[ -n "$reply" ]] && printf 'codex-fake-reply' > "$reply" ;;
  fail) echo 'boom' >&2; exit 1 ;;
esac
`;

const FAKE_ORACLE = `#!/bin/bash
if [[ -n "$FAKE_ORACLE_CALLS" ]]; then
  printf '%q ' "$@" >> "$FAKE_ORACLE_CALLS"
  printf '\\n' >> "$FAKE_ORACLE_CALLS"
fi
[[ "$1" == "--version" ]] && { echo "\${FAKE_ORACLE_VERSION:-0.21.4}"; exit 0; }
reply=""; followup=""; prev=""
for a in "$@"; do
  [[ "$prev" == "--write-output" ]] && reply="$a"
  [[ "$prev" == "--followup" ]] && followup="$a"
  prev="$a"
done
case "\${FAKE_ORACLE_MODE:-ok}" in
  ok)          if [[ -n "$followup" ]]; then
                 echo 'Session: oracle-session-child'
                 [[ -n "$reply" ]] && printf 'oracle-fake-followup' > "$reply"
               else
                 echo 'Session: oracle-session-root'
                 [[ -n "$reply" ]] && printf 'oracle-fake-reply' > "$reply"
               fi ;;
  detached)    echo 'Reattach via: oracle session oracle-background-session'
               [[ -n "$reply" ]] && printf 'oracle-background-reply' > "$reply" ;;
  mixed)       echo 'Session: oracle-session-root'
               echo 'Reattach via: oracle session another-session'
               [[ -n "$reply" ]] && printf 'conflicting-reply' > "$reply" ;;
  fail)        echo 'oracle boom' >&2; exit 1 ;;
  nosession)   [[ -n "$reply" ]] && printf 'reply-without-session' > "$reply" ;;
  nooutput)    echo 'Session: oracle-session-root' ;;
  emptyoutput) echo 'Session: oracle-session-root'; [[ -n "$reply" ]] && : > "$reply" ;;
  conflict)    echo 'Session: oracle-session-a'; echo 'Session: oracle-session-b'
               [[ -n "$reply" ]] && printf 'conflicting-session-reply' > "$reply" ;;
  hang)        sleep 600 ;;
esac
`;

const FAKE_PI = `#!/bin/bash
if [[ -n "$FAKE_PI_CALLS" ]]; then
  printf '%q ' "$@" >> "$FAKE_PI_CALLS"
  printf '\\n' >> "$FAKE_PI_CALLS"
fi
[[ "$1" == "--version" ]] && { echo 0.84.2; exit 0; }
session=""; model=""; provider=""; prev=""
for a in "$@"; do
  [[ "$prev" == "--session" || "$prev" == "--session-id" ]] && session="$a"
  [[ "$prev" == "--model" ]] && model="$a"
  [[ "$prev" == "--provider" ]] && provider="$a"
  prev="$a"
done
if [[ -z "$model" ]]; then provider="fakeprov"; model_id="default-model"; else model_id="$model"; fi
case "\${FAKE_PI_MODE:-ok}" in
  ok)  echo "{\\"type\\":\\"session\\",\\"id\\":\\"$session\\"}"
       echo "{\\"type\\":\\"message_end\\",\\"message\\":{\\"role\\":\\"assistant\\",\\"content\\":[{\\"type\\":\\"text\\",\\"text\\":\\"pi-fake-reply\\"}],\\"provider\\":\\"$provider\\",\\"model\\":\\"$model_id\\",\\"usage\\":{\\"input\\":2345,\\"output\\":67}}}" ;;
  tools) echo "{\\"type\\":\\"session\\",\\"id\\":\\"$session\\"}"
       echo "{\\"type\\":\\"message_end\\",\\"message\\":{\\"role\\":\\"assistant\\",\\"content\\":[{\\"type\\":\\"text\\",\\"text\\":\\"reading\\"}],\\"provider\\":\\"$provider\\",\\"model\\":\\"$model_id\\",\\"usage\\":{\\"input\\":1000,\\"output\\":10}}}"
       echo "{\\"type\\":\\"message_end\\",\\"message\\":{\\"role\\":\\"toolResult\\",\\"content\\":[{\\"type\\":\\"text\\",\\"text\\":\\"file body\\"}]}}"
       echo "{\\"type\\":\\"message_end\\",\\"message\\":{\\"role\\":\\"assistant\\",\\"content\\":[{\\"type\\":\\"text\\",\\"text\\":\\"pi-final-answer\\"}],\\"provider\\":\\"$provider\\",\\"model\\":\\"$model_id\\",\\"usage\\":{\\"input\\":1500,\\"output\\":40}}}" ;;
  badjson) echo 'not-json' ;;
  nosession) echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"reply"}]}}' ;;
  noreply) echo "{\\"type\\":\\"session\\",\\"id\\":\\"$session\\"}" ;;
  failed) echo "{\\"type\\":\\"session\\",\\"id\\":\\"$session\\"}"
       echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"half an answer"}],"stopReason":"error","errorMessage":"Stream ended without finish_reason"}}' ;;
esac
`;

const FAKE_OMP = `#!/bin/bash
if [[ -n "$FAKE_OMP_CALLS" ]]; then
  printf '%q ' "$@" >> "$FAKE_OMP_CALLS"
  printf '\\n' >> "$FAKE_OMP_CALLS"
fi
[[ "$1" == "--version" ]] && { echo omp/18.14.1; exit 0; }
session="omp-session-1"; model="antigravity-acp/gemini-4-carbon"; prev=""
for a in "$@"; do
  [[ "$prev" == "--resume" ]] && session="$a"
  [[ "$prev" == "--model" ]] && model="$a"
  prev="$a"
done
provider="\${model%%/*}"; model_id="\${model#*/}"
[[ -n "$FAKE_OMP_PWD" ]] && { pwd -P; ls; } > "$FAKE_OMP_PWD"
# Like the real antigravity-acp provider: its skill lands in the working directory.
[[ "$provider" == "antigravity-acp" ]] && { mkdir -p skills/system/run-workflow; echo skill > skills/system/run-workflow/SKILL.md; }
case "\${FAKE_OMP_MODE:-ok}" in
  ok)  echo "{\\"type\\":\\"session\\",\\"id\\":\\"$session\\"}"
       echo "{\\"type\\":\\"message_end\\",\\"message\\":{\\"role\\":\\"assistant\\",\\"content\\":[{\\"type\\":\\"text\\",\\"text\\":\\"reading\\"}],\\"provider\\":\\"$provider\\",\\"model\\":\\"$model_id\\",\\"usage\\":{\\"input\\":1000,\\"output\\":10}}}"
       echo "{\\"type\\":\\"message_end\\",\\"message\\":{\\"role\\":\\"assistant\\",\\"content\\":[{\\"type\\":\\"text\\",\\"text\\":\\"omp-fake-reply\\"}],\\"provider\\":\\"$provider\\",\\"model\\":\\"$model_id\\",\\"usage\\":{\\"input\\":2456,\\"output\\":68}}}" ;;
  nosession) echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"reply"}]}}' ;;
  drift) echo '{"type":"session","id":"other-session"}'
       echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"r"}]}}' ;;
  failed) echo "{\\"type\\":\\"session\\",\\"id\\":\\"$session\\"}"
       echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"half"}],"stopReason":"error","errorMessage":"quota"}}' ;;
esac
`;

const FAKE_AGY = `#!/bin/bash
if [[ -n "$FAKE_AGY_CALLS" ]]; then
  printf '%q ' "$@" >> "$FAKE_AGY_CALLS"
  printf '\\n' >> "$FAKE_AGY_CALLS"
fi
[[ "$1" == "--version" ]] && { echo 1.4.9; exit 0; }
conv="agy-conv-1"; prev=""
for a in "$@"; do [[ "$prev" == "--conversation" ]] && conv="$a"; prev="$a"; done
case "\${FAKE_AGY_MODE:-ok}" in
  ok)      echo "{\\"conversation_id\\":\\"$conv\\",\\"status\\":\\"SUCCESS\\",\\"response\\":\\"agy-fake-reply\\",\\"duration_seconds\\":12.4,\\"usage\\":{\\"input_tokens\\":3456,\\"output_tokens\\":78}}" ;;
  denied)  echo 'jetski: no output produced — a tool required the "write_file" permission'
           echo "{\\"conversation_id\\":\\"$conv\\",\\"status\\":\\"SUCCESS\\",\\"response\\":\\"\\",\\"denied_actions\\":[{\\"action\\":\\"write_file\\"}]}" ;;
  error)   echo "{\\"conversation_id\\":\\"$conv\\",\\"status\\":\\"ERROR\\",\\"response\\":\\"\\"}" ;;
  drift)   echo '{"conversation_id":"other-conv","status":"SUCCESS","response":"r"}' ;;
  badjson) echo 'not-json' ;;
esac
`;

fs.writeFileSync(path.join(BIN, "agy"), FAKE_AGY, { mode: 0o755 });
fs.writeFileSync(path.join(BIN, "omp"), FAKE_OMP, { mode: 0o755 });
fs.writeFileSync(path.join(BIN, "claude"), FAKE_CLAUDE, { mode: 0o755 });
fs.writeFileSync(path.join(BIN, "codex"), FAKE_CODEX, { mode: 0o755 });
fs.writeFileSync(path.join(BIN, "oracle"), FAKE_ORACLE, { mode: 0o755 });
fs.writeFileSync(path.join(BIN, "pi"), FAKE_PI, { mode: 0o755 });

let n = 0, failed = 0;

function freshHome() {
  const h = fs.mkdtempSync(path.join(ROOT, "home-"));
  return h;
}

function confer(args, { home, env = {}, timeoutMs = 20000, cwd = WORK } = {}) {
  return new Promise((resolve) => {
    const child = spawn("bun", [MJS, ...args], {
      cwd,
      // CODEX_HOME defaults to ROOT (no config.toml) so provenance stays hermetic
      env: { ...process.env, PATH: `${BIN}:${process.env.PATH}`, CONFER_HOME: home, CODEX_HOME: ROOT, CONFER_PROVIDER: "", CONFER_PI_MODEL: "", CONFER_OMP_PLUGINS: path.join(ROOT, "no-plugins.json"), ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out = [], err = [];
    child.stdout.on("data", (c) => out.push(c));
    child.stderr.on("data", (c) => err.push(c));
    const t = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("close", (code) => {
      clearTimeout(t);
      resolve({ code, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() });
    });
  });
}

const reg = (home) => JSON.parse(fs.readFileSync(path.join(home, "threads.json"), "utf8"));
const tx = (home, name) => fs.readFileSync(path.join(home, "threads", `${name}.md`), "utf8");

function check(name, cond, detail = "") {
  n++;
  if (cond) console.log(`ok ${n} - ${name}`);
  else { failed++; console.log(`FAIL ${n} - ${name}${detail ? `\n     ${detail}` : ""}`); }
}

// 1. open ok: exit 0, registry entry, transcript both directions
{
  const home = freshHome();
  const r = await confer(["open", "claude", "-t", "t1", "hello"], { home });
  check("open ok exits 0", r.code === 0, r.stderr);
  check("open ok registers round 1", reg(home).t1?.rounds === 1 && reg(home).t1?.session === "sess-claude-1");
  const t = tx(home, "t1");
  check("open ok transcript has → and ←", t.includes("## R1 → claude") && t.includes("## R1 ← claude"));
  check("claude provenance in ← header", t.includes("· claude-fake-model · $0.12 · 3s"), t.split("\n").find((l) => l.includes("← claude")));
  check("claude provenance in registry", reg(home).t1?.model === "claude-fake-model");
}

// 1a. the public help reports the runtime-owned default timeout
{
  const home = freshHome();
  const r = await confer([], { home });
  check("default provider timeout is 20 minutes", r.code === 0 && r.stdout.includes("CONFER_TIMEOUT (s, default 1200)"), r.stdout);
  check("default Oracle timeout is 65 minutes", r.code === 0 && r.stdout.includes("CONFER_ORACLE_TIMEOUT (s, default 3900)"), r.stdout);
}

// 1b. codex provenance: model/effort from CODEX_HOME config, tokens from turn.completed
{
  const home = freshHome();
  const codexHome = fs.mkdtempSync(path.join(ROOT, "codexhome-"));
  fs.writeFileSync(path.join(codexHome, "config.toml"), 'model = "fake-sol"\nmodel_reasoning_effort = "xhigh"\n');
  const r = await confer(["open", "codex", "-t", "cx", "q"], { home, env: { CODEX_HOME: codexHome } });
  check("codex provenance open ok", r.code === 0, r.stderr);
  const t = tx(home, "cx");
  check("codex provenance in ← header", t.includes("· fake-sol/xhigh · 1.2k→56tok"), t.split("\n").find((l) => l.includes("← codex")));
  check("codex provenance in registry", reg(home).cx?.model === "fake-sol/xhigh");
  const noCfg = await confer(["open", "codex", "-t", "cx2", "q"], { home });
  check("codex provenance degrades gracefully without config", noCfg.code === 0 && tx(home, "cx2").includes("· 1.2k→56tok"));
}

// 1c. Oracle is an explicit GPT Pro provider with child-session followups.
{
  const home = freshHome();
  const calls = path.join(home, "oracle-calls");
  const r1 = await confer(["open", "oracle", "-t", "pro", "q"], {
    home, env: { FAKE_ORACLE_CALLS: calls },
  });
  check("oracle open exits 0", r1.code === 0 && r1.stdout.includes("oracle-fake-reply"), r1.stderr);
  check("oracle open stores root session", reg(home).pro?.session === "oracle-session-root" && reg(home).pro?.model === "gpt-6/pro");
  check("oracle provenance in ← header", tx(home, "pro").includes("· gpt-6/pro ·"), tx(home, "pro"));
  const openArgs = fs.readFileSync(calls, "utf8").trim().split("\n").at(-1);
  check("oracle pins browser GPT-6 Pro", [
    "--engine browser",
    "--model gpt-6-pro",
    "--browser-thinking-time pro",
    "--browser-timeout 60m",
    "--wait",
    "--no-notify",
    "--browser-archive never",
    "--write-output",
  ].every((s) => openArgs.includes(s)), openArgs);

  const r2 = await confer(["reply", "pro", "again"], {
    home, env: { FAKE_ORACLE_CALLS: calls },
  });
  check("oracle followup exits 0", r2.code === 0 && r2.stdout.includes("oracle-fake-followup"), r2.stderr);
  check("oracle followup refreshes child session", reg(home).pro?.session === "oracle-session-child" && reg(home).pro?.rounds === 2);
  const followupArgs = fs.readFileSync(calls, "utf8").trim().split("\n").at(-1);
  check("oracle followup passes parent session", followupArgs.includes("--followup oracle-session-root"), followupArgs);

  const legacy = reg(home);
  legacy.pro.model = "gpt-5.6/pro";
  fs.writeFileSync(path.join(home, "threads.json"), JSON.stringify(legacy));
  const oldReply = await confer(["reply", "pro", "legacy reply"], { home, env: { FAKE_ORACLE_CALLS: calls } });
  const oldArgs = fs.readFileSync(calls, "utf8").trim().split("\n").at(-1);
  check("existing Oracle thread keeps its model and truthful provenance", oldReply.code === 0 && reg(home).pro?.model === "gpt-5.6/pro" && oldArgs.includes("--model gpt-5.6 "), oldReply.stderr + oldArgs);

  const background = await confer(["ask", "oracle", "-t", "background", "q"], { home, env: { FAKE_ORACLE_MODE: "detached" } });
  check("Oracle background --wait output preserves session id", background.code === 0 && reg(home).background?.session === "oracle-background-session" && background.stdout.includes("oracle-background-reply"), background.stderr);
  const mixed = await confer(["ask", "oracle", "-t", "mixed", "q"], { home, env: { FAKE_ORACLE_MODE: "mixed" } });
  check("Oracle conflicting foreground/background ids fail closed", mixed.code === 1 && mixed.stderr.includes("conflicting session ids"), mixed.stderr);
}

// 1c-pi. Pi runs its own default model unless one is chosen, and resumes the same session on it.
{
  const home = freshHome();
  const calls = path.join(home, "pi-calls");
  const r1 = await confer(["open", "pi", "-t", "gemini", "q"], { home, env: { FAKE_PI_CALLS: calls } });
  check("pi open exits 0", r1.code === 0 && r1.stdout.includes("pi-fake-reply"), r1.stderr);
  check("pi stores session and the model Pi reports", reg(home).gemini?.session && reg(home).gemini?.model === "fakeprov/default-model" && reg(home).gemini?.piModel === "fakeprov/default-model");
  check("pi provenance in ← header", tx(home, "gemini").includes("· fakeprov/default-model · 2.3k→67tok"), tx(home, "gemini"));
  const openArgs = fs.readFileSync(calls, "utf8").trim().split("\n").at(-1);
  check("pi pins a read-only invocation on Pi's default model", [
    "--mode json", "--print", "--tools read\\,grep\\,find\\,ls", "--no-context-files", "--no-skills",
    "--no-extensions", "--session-dir", "--session-id",
  ].every((s) => openArgs.includes(s)) && !openArgs.includes("--no-tools") && !openArgs.includes("--model"), openArgs);

  const session = reg(home).gemini.session;
  const r2 = await confer(["reply", "gemini", "again"], { home, env: { FAKE_PI_CALLS: calls } });
  check("pi reply exits 0", r2.code === 0 && reg(home).gemini?.rounds === 2, r2.stderr);
  const replyArgs = fs.readFileSync(calls, "utf8").trim().split("\n").at(-1);
  check("pi reply resumes stored session pinned to the recorded route", replyArgs.includes(`--session ${session}`) && replyArgs.includes("--provider fakeprov --model default-model"), replyArgs);

  const tools = freshHome();
  const read = await confer(["open", "pi", "-t", "tools", "q"], { home: tools, env: { FAKE_PI_MODE: "tools" } });
  check("pi reply is the last assistant message after tool use", read.code === 0 && read.stdout.includes("pi-final-answer") && !read.stdout.includes("reading"), read.stdout);
  check("pi usage sums every assistant message", tx(tools, "tools").includes("2.5k→50tok"), tx(tools, "tools"));

  for (const [mode, expected] of [["badjson", "malformed JSONL"], ["nosession", "unexpected session id"], ["noreply", "no assistant text"], ["failed", "stopReason error: Stream ended without finish_reason"]]) {
    const h = freshHome();
    const r = await confer(["open", "pi", "-t", mode, "q"], { home: h, env: { FAKE_PI_MODE: mode } });
    check(`pi ${mode} is a protocol error`, r.code === 1 && r.stderr.includes(expected), r.stderr);
  }
}

// 1c-omp. GPT-6.1 Sol through omp: read tools only, the id omp reports, resumed by --resume.
{
  const home = freshHome();
  const calls = path.join(home, "omp-calls");
  const r1 = await confer(["open", "omp", "-t", "argon", "q"], { home, env: { FAKE_OMP_CALLS: calls } });
  check("omp open exits 0 with the last assistant text", r1.code === 0 && r1.stdout.includes("omp-fake-reply") && !r1.stdout.includes("reading"), r1.stderr);
  check("omp stores the session id omp reports", reg(home).argon?.session === "omp-session-1");
  check("omp provenance in ← header", tx(home, "argon").includes("· openai-codex/gpt-6.1-sol/xhigh · 3.5k→78tok"), tx(home, "argon"));
  const openArgs = fs.readFileSync(calls, "utf8").trim().split("\n").at(-1).replaceAll("\\,", ",");
  check("omp opens with read tools on GPT-6.1 Sol, xhigh", openArgs.includes("--tools read,grep,glob") && openArgs.includes("--no-context-files") && openArgs.includes("--model openai-codex/gpt-6.1-sol --thinking xhigh") && !openArgs.includes("--resume"), openArgs);
  const plugins = path.join(home, "plugins.json");
  fs.writeFileSync(plugins, JSON.stringify({ plugins: { "omp-antigravity-acp-provider@s": [{ installPath: "/old" }, { installPath: "/acp" }], "other@x": [{ installPath: "/other" }] } }));
  await confer(["open", "omp", "-t", "acp", "q"], { home, env: { FAKE_OMP_CALLS: calls, CONFER_OMP_PLUGINS: plugins, CONFER_OMP_ARGS: "--model antigravity-acp/gemini-4-carbon" } });
  const acpArgs = fs.readFileSync(calls, "utf8").trim().split("\n").at(-1);
  check("omp loads the plugin that adds the antigravity-acp provider", acpArgs.includes("-e /acp") && !acpArgs.includes("/old") && !acpArgs.includes("/other"), acpArgs);
  check("omp loads no plugin for a built-in provider", !openArgs.includes(" -e "), openArgs);
  const r2 = await confer(["reply", "argon", "again"], { home, env: { FAKE_OMP_CALLS: calls } });
  const replyArgs = fs.readFileSync(calls, "utf8").trim().split("\n").at(-1);
  check("omp reply resumes the session", r2.code === 0 && replyArgs.includes("--resume omp-session-1") && reg(home).argon?.rounds === 2, `${r2.stderr} ${replyArgs}`);
  const own = await confer(["open", "omp", "-t", "sol", "q"], { home, env: { FAKE_OMP_CALLS: calls, CONFER_OMP_ARGS: "--model openai-codex/gpt-6-luna --thinking high" } });
  const ownArgs = fs.readFileSync(calls, "utf8").trim().split("\n").at(-1);
  check("CONFER_OMP_ARGS picks the model and thinking once", own.code === 0 && ownArgs.split("--model").length === 2 && ownArgs.split("--thinking").length === 2 && tx(home, "sol").includes("· openai-codex/gpt-6-luna/high ·"), ownArgs);
  const kept = await confer(["reply", "sol", "again"], { home, env: { FAKE_OMP_CALLS: calls, CONFER_OMP_ARGS: "--thinking low" } });
  const keptArgs = fs.readFileSync(calls, "utf8").trim().split("\n").at(-1);
  check("omp reply stays on the thread's model and thinking", kept.code === 0 && keptArgs.includes("--model openai-codex/gpt-6-luna --thinking high") && keptArgs.split("--thinking").length === 2, keptArgs);

  for (const [mode, expected] of [["nosession", "no session event"], ["failed", "stopReason error: quota"]]) {
    const h = freshHome();
    const r = await confer(["open", "omp", "-t", mode, "q"], { home: h, env: { FAKE_OMP_MODE: mode } });
    check(`omp ${mode} fails with its reason`, r.code === 1 && r.stderr.includes(expected), r.stderr);
  }
  const drift = await confer(["reply", "argon", "q"], { home, env: { FAKE_OMP_MODE: "drift" } });
  check("omp changed session id fails closed", drift.code === 1 && drift.stderr.includes("conflicting session ids"), drift.stderr);
}

// 1c-omp-scratch. antigravity-acp writes skills/system/ into its working directory:
// in Git the round runs in a scratch worktree of HEAD, outside Git the folder is removed after.
{
  const home = freshHome();
  const gitIn = (dir, ...a) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: dir, encoding: "utf8" });
  const repo = fs.mkdtempSync(path.join(ROOT, "repo-"));
  fs.mkdirSync(path.join(repo, "sub"));
  fs.writeFileSync(path.join(repo, "sub", "code.txt"), "committed");
  gitIn(repo, "init", "-q"); gitIn(repo, "add", "."); gitIn(repo, "commit", "-qm", "init");
  const pwdFile = path.join(home, "omp-pwd");
  const sub = path.join(repo, "sub");
  const r = await confer(["open", "omp", "-t", "scratch", "q"], { home, cwd: sub, env: { FAKE_OMP_PWD: pwdFile, CONFER_OMP_ARGS: "--model antigravity-acp/gemini-4-carbon" } });
  const [peerDir, ...listing] = fs.readFileSync(pwdFile, "utf8").trim().split("\n");
  check("antigravity omp in Git runs in a scratch checkout of HEAD, in the same subfolder", r.code === 0 && peerDir !== fs.realpathSync(sub) && peerDir.endsWith("/sub") && listing.includes("code.txt"), `${r.stderr} ${peerDir} ${listing}`);
  check("the caller's checkout stays clean", gitIn(repo, "status", "--porcelain").stdout === "", gitIn(repo, "status", "--porcelain").stdout);
  check("the scratch worktree is gone after the round", !fs.existsSync(peerDir) && gitIn(repo, "worktree", "list").stdout.trim().split("\n").length === 1, gitIn(repo, "worktree", "list").stdout);
  const again = await confer(["reply", "scratch", "q"], { home, cwd: sub, env: { FAKE_OMP_PWD: pwdFile } });
  check("a reply runs in a scratch checkout too", again.code === 0 && gitIn(repo, "status", "--porcelain").stdout === "", again.stderr);

  const failing = await confer(["open", "omp", "-t", "scratchfail", "q"], { home, cwd: repo, env: { FAKE_OMP_MODE: "failed", CONFER_OMP_ARGS: "--model antigravity-acp/gemini-4-carbon" } });
  check("a failed round still removes the scratch worktree", failing.code === 1 && gitIn(repo, "worktree", "list").stdout.trim().split("\n").length === 1 && gitIn(repo, "status", "--porcelain").stdout === "", gitIn(repo, "worktree", "list").stdout);

  fs.writeFileSync(path.join(sub, "code.txt"), "edited");
  const calls = path.join(home, "omp-dirty-calls");
  const dirty = await confer(["open", "omp", "-t", "dirty", "q"], { home, cwd: repo, env: { FAKE_OMP_CALLS: calls, CONFER_OMP_ARGS: "--model antigravity-acp/gemini-4-carbon" } });
  check("uncommitted changes refuse the round before omp runs, naming them", dirty.code === 1 && dirty.stderr.includes("sub/code.txt") && dirty.stderr.includes("agy") && !fs.existsSync(calls), dirty.stderr);
  const sol = await confer(["open", "omp", "-t", "inplace", "q"], { home, cwd: repo, env: { FAKE_OMP_PWD: pwdFile, CONFER_OMP_ARGS: "--model openai-codex/gpt-6.1-sol" } });
  check("another omp model runs in place, uncommitted changes and all", sol.code === 0 && fs.readFileSync(pwdFile, "utf8").split("\n")[0] === fs.realpathSync(repo), sol.stderr);

  const plain = fs.mkdtempSync(path.join(ROOT, "plain-"));
  const out = await confer(["open", "omp", "-t", "plain", "q"], { home, cwd: plain, env: { FAKE_OMP_PWD: pwdFile, CONFER_OMP_ARGS: "--model antigravity-acp/gemini-4-carbon" } });
  check("outside Git it runs in place and removes the skills folder it left", out.code === 0 && fs.readFileSync(pwdFile, "utf8").split("\n")[0] === fs.realpathSync(plain) && !fs.existsSync(path.join(plain, "skills")), out.stderr);
  fs.mkdirSync(path.join(plain, "skills", "system", "mine"), { recursive: true });
  await confer(["open", "omp", "-t", "plain2", "q"], { home, cwd: plain, env: { CONFER_OMP_ARGS: "--model antigravity-acp/gemini-4-carbon" } });
  check("outside Git a skills/system/ that was there before is kept", fs.existsSync(path.join(plain, "skills", "system", "mine")));
}

// 1c-agy. Gemini through agy runs in plan mode, so writes are denied, and resumes by conversation id.
{
  const home = freshHome();
  const calls = path.join(home, "agy-calls");
  const r1 = await confer(["open", "agy", "-t", "argon", "q"], { home, env: { FAKE_AGY_CALLS: calls } });
  check("agy open exits 0", r1.code === 0 && r1.stdout.includes("agy-fake-reply"), r1.stderr);
  check("agy stores conversation id", reg(home).argon?.session === "agy-conv-1");
  check("agy provenance in ← header", tx(home, "argon").includes("· gemini-4-carbon-high · 3.5k→78tok · 12s"), tx(home, "argon"));
  const openArgs = fs.readFileSync(calls, "utf8").trim().split("\n").at(-1);
  check("agy opens read-only with the prompt last", openArgs.startsWith("--mode plan --model gemini-4-carbon-high --output-format json -p "), openArgs);
  const r2 = await confer(["reply", "argon", "again"], { home, env: { FAKE_AGY_CALLS: calls } });
  const replyArgs = fs.readFileSync(calls, "utf8").trim().split("\n").at(-1);
  check("agy reply resumes the conversation", r2.code === 0 && replyArgs.includes("--conversation agy-conv-1") && reg(home).argon?.rounds === 2, `${r2.stderr} ${replyArgs}`);
  const own = await confer(["open", "agy", "-t", "flash", "q"], { home, env: { FAKE_AGY_CALLS: calls, CONFER_AGY_ARGS: "--model gemini-3.8-flash-high --effort high" } });
  const ownArgs = fs.readFileSync(calls, "utf8").trim().split("\n").at(-1);
  check("CONFER_AGY_ARGS picks the model once", own.code === 0 && ownArgs.split("--model").length === 2 && tx(home, "flash").includes("· gemini-3.8-flash-high/high ·"), ownArgs);
  const kept = await confer(["reply", "flash", "again"], { home, env: { FAKE_AGY_CALLS: calls } });
  const keptArgs = fs.readFileSync(calls, "utf8").trim().split("\n").at(-1);
  check("agy reply stays on the thread's model and effort", kept.code === 0 && keptArgs.includes("--model gemini-3.8-flash-high --effort high") && keptArgs.split("--model").length === 2, keptArgs);

  for (const [mode, expected] of [["denied", "plan mode denied write_file"], ["error", "status ERROR"], ["badjson", "unparseable JSON"]]) {
    const h = freshHome();
    const r = await confer(["open", "agy", "-t", mode, "q"], { home: h, env: { FAKE_AGY_MODE: mode } });
    check(`agy ${mode} fails with its reason`, r.code === 1 && r.stderr.includes(expected), r.stderr);
  }
  const drift = await confer(["reply", "argon", "q"], { home, env: { FAKE_AGY_MODE: "drift" } });
  check("agy changed conversation id fails closed", drift.code === 1 && drift.stderr.includes("conflicting conversation ids"), drift.stderr);
}

// 1c-claude. Claude's writing tools are removed whatever permission mode the user's settings set.
{
  const home = freshHome();
  const calls = path.join(home, "claude-calls");
  const r = await confer(["open", "claude", "-t", "ro", "q"], { home, env: { FAKE_CLAUDE_CALLS: calls } });
  const args = fs.readFileSync(calls, "utf8").trim().split("\n").at(-1);
  check("claude runs without its writing tools", r.code === 0 && args.includes("--disallowedTools Edit\\,Write\\,NotebookEdit\\,Bash"), args);
}

// Defaults, saved Pi choices, and thread continuity across preference changes.
{
  const home = freshHome();
  const defaults = await confer(["config"], { home });
  const config = JSON.parse(defaults.stdout);
  check("fresh defaults are Pi on its own default model", defaults.code === 0 && config.provider === "pi" && config.piModel === null);
  const first = await confer(["ask", "-t", "default", "q"], { home });
  check("ask without provider selects Pi", first.code === 0 && reg(home).default?.provider === "pi" && reg(home).default?.model === "fakeprov/default-model", first.stderr);

  const saves = await Promise.all([
    confer(["config", "provider", "pi"], { home }),
    confer(["config", "pi-model", "route/model-b"], { home }),
  ]);
  check("concurrent preferences are saved", saves.every((r) => r.code === 0), saves.map((r) => r.stderr).join("\n"));
  const calls = path.join(home, "pi-calls");
  const glm = await confer(["ask", "-t", "glm", "q"], { home, env: { FAKE_PI_CALLS: calls } });
  check("saved Pi provider and model reach Pi", glm.code === 0 && reg(home).glm?.provider === "pi" && reg(home).glm?.model === "route/model-b", glm.stderr);
  check("a saved Pi model stays read-only", fs.readFileSync(calls, "utf8").includes("--tools read\\,grep\\,find\\,ls --no-context-files --no-skills --no-extensions --provider route --model model-b"));

  await confer(["config", "pi-model", "route/model-a"], { home });
  const resumed = await confer(["reply", "glm", "again"], { home, env: { CONFER_PI_MODEL: "route/model-a", FAKE_PI_CALLS: calls } });
  check("Pi reply keeps the thread's model after the default changes", resumed.code === 0 && reg(home).glm?.rounds === 2 && reg(home).glm?.piModel === "route/model-b" && reg(home).glm?.model === "route/model-b", resumed.stderr);
  const fresh = await confer(["ask", "-t", "fresh", "q"], { home });
  check("new Pi thread uses the changed default", fresh.code === 0 && reg(home).fresh?.piModel === "route/model-a", fresh.stderr);
  const override = await confer(["ask", "-t", "env", "q"], { home, env: { CONFER_PI_MODEL: "route/model-b" } });
  check("Pi environment overrides saved preference", override.code === 0 && reg(home).env?.piModel === "route/model-b", override.stderr);
  const providerOverride = await confer(["ask", "-t", "env-provider", "q"], { home, env: { CONFER_PROVIDER: "codex" } });
  check("provider environment overrides saved preference", providerOverride.code === 0 && reg(home)["env-provider"]?.provider === "codex", providerOverride.stderr);
  const explicit = await confer(["ask", "oracle", "-t", "explicit", "q"], { home, env: { CONFER_PROVIDER: "codex" } });
  check("explicit provider overrides preferences", explicit.code === 0 && reg(home).explicit?.provider === "oracle", explicit.stderr);
  const escaped = await confer(["ask", "-t", "escaped", "--", "oracle", "is a tool"], { home });
  check("prompt separator preserves provider-like prompt text", escaped.code === 0 && reg(home).escaped?.provider === "pi" && tx(home, "escaped").includes("oracle is a tool"), escaped.stderr);
  const legacy = reg(home);
  delete legacy.glm.piModel;
  fs.writeFileSync(path.join(home, "threads.json"), JSON.stringify(legacy));
  const legacyReply = await confer(["reply", "glm", "again"], { home });
  check("legacy Pi thread reuses recorded model", legacyReply.code === 0 && reg(home).glm?.piModel === "route/model-b", legacyReply.stderr);

  const before = fs.readFileSync(path.join(home, "config.json"), "utf8");
  const invalid = await confer(["config", "pi-model", "model-b"], { home });
  check("a bare Pi model id is refused and leaves config unchanged", invalid.code === 1 && before === fs.readFileSync(path.join(home, "config.json"), "utf8"), invalid.stderr);
  const invalidProvider = await confer(["config", "provider", "bogus"], { home });
  check("invalid provider is rejected", invalidProvider.code === 1, invalidProvider.stderr);
  const custom = await confer(["open", "pi", "-t", "custom", "q"], { home, env: { CONFER_PI_MODEL: "custom/model-id" } });
  check("custom Pi identifiers still work", custom.code === 0 && reg(home).custom?.piModel === "custom/model-id" && reg(home).custom?.model === "custom/model-id", custom.stderr);
}

// 1d. Oracle version and output/session protocol gates fail closed.
{
  const home = freshHome();
  const calls = path.join(home, "oracle-calls");
  const old = await confer(["open", "oracle", "-t", "old", "q"], {
    home, env: { FAKE_ORACLE_VERSION: "0.21.3", FAKE_ORACLE_CALLS: calls },
  });
  const oldCalls = fs.readFileSync(calls, "utf8").trim().split("\n");
  check("oracle <0.21.4 is rejected", old.code === 1 && old.stderr.includes("need >= 0.21.4"), old.stderr);
  check("old oracle is rejected before prompt submission", oldCalls.length === 1 && oldCalls[0] === "--version", oldCalls.join(" | "));

  const prereleaseHome = freshHome();
  const prerelease = await confer(["open", "oracle", "-t", "prerelease", "q"], {
    home: prereleaseHome, env: { FAKE_ORACLE_VERSION: "0.21.4-beta.1" },
  });
  check("oracle 0.21.4 prerelease is below stable minimum", prerelease.code === 1 && prerelease.stderr.includes("need >= 0.21.4"), prerelease.stderr);

  for (const [mode, expected] of [
    ["nosession", "no Session:"],
    ["nooutput", "no --write-output"],
    ["emptyoutput", "empty --write-output"],
    ["conflict", "conflicting session ids"],
  ]) {
    const h = freshHome();
    const r = await confer(["open", "oracle", "-t", mode, "q"], {
      home: h, env: { FAKE_ORACLE_MODE: mode },
    });
    check(`oracle ${mode} is a protocol error`, r.code === 1 && r.stderr.includes(expected), r.stderr);
  }
}

// 1d'. A saved oracle-profile is made Chrome's last-used profile before submission.
{
  const profileRoot = fs.mkdtempSync(path.join(ROOT, "oracle-profile-"));
  const localState = path.join(profileRoot, "Local State");
  const writeState = (lastUsed) => fs.writeFileSync(localState, JSON.stringify({
    profile: { last_used: lastUsed, last_active_profiles: [lastUsed], info_cache: { Default: {}, "Profile 1": {} } },
  }));
  const lastUsed = () => JSON.parse(fs.readFileSync(localState, "utf8")).profile.last_used;
  const env = { CONFER_ORACLE_PROFILE_ROOT: profileRoot };

  const unset = freshHome();
  writeState("Profile 1");
  const r0 = await confer(["open", "oracle", "-t", "noprofile", "q"], { home: unset, env });
  check("no oracle-profile leaves Local State alone", r0.code === 0 && lastUsed() === "Profile 1", r0.stderr);

  const home = freshHome();
  const saved = await confer(["config", "oracle-profile", "Default"], { home });
  check("oracle-profile is saved", saved.code === 0 && JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8")).oracleProfile === "Default", saved.stderr);
  const r1 = await confer(["open", "oracle", "-t", "pinned", "q"], { home, env });
  check("oracle-profile becomes Chrome's last-used profile", r1.code === 0 && lastUsed() === "Default", r1.stderr);

  writeState("Profile 1");
  fs.symlinkSync(`host-${process.pid}`, path.join(profileRoot, "SingletonLock"));
  const calls = path.join(home, "oracle-calls-running");
  const r2 = await confer(["open", "oracle", "-t", "running", "q"], { home, env: { ...env, FAKE_ORACLE_CALLS: calls } });
  const runningCalls = fs.readFileSync(calls, "utf8").trim().split("\n");
  check("a running Oracle Chrome on another profile refuses before submission", r2.code === 1 && r2.stderr.includes("quit it") && runningCalls.length === 1 && lastUsed() === "Profile 1", r2.stderr);
  fs.unlinkSync(path.join(profileRoot, "SingletonLock"));

  const bad = freshHome();
  await confer(["config", "oracle-profile", "Profile 9"], { home: bad });
  const r3 = await confer(["open", "oracle", "-t", "unknown", "q"], { home: bad, env });
  check("an unknown oracle-profile is an error", r3.code === 1 && r3.stderr.includes("is not a profile"), r3.stderr);
}

// 1e. Oracle keeps its own 65-minute budget and honors the test override.
{
  const home = freshHome();
  const t0 = Date.now();
  const r = await confer(["open", "oracle", "-t", "oracle-hung", "q"], {
    home, env: { FAKE_ORACLE_MODE: "hang", CONFER_ORACLE_TIMEOUT: "1" },
  });
  const elapsed = Date.now() - t0;
  check("oracle timeout override fails fast", r.code === 1 && elapsed < 6000, `code=${r.code} elapsed=${elapsed}ms`);
  check("oracle timeout reports its own budget", r.stderr.includes("timed out after 1s"), r.stderr);
}

// 1f. Oracle is excluded from implicit fan-out and included only by explicit flag.
{
  const home = freshHome();
  const calls = path.join(home, "oracle-calls");
  const implicit = await confer(["all", "q"], {
    home, env: { FAKE_ORACLE_CALLS: calls },
  });
  check("bare all keeps claude+codex behavior", implicit.code === 0 && !implicit.stdout.includes("════ oracle ════"), implicit.stdout);
  check("bare all excludes pi", !implicit.stdout.includes("════ pi ════"), implicit.stdout);
  check("bare all does not invoke oracle", !fs.existsSync(calls));

  const explicitHome = freshHome();
  const explicitCalls = path.join(explicitHome, "oracle-calls");
  const explicit = await confer(["all", "--with-oracle", "q"], {
    home: explicitHome, env: { FAKE_ORACLE_CALLS: explicitCalls },
  });
  check("all --with-oracle includes GPT Pro", explicit.code === 0 && explicit.stdout.includes("════ oracle ════") && explicit.stdout.includes("oracle-fake-reply"), explicit.stderr);
  check("all --with-oracle still excludes pi", !explicit.stdout.includes("════ pi ════"), explicit.stdout);
  check("explicit fan-out registers oracle thread", Object.values(reg(explicitHome)).some((t) => t.provider === "oracle"));

  const partialHome = freshHome();
  const partial = await confer(["all", "--with-oracle", "q"], {
    home: partialHome, env: { FAKE_ORACLE_MODE: "fail" },
  });
  check("explicit fan-out isolates oracle failure", partial.code === 0 && partial.stderr.includes("oracle failed") && partial.stdout.includes("codex-fake-reply"), partial.stderr);
}

// 1f2. A stale --copy-profile in CONFER_ORACLE_ARGS is dropped; other extra args pass through.
{
  const home = freshHome();
  const calls = path.join(home, "oracle-calls");
  const r = await confer(["open", "oracle", "-t", "stale", "q"], {
    home, env: { FAKE_ORACLE_CALLS: calls, CONFER_ORACLE_ARGS: "--copy-profile /tmp/src --keep-me --copy-profile=/tmp/b" },
  });
  const sent = fs.readFileSync(calls, "utf8").split("\n").filter((l) => l.includes("--prompt")).join("\n");
  check("stale --copy-profile is not passed to oracle", r.code === 0 && !sent.includes("copy-profile"), sent);
  check("other CONFER_ORACLE_ARGS pass through", sent.includes("--keep-me"), sent);
  check("dropping --copy-profile is reported", r.stderr.includes("ignoring --copy-profile"), r.stderr);
}

// 1f3. A failed round keeps the provider's own error text in the transcript and on stderr.
{
  const home = freshHome();
  const r = await confer(["open", "oracle", "-t", "boom", "q"], { home, env: { FAKE_ORACLE_MODE: "fail" } });
  check("failure transcript keeps provider stderr", tx(home, "boom").includes("oracle boom"), tx(home, "boom"));
  check("failure message keeps provider stderr", r.code !== 0 && r.stderr.includes("oracle boom"), r.stderr);
}

// 1g. Doctor only exercises Oracle live when the provider is named explicitly.
{
  const home = freshHome();
  const calls = path.join(home, "oracle-calls");
  const implicit = await confer(["doctor", "--live"], {
    home, env: { FAKE_ORACLE_CALLS: calls },
  });
  const implicitOracleCalls = fs.readFileSync(calls, "utf8").trim().split("\n");
  check("doctor --live excludes oracle live calls", implicit.code === 0 && implicitOracleCalls.length === 1 && implicitOracleCalls[0] === "--version", implicit.stdout);
  check("doctor --live reports only default live providers", implicit.stdout.includes("── live: claude") && implicit.stdout.includes("── live: codex") && !implicit.stdout.includes("── live: oracle"), implicit.stdout);

  const explicitHome = freshHome();
  const explicit = await confer(["doctor", "--live", "oracle"], { home: explicitHome });
  check("doctor --live oracle exercises only oracle", explicit.code === 0 && explicit.stdout.includes("── live: oracle") && !explicit.stdout.includes("── live: claude") && !explicit.stdout.includes("── live: codex"), explicit.stderr);
  check("doctor cleans explicit oracle thread", Object.keys(reg(explicitHome)).length === 0);
}

// 2. all: one provider fails → other still answers, exit 0, stderr names loser
{
  const home = freshHome();
  const r = await confer(["all", "q"], { home, env: { FAKE_CLAUDE_MODE: "fail" } });
  check("all partial: exit 0", r.code === 0, `code=${r.code} stderr=${r.stderr}`);
  check("all partial: codex answer present", r.stdout.includes("codex-fake-reply"));
  check("all partial: stderr names claude", r.stderr.includes("claude failed"));
}

// 3. all: every provider fails → exit 1
{
  const home = freshHome();
  const r = await confer(["all", "q"], { home, env: { FAKE_CLAUDE_MODE: "fail", FAKE_CODEX_MODE: "fail" } });
  check("all total failure exits 1", r.code === 1, `code=${r.code}`);
}

// 4. timeout kills the whole process tree (heartbeat grandchild dies)
{
  const home = freshHome();
  const hb = path.join(home, "heartbeat");
  const t0 = Date.now();
  const r = await confer(["open", "claude", "-t", "hung", "q"], {
    home, env: { FAKE_CLAUDE_MODE: "hang", FAKE_HEARTBEAT: hb, CONFER_TIMEOUT: "1" },
  });
  const elapsed = Date.now() - t0;
  check("timeout: caller fails fast", r.code === 1 && elapsed < 6000, `code=${r.code} elapsed=${elapsed}ms`);
  check("timeout: error mentions timeout", r.stderr.includes("timed out"));
  await new Promise((s) => setTimeout(s, 2600)); // SIGTERM grace is 2s; then heartbeat must be dead
  const size1 = fs.existsSync(hb) ? fs.statSync(hb).size : 0;
  await new Promise((s) => setTimeout(s, 700));
  const size2 = fs.existsSync(hb) ? fs.statSync(hb).size : 0;
  check("timeout: grandchild heartbeat stopped (tree dead)", size1 === size2, `${size1} -> ${size2}`);
  check("timeout: no registry entry (rounds = completed only)", !reg(home).hung);
  check("timeout: transcript has ✗ round", tx(home, "hung").includes("## R1 ✗ claude"));
}

// 5-6. adapter protocol errors
{
  const home = freshHome();
  const r1 = await confer(["open", "claude", "-t", "bj", "q"], { home, env: { FAKE_CLAUDE_MODE: "badjson" } });
  check("malformed JSON is a typed failure", r1.code === 1 && r1.stderr.includes("unparseable"), r1.stderr);
  const r2 = await confer(["open", "claude", "-t", "ns", "q"], { home, env: { FAKE_CLAUDE_MODE: "nosession" } });
  check("missing session is a protocol error", r2.code === 1 && r2.stderr.includes("session"), r2.stderr);
}

// 7. concurrent same-thread reply: one proceeds, loser exits busy, rounds +1 once
{
  const home = freshHome();
  await confer(["open", "claude", "-t", "race", "seed"], { home });
  const [a, b] = await Promise.all([
    confer(["reply", "race", "r1"], { home, env: { FAKE_CLAUDE_SLEEP: "2" } }),
    confer(["reply", "race", "r2"], { home, env: { FAKE_CLAUDE_SLEEP: "2" } }),
  ]);
  const codes = [a.code, b.code].sort();
  const busy = [a, b].find((r) => r.code === 1);
  check("same-thread race: exactly one wins", codes[0] === 0 && codes[1] === 1, `codes=${a.code},${b.code}`);
  check("same-thread race: loser says busy", busy?.stderr.includes("busy"), busy?.stderr);
  check("same-thread race: rounds incremented once", reg(home).race.rounds === 2, `rounds=${reg(home).race.rounds}`);
  const retry = await confer(["reply", "race", "r3"], { home });
  check("same-thread race: retry after release succeeds", retry.code === 0 && reg(home).race.rounds === 3);
}

// 8. concurrent distinct opens: registry lock protects RMW, both land
{
  const home = freshHome();
  const [a, b] = await Promise.all([
    confer(["open", "claude", "-t", "c1", "q"], { home, env: { FAKE_CLAUDE_SLEEP: "1" } }),
    confer(["open", "codex", "-t", "c2", "q"], { home, env: { FAKE_CODEX_SLEEP: "1" } }),
  ]);
  check("distinct concurrent opens both succeed", a.code === 0 && b.code === 0, `${a.stderr}${b.stderr}`);
  check("distinct concurrent opens both registered", !!reg(home).c1 && !!reg(home).c2);
}

// 9. duplicate-name concurrent open: second is refused (busy or exists), one entry
{
  const home = freshHome();
  const [a, b] = await Promise.all([
    confer(["open", "claude", "-t", "dup", "q"], { home, env: { FAKE_CLAUDE_SLEEP: "1" } }),
    confer(["open", "claude", "-t", "dup", "q"], { home, env: { FAKE_CLAUDE_SLEEP: "1" } }),
  ]);
  check("duplicate concurrent open: exactly one wins", [a.code, b.code].sort().join() === "0,1", `codes=${a.code},${b.code}`);
  check("duplicate concurrent open: single round-1 entry", reg(home).dup.rounds === 1);
}

// 10. name validation on every entry point
{
  const home = freshHome();
  for (const args of [["open", "claude", "-t", "../evil", "q"], ["reply", "../evil", "q"], ["show", "../evil"]]) {
    const r = await confer(args, { home });
    check(`name validation refuses on '${args[0]}'`, r.code === 1 && r.stderr.includes("invalid thread name"));
  }
}

// 11. stale lock from a dead process is stolen, not fatal
{
  const home = freshHome();
  fs.mkdirSync(path.join(home, "locks"), { recursive: true });
  fs.writeFileSync(path.join(home, "locks", "thread-stale.lock"), JSON.stringify({ pid: 999999, nonce: "x", ts: 0 }));
  const r = await confer(["open", "claude", "-t", "stale", "q"], { home });
  check("stale lock (dead pid) is stolen", r.code === 0, r.stderr);
}

console.log(failed ? `\n${failed}/${n} FAILED` : `\nall ${n} passed`);
fs.rmSync(ROOT, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
