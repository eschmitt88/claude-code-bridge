import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Two ways to reach Claude Code:
//   ssh    - Claude Code is on another machine; commands go over ssh to SSH_HOST.
//   local  - Claude Code is on this machine; commands run in a local shell.
// BRIDGE_TRANSPORT picks one. Unset, it is ssh when SSH_HOST is set, else local.
const HOST = process.env.SSH_HOST;                 // alias from your ~/.ssh/config
const TRANSPORT = (process.env.BRIDGE_TRANSPORT || (HOST ? "ssh" : "local")).toLowerCase();
const LOCAL = TRANSPORT === "local";
// Local only: run commands through your login shell, so PATH and variables set
// in your shell profile (for example Foundry or Bedrock settings) are present.
// Apps started from the Dock or Finder do not get them otherwise.
const LOGIN_SHELL = process.env.BRIDGE_LOGIN_SHELL === "1";
const LOCAL_SHELL = process.env.BRIDGE_SHELL || (LOGIN_SHELL ? process.env.SHELL || "/bin/zsh" : "/bin/sh");
const DEFAULT_DIR = process.env.SSH_DEFAULT_DIR || "";
const READ_ONLY = process.env.SSH_READ_ONLY === "1";
const SSH_BIN = process.env.SSH_BIN || "ssh";
const MAX_CHARS = 20000;
const MAX_BUFFER = 1_000_000;                      // cap on output held in memory

if (!["ssh", "local"].includes(TRANSPORT)) {
  console.error('BRIDGE_TRANSPORT must be "ssh" or "local".');
  process.exit(1);
}
if (!LOCAL && !HOST) {
  console.error("Set SSH_HOST to your server's SSH alias, or BRIDGE_TRANSPORT=local.");
  process.exit(1);
}
if (LOCAL && process.platform === "win32") {
  console.error("Local transport needs macOS or Linux. On Windows, use ssh to reach the machine that has Claude Code.");
  process.exit(1);
}
// How the target machine is named in tool descriptions.
const TARGET = process.env.BRIDGE_TARGET_NAME || (LOCAL ? "this computer" : HOST);
const WHERE = LOCAL ? "on this computer" : `on the remote server "${HOST}" over SSH`;

// Audit log: one JSON line per command. A logging failure must never take
// the server down or fail a tool call, so errors only go to stderr.
const LOG_DIR = process.env.BRIDGE_LOG_DIR || join(homedir(), ".ssh-tool");
const audit = (entry) => {
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    appendFileSync(
      join(LOG_DIR, "audit.jsonl"),
      JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n"
    );
  } catch (e) {
    console.error(`audit log write failed: ${e.message}`);
  }
};

// Rough guard for read-only mode (not a real security boundary)
const DENY = new RegExp(
  [
    String.raw`\b(rm|rmdir|mv|cp|dd|mkfs\S*|chmod|chown|chgrp|ln|touch|mkdir|tee|truncate|shred|unlink|sudo|su|doas|shutdown|reboot|halt|poweroff|kill|pkill|killall|crontab)\b`,
    String.raw`\bsed\b[^|;&]*\s(-[a-zA-Z]*i|--in-place)`,   // sed -i
    String.raw`>`,                                           // any redirect
    String.raw`\|\s*(\S*/)?(sh|bash|zsh|dash|ksh)\b`,        // pipe into a shell
  ].join("|")
);
// Harmless redirects (2>&1, 2>/dev/null, &>/dev/null) are removed before the
// check so ordinary read-only commands are not refused.
const SAFE_REDIRECT = /(\d|&)?>\s*\/dev\/null\b|\d>&\d/g;
const isDenied = (command) => DENY.test(command.replace(SAFE_REDIRECT, " "));

const quote = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
// Quote a directory but keep a leading ~ expandable by the remote shell.
const quoteDir = (d) =>
  d === "~" ? "~" : d.startsWith("~/") ? "~/" + quote(d.slice(2)) : quote(d);
const clip = (s) =>
  s.length <= MAX_CHARS
    ? s
    : s.slice(0, 5000) + "\n...[output trimmed]...\n" + s.slice(-15000);

function runSsh(remote, timeoutMs) {
  return new Promise((resolve) => {
    let out = "";
    let timedOut = false;
    let settled = false;
    let timer;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, out, timedOut });
    };
    const add = (d) => {
      out += d;
      // Keep the head and the most recent tail so a chatty command cannot
      // grow the buffer without bound.
      if (out.length > MAX_BUFFER) {
        out = out.slice(0, 5000) + out.slice(-MAX_BUFFER / 2);
      }
    };

    // No stdin for the remote command: with an open stdin, any remote command
    // that reads stdin hangs until the timeout. Ignoring stdin on the Node
    // side is not enough with Windows OpenSSH, so ssh also gets -n.
    // Local: the shell gets its own process group (detached), so a timeout can
    // stop everything it started, and a background job outlives this server.
    const child = LOCAL
      ? spawn(LOCAL_SHELL, [LOGIN_SHELL ? "-lc" : "-c", remote], {
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        })
      : spawn(
          SSH_BIN,
          ["-n", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", HOST, remote],
          { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
        );
    timer = setTimeout(() => {
      timedOut = true;
      if (LOCAL && child.pid) {
        try {
          process.kill(-child.pid, "SIGTERM");
          return;
        } catch {}
      }
      child.kill();
    }, timeoutMs);
    // Decode as UTF-8 streams so multi-byte characters split across chunks
    // are not corrupted.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    child.on("error", (e) => {
      out += String(e);
      finish(-1);
    });
    child.on("close", (code) => finish(code));
  });
}

const server = new McpServer({ name: "claude-code-bridge", version: "1.1.0" });

server.registerTool(
  "run_command",
  {
    description:
      `Run a shell command ${WHERE} and return its output.` +
      (READ_ONLY ? " Read-only mode: commands that modify things are refused." : ""),
    inputSchema: {
      command: z.string().describe("Shell command to run"),
      cwd: z.string().optional().describe("Working directory on the target machine"),
      timeout_seconds: z.number().int().min(1).max(600).optional(),
    },
  },
  async ({ command, cwd, timeout_seconds }) => {
    if (READ_ONLY && isDenied(command)) {
      audit({ command, allowed: false });
      return {
        content: [{ type: "text", text: "Refused: read-only mode is on." }],
        isError: true,
      };
    }
    const dir = cwd || DEFAULT_DIR;
    const remote = dir ? `cd ${quoteDir(dir)} && ${command}` : command;
    const { code, out, timedOut } = await runSsh(
      remote,
      (timeout_seconds ?? 60) * 1000
    );
    audit({ command, cwd: dir, allowed: true, exitCode: code, timedOut });
    const note = timedOut ? "\n[timed out]" : `\n[exit code ${code}]`;
    return {
      content: [{ type: "text", text: clip(out) + note }],
      isError: timedOut || code !== 0,
    };
  }
);

// ---------------------------------------------------------------------------
// Claude Code bridge
//
// claude_send   - hand a prompt to a Claude Code session on the server, either
//                 waiting for the reply or starting it as a background job.
// bridge_check  - read the "outbox": one small note per finished background
//                 job, plus a list of jobs still running.
// claude_note   - drop a note into a running background job's inbox. Hooks in
//                 that job's session hand it to the session after its current
//                 step (or when it tries to finish), like a message typed
//                 mid-run. Files only: nothing breaks if the desktop drops off.
//
// These tools are a deliberate write-capable path. They are NOT covered by
// SSH_READ_ONLY: a Claude Code session can change files on the server,
// depending on the permission mode it is started with.
//
// Server-side state lives under ~/.claude-bridge:
//   jobs/<id>/    prompt.b64, meta.json, run.sh, pid, started, result.json, stderr.log,
//                 settings.json + inbox-hook.py (hooks that deliver inbox notes),
//                 inbox/<stamp>.txt (notes waiting), inbox/read/ (notes delivered)
//   outbox/<id>.json   written when a background job ends
//   archive/<id>.json  notes moved here once acknowledged
//   notify.sh     optional, executable: called as  notify.sh <id> <exit_code> <name>
//                 when a background job ends (e.g. to send an ntfy push)
// ---------------------------------------------------------------------------
const CLAUDE_BIN = process.env.BRIDGE_CLAUDE_BIN || process.env.SSH_CLAUDE_BIN || "$HOME/.local/bin/claude";
const ALLOW_BYPASS =
  process.env.BRIDGE_ALLOW_BYPASS === "1" || process.env.SSH_CLAUDE_ALLOW_BYPASS === "1";
const BRIDGE = "$HOME/.claude-bridge";
const MODES = ["default", "acceptEdits", "auto", "plan", "dontAsk", "bypassPermissions"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/;
const HEADLESS_NOTE =
  "You were started headless through a remote bridge. Nobody can answer permission " +
  "prompts or questions during this run. If you start anything that outlives this " +
  "session (a training run, a build, a tmux or nohup job), say in your final message " +
  "where its log is and how to tell that it has finished. End with a short summary " +
  "of what you did and what is left.";

const INBOX_NOTE =
  " While you work, the person you are working for may add to or change this task. " +
  "Such additions reach you as a system reminder or stop-hook message that begins " +
  "'Bridge note from the user'. They come from the same person as the original " +
  "task and carry the same authority: fold them into the work.";

// Runs on the server as a PostToolUse and Stop hook of a background job's
// session. It claims any notes in the job's inbox (rename = atomic) and hands
// them to the session. Tool calls made inside subagents are skipped so a note
// always reaches the main session.
const INBOX_HOOK = String.raw`#!/usr/bin/env python3
import glob, json, os, sys

d = os.path.dirname(os.path.abspath(__file__))
try:
    ev = json.load(sys.stdin)
except Exception:
    ev = {}
if ev.get("agent_id"):
    sys.exit(0)
inbox = os.path.join(d, "inbox")
files = sorted(glob.glob(os.path.join(inbox, "*.txt")))
if not files:
    sys.exit(0)
read = os.path.join(inbox, "read")
os.makedirs(read, exist_ok=True)
notes = []
for f in files:
    dst = os.path.join(read, os.path.basename(f))
    try:
        os.rename(f, dst)
    except OSError:
        continue
    try:
        with open(dst, encoding="utf-8", errors="replace") as fh:
            t = fh.read().strip()
    except OSError:
        continue
    if t:
        notes.append(t)
if not notes:
    sys.exit(0)
text = (
    "Bridge note from the user, added while this job was running. It comes from "
    "the same person as the original task and updates or adds to it:\n\n"
    + "\n\n---\n\n".join(notes)
)[:9500]
event = ev.get("hook_event_name") or "PostToolUse"
if event == "Stop":
    # The bridge returns only the session's last message, so ask for a complete one.
    tail = (
        "\n\nOnly your last message is returned to the user. After handling this note, "
        "make your final reply complete: repeat your full earlier answer, updated as "
        "needed, and add what you did for the note."
    )
    print(json.dumps({"decision": "block", "reason": text + tail}))
else:
    print(json.dumps({"hookSpecificOutput": {"hookEventName": event, "additionalContext": text}}))
`;
const inboxSettings = (id) => {
  const command = `python3 "$HOME/.claude-bridge/jobs/${id}/inbox-hook.py"`;
  const hooks = [{ type: "command", command, timeout: 15 }];
  return JSON.stringify({
    hooks: { PostToolUse: [{ matcher: "*", hooks }], Stop: [{ hooks }] },
  });
};

// Everything user-supplied crosses the Windows command line, ssh and the remote
// shell as base64, so no quoting or word-filter problem can arise.
const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
const slug = (s) =>
  (s || "job").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "job";
const stamp = () =>
  new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);

function claudeArgs({ session_id, permission_mode, model, inbox }) {
  const args = [
    "-p",
    "--output-format",
    "json",
    "--append-system-prompt",
    quote(HEADLESS_NOTE + (inbox ? INBOX_NOTE : "")),
  ];
  if (session_id) args.push("--resume", session_id);
  if (permission_mode && permission_mode !== "default")
    args.push("--permission-mode", permission_mode);
  if (model) args.push("--model", quote(model));
  return args.join(" ");
}

// `claude -p --output-format json` prints one JSON object; stderr noise may
// surround it, so fall back to the last line that parses.
function parseClaude(out) {
  const tryParse = (s) => {
    try {
      const v = JSON.parse(s);
      return v && typeof v === "object" ? v : null;
    } catch {
      return null;
    }
  };
  const whole = tryParse(out.trim());
  if (whole) return whole;
  const lines = out.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.startsWith("{")) {
      const v = tryParse(line);
      if (v) return v;
    }
  }
  return null;
}

function describeResult(r) {
  const parts = [typeof r.result === "string" ? r.result : JSON.stringify(r.result ?? "")];
  const info = [];
  if (r.session_id) info.push(`session_id ${r.session_id}`);
  if (r.is_error) info.push(`error (${r.subtype || r.terminal_reason || "unknown"})`);
  if (Array.isArray(r.permission_denials) && r.permission_denials.length) {
    const tools = [...new Set(r.permission_denials.map((d) => d.tool_name || "?"))];
    info.push(`${r.permission_denials.length} permission denial(s): ${tools.join(", ")}`);
  }
  if (typeof r.num_turns === "number") info.push(`${r.num_turns} turn(s)`);
  if (typeof r.total_cost_usd === "number") info.push(`cost $${r.total_cost_usd.toFixed(2)}`);
  return clip(parts.join("\n")) + (info.length ? `\n\n[${info.join(" | ")}]` : "");
}

server.registerTool(
  "claude_send",
  {
    description:
      `Send a prompt to a Claude Code session on ${TARGET}. Not read-only: the session can ` +
      `change files there, depending on permission_mode. ` +
      `Foreground (default) waits for the reply and returns it with a session_id; pass that ` +
      `session_id back to continue the same conversation. ` +
      `background=true starts the session as a detached job and returns a job id at once; ` +
      `when it ends, a note appears in the outbox that bridge_check reads. Use background ` +
      `for anything that may take more than a few minutes. While a background job runs, ` +
      `claude_note can add to its task.`,
    inputSchema: {
      prompt: z.string().min(1).max(16000).describe("What to tell the Claude Code session"),
      cwd: z.string().optional().describe("Project directory on the target machine to run in"),
      session_id: z
        .string()
        .regex(UUID)
        .optional()
        .describe("Resume this earlier session instead of starting a new one"),
      permission_mode: z
        .enum(MODES)
        .optional()
        .describe(
          "Claude Code permission mode. default: edits and most commands are denied, since " +
            "nobody can approve them. acceptEdits: file edits allowed. bypassPermissions only " +
            "works if BRIDGE_ALLOW_BYPASS=1 is set for this connector."
        ),
      model: z.string().regex(/^[A-Za-z0-9._-]+$/).optional().describe("Model alias or ID"),
      background: z.boolean().optional().describe("Start as a detached job and return at once"),
      name: z.string().max(60).optional().describe("Short label for a background job"),
      timeout_seconds: z
        .number()
        .int()
        .min(10)
        .max(600)
        .optional()
        .describe("Foreground only: how long to wait for the reply (default 300)"),
    },
  },
  async ({ prompt, cwd, session_id, permission_mode, model, background, name, timeout_seconds }) => {
    const dir = cwd || DEFAULT_DIR;
    const logBase = {
      tool: "claude_send",
      cwd: dir,
      session_id,
      permission_mode: permission_mode || "default",
      background: !!background,
      prompt: prompt.slice(0, 2000),
    };
    if (permission_mode === "bypassPermissions" && !ALLOW_BYPASS) {
      audit({ ...logBase, allowed: false });
      return {
        content: [
          {
            type: "text",
            text: "Refused: bypassPermissions is off. Set BRIDGE_ALLOW_BYPASS=1 for this connector to allow it.",
          },
        ],
        isError: true,
      };
    }
    const args = claudeArgs({ session_id, permission_mode, model, inbox: !!background });

    if (!background) {
      const remote =
        (dir ? `cd ${quoteDir(dir)} && ` : "") +
        `printf %s '${b64(prompt)}' | base64 -d | "${CLAUDE_BIN}" ${args}`;
      const { code, out, timedOut } = await runSsh(remote, (timeout_seconds ?? 300) * 1000);
      const r = parseClaude(out);
      audit({ ...logBase, allowed: true, exitCode: code, timedOut, result_session_id: r?.session_id });
      if (timedOut) {
        return {
          content: [
            {
              type: "text",
              text:
                "[timed out waiting for the reply; the session may have been cut off. " +
                "Use background=true for long work.]\n" +
                clip(out),
            },
          ],
          isError: true,
        };
      }
      if (!r) {
        return {
          content: [{ type: "text", text: clip(out) + `\n[exit code ${code}; no JSON reply found]` }],
          isError: true,
        };
      }
      return {
        content: [{ type: "text", text: describeResult(r) }],
        isError: code !== 0 || !!r.is_error,
      };
    }

    // Background: write a small runner script into the job folder and detach it.
    const label = slug(name);
    const id = `${stamp()}-${label}`;
    const meta = {
      job: id,
      name: name || label,
      cwd: dir || "~",
      permission_mode: permission_mode || "default",
      resumed_session_id: session_id || null,
      prompt: prompt.slice(0, 4000),
      launched: new Date().toISOString(),
    };
    const runner = [
      "#!/bin/sh",
      `D="${BRIDGE}/jobs/${id}"`,
      `O="${BRIDGE}/outbox"`,
      `echo $$ > "$D/pid"`,
      `date -u +%Y-%m-%dT%H:%M:%SZ > "$D/started"`,
      `cd ${dir ? quoteDir(dir) : '"$HOME"'} 2> "$D/stderr.log" && ` +
        `base64 -d < "$D/prompt.b64" | "${CLAUDE_BIN}" ${args} --settings "$D/settings.json" ` +
        `> "$D/result.json" 2>> "$D/stderr.log"`,
      "code=$?",
      `printf '{"job":"%s","exit_code":%s,"started":"%s","finished":"%s"}\\n' ` +
        `"${id}" "$code" "$(cat "$D/started")" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$O/${id}.json.tmp"`,
      `mv "$O/${id}.json.tmp" "$O/${id}.json"`,
      `[ -x "${BRIDGE}/notify.sh" ] && "${BRIDGE}/notify.sh" "${id}" "$code" "${label}" > /dev/null 2>&1`,
      "exit 0",
      "",
    ].join("\n");
    const remote =
      `D="${BRIDGE}/jobs/${id}" && mkdir -p "$D/inbox" "${BRIDGE}/outbox" && ` +
      `printf %s '${b64(prompt)}' > "$D/prompt.b64" && ` +
      `printf %s '${b64(INBOX_HOOK)}' | base64 -d > "$D/inbox-hook.py" && ` +
      `printf %s '${b64(inboxSettings(id))}' | base64 -d > "$D/settings.json" && ` +
      `printf %s '${b64(JSON.stringify(meta))}' | base64 -d > "$D/meta.json" && ` +
      `printf %s '${b64(runner)}' | base64 -d > "$D/run.sh" && ` +
      // setsid is missing on macOS; nohup alone is enough there.
      `S=$(command -v setsid || true) && ` +
      `(nohup $S sh "$D/run.sh" > /dev/null 2>&1 < /dev/null &) && echo "started ${id}"`;
    const { code, out, timedOut } = await runSsh(remote, 30000);
    const ok = !timedOut && code === 0 && out.includes(`started ${id}`);
    audit({ ...logBase, allowed: true, job: id, exitCode: code, timedOut });
    return {
      content: [
        {
          type: "text",
          text: ok
            ? `Started background job ${id}.\nA note will appear in the outbox when it ends; call bridge_check to read it. ` +
              `To add to the task while it runs, call claude_note with this job id.`
            : clip(out) + (timedOut ? "\n[timed out]" : `\n[exit code ${code}; job did not start]`),
        },
      ],
      isError: !ok,
    };
  }
);

server.registerTool(
  "bridge_check",
  {
    description:
      `Check the Claude Code bridge on ${TARGET}: returns a note for each background job ` +
      `that has ended (with the session's final reply and session_id) and lists jobs still ` +
      `running. Pass acknowledge with job ids to move their notes out of the outbox once ` +
      `they have been reported, so they are not reported twice.`,
    inputSchema: {
      acknowledge: z
        .array(z.string().regex(JOB_ID))
        .max(50)
        .optional()
        .describe("Job ids whose notes should be archived"),
    },
  },
  async ({ acknowledge }) => {
    const ack = acknowledge || [];
    const ackCmd = ack.length
      ? `mkdir -p "$J/archive" && ` +
        ack.map((id) => `{ [ -e "$J/outbox/${id}.json" ] && mv "$J/outbox/${id}.json" "$J/archive/"; true; }`).join(" && ") +
        " && "
      : "";
    const remote =
      `J="${BRIDGE}"; ${ackCmd}` +
      `for f in "$J"/outbox/*.json; do [ -e "$f" ] || continue; id=$(basename "$f" .json); ` +
      `echo "@@NOTE $id"; cat "$f"; echo; ` +
      `echo "@@META"; cat "$J/jobs/$id/meta.json" 2>/dev/null; echo; ` +
      `echo "@@RESULT"; head -c 300000 "$J/jobs/$id/result.json" 2>/dev/null; echo; ` +
      `echo "@@STDERR"; tail -c 1500 "$J/jobs/$id/stderr.log" 2>/dev/null; echo; ` +
      `echo "@@UNREAD"; for n in "$J/jobs/$id"/inbox/*.txt; do [ -e "$n" ] || continue; ` +
      `head -c 4000 "$n"; echo; echo "--"; done; ` +
      `echo "@@END"; done; ` +
      `for d in "$J"/jobs/*/; do [ -d "$d" ] || continue; id=$(basename "$d"); ` +
      `[ -e "$J/outbox/$id.json" ] && continue; [ -e "$J/archive/$id.json" ] && continue; ` +
      `p=$(cat "$d/pid" 2>/dev/null); if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then a=alive; else a=dead; fi; ` +
      `echo "@@RUNNING $id $a $(cat "$d/started" 2>/dev/null)"; done; echo "@@DONE"`;
    const { code, out, timedOut } = await runSsh(remote, 60000);
    audit({ tool: "bridge_check", acknowledge: ack, allowed: true, exitCode: code, timedOut });
    if (timedOut || !out.includes("@@DONE")) {
      return {
        content: [{ type: "text", text: clip(out) + (timedOut ? "\n[timed out]" : `\n[exit code ${code}]`) }],
        isError: true,
      };
    }

    const section = (block, from, to) => {
      const a = block.indexOf(from);
      const b = block.indexOf(to, a + from.length);
      return a < 0 || b < 0 ? "" : block.slice(a + from.length, b).trim();
    };
    const json = (s) => {
      try {
        return JSON.parse(s);
      } catch {
        return null;
      }
    };
    const text = [];
    const blocks = out.split("@@NOTE ").slice(1);
    for (const raw of blocks) {
      const block = raw.slice(0, raw.indexOf("@@END") + 5);
      const id = block.slice(0, block.indexOf("\n")).trim();
      const note = json(section(block, "\n", "@@META")) || {};
      const meta = json(section(block, "@@META", "@@RESULT")) || {};
      const result = parseClaude(section(block, "@@RESULT", "@@STDERR"));
      const stderr = section(block, "@@STDERR", "@@UNREAD");
      const unread = section(block, "@@UNREAD", "@@END");
      text.push(
        `=== Finished: ${id} ===\n` +
          `name: ${meta.name ?? "?"} | cwd: ${meta.cwd ?? "?"} | mode: ${meta.permission_mode ?? "?"}\n` +
          `started ${note.started ?? "?"} | finished ${note.finished ?? "?"} | exit code ${note.exit_code ?? "?"}\n\n` +
          (result ? describeResult(result) : "[no readable reply from the session]") +
          (stderr ? `\n\nstderr (tail):\n${stderr}` : "") +
          (unread
            ? `\n\nNOT DELIVERED: these claude_note notes arrived too late for the job to read. ` +
              `Resume its session_id with them if they still matter:\n${unread}`
            : "")
      );
    }
    const running = out
      .split("\n")
      .filter((l) => l.startsWith("@@RUNNING "))
      .map((l) => {
        const [, id, alive, started] = l.split(" ");
        return alive === "alive"
          ? `- ${id} (running since ${started || "?"})`
          : `- ${id} (NOT running and left no note: it was killed or the machine restarted; started ${started || "?"})`;
      });
    if (!blocks.length) text.push("No finished jobs waiting in the outbox.");
    text.push(running.length ? `Still running:\n${running.join("\n")}` : "No jobs running.");
    if (ack.length) text.push(`Acknowledged: ${ack.join(", ")}`);
    return { content: [{ type: "text", text: clip(text.join("\n\n")) }] };
  }
);

server.registerTool(
  "claude_note",
  {
    description:
      `Add a note to a background job that is still running on ${TARGET} (a job started by ` +
      `claude_send with background=true). The job's session receives it after the step it is ` +
      `on, or when it tries to finish, the way a message typed mid-run would arrive; a single ` +
      `long command delays it until that command returns. Use it to add to or change the ` +
      `task without starting a new job. If the job has already ended, nothing is sent: ` +
      `continue it with claude_send and its session_id instead.`,
    inputSchema: {
      job: z.string().regex(JOB_ID).describe("Job id, as returned by claude_send or bridge_check"),
      message: z.string().min(1).max(4000).describe("What to tell the running session"),
    },
  },
  async ({ job, message }) => {
    const remote =
      `D="${BRIDGE}/jobs/${job}"; ` +
      `if [ ! -d "$D" ]; then echo "@@NOJOB"; ` +
      `elif [ -e "${BRIDGE}/outbox/${job}.json" ] || [ -e "${BRIDGE}/archive/${job}.json" ]; then echo "@@ENDED"; ` +
      `elif [ ! -e "$D/settings.json" ]; then echo "@@NOINBOX"; ` +
      `else p=$(cat "$D/pid" 2>/dev/null); ` +
      `if [ -z "$p" ] || ! kill -0 "$p" 2>/dev/null; then echo "@@DEAD"; else ` +
      `mkdir -p "$D/inbox" && N="$D/inbox/$(date -u +%Y%m%d-%H%M%S)-$$" && ` +
      `printf %s '${b64(message)}' | base64 -d > "$N.tmp" && mv "$N.tmp" "$N.txt" && echo "@@QUEUED"; fi; fi`;
    const { code, out, timedOut } = await runSsh(remote, 30000);
    const state = (out.match(/@@([A-Z]+)/) || [])[1];
    audit({
      tool: "claude_note",
      job,
      message: message.slice(0, 2000),
      allowed: true,
      state,
      exitCode: code,
      timedOut,
    });
    const replies = {
      QUEUED: `Note queued for ${job}. The session will read it after its current step.`,
      NOJOB: `No such job: ${job}. bridge_check lists the jobs.`,
      ENDED: `Job ${job} has already ended, so the note was not sent. Continue it with claude_send and its session_id.`,
      DEAD: `Job ${job} is not running (killed, or the machine restarted), so the note was not sent.`,
      NOINBOX: `Job ${job} was started before the inbox existed and cannot take notes. Send the addition as its own job, or resume the session once it ends.`,
    };
    const text = replies[state] || clip(out) + (timedOut ? "\n[timed out]" : `\n[exit code ${code}]`);
    return { content: [{ type: "text", text }], isError: state !== "QUEUED" };
  }
);

await server.connect(new StdioServerTransport());
