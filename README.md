# claude-code-bridge

A local connector (a stdio MCP server) that lets Claude Desktop hand work to Claude Code. You talk to Claude Desktop, by voice if you like, and it passes tasks to a Claude Code session, waits for the reply or starts a background job, and reports back.

Claude Code can be reached in two ways:

| Transport | Use it when | Needs |
|---|---|---|
| `local` | Claude Desktop and Claude Code are on the same Mac or Linux machine | Nothing beyond Node |
| `ssh` | Claude Desktop is on one machine (Windows is fine) and Claude Code is on another | Key-based SSH to that machine |

Try `local` first if you can install Claude Desktop on the machine that has Claude Code. It has no keys, no network hop and no remote login to set up.

## Before you start

Both routes depend on one thing: **Claude Desktop must allow local connectors** (local MCP servers). On a managed work install an administrator can turn them off. If the connector settings in Claude Desktop don't let you add a local one, nothing here will run, and that is a question for IT.

You also need:

- Node 18 or later on the machine running Claude Desktop
- Claude Code installed and signed in on the target machine (`claude -p "hi"` works in a terminal there)
- `python3` on the target machine (used to deliver mid-run notes to background jobs)

## Install

```
git clone <this repo>
cd claude-code-bridge
npm install
```

Then add the connector to Claude Desktop's config file, `claude_desktop_config.json`, under `mcpServers`, and restart Claude Desktop. Use absolute paths.

### Route A: local (Claude Desktop on the Mac)

```json
{
  "mcpServers": {
    "claude-bridge": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/claude-code-bridge/server.mjs"],
      "env": {
        "BRIDGE_TRANSPORT": "local",
        "BRIDGE_CLAUDE_BIN": "/absolute/path/to/claude",
        "BRIDGE_LOGIN_SHELL": "1",
        "SSH_DEFAULT_DIR": "~/projects"
      }
    }
  }
}
```

Find the two paths with `which node` and `which claude`.

**Foundry, Bedrock or Vertex settings.** Apps started from the Dock don't read your shell profile, so Claude Code launched by the connector may not see the variables that point it at your provider. Any one of these fixes that:

- Put the variables in the `env` block of Claude Code's own `~/.claude/settings.json`. Claude Code reads that file however it is started, so this is the most reliable.
- Set `BRIDGE_LOGIN_SHELL=1` (as above). Commands then run through your login shell. With zsh that loads `~/.zprofile` and `~/.zshenv`, but not `~/.zshrc`, so the variables must be in one of the first two.
- Add the variables to the connector's `env` block in the config above.

### Route B: ssh (Claude Desktop on Windows, Claude Code on the Mac)

Set up a host alias in `~/.ssh/config` on the Windows machine that logs in with a key and no passphrase prompt. `ssh my-mac "echo ok"` must work without asking for anything.

```json
{
  "mcpServers": {
    "claude-bridge": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": ["C:\\path\\to\\claude-code-bridge\\server.mjs"],
      "env": {
        "SSH_HOST": "my-mac",
        "BRIDGE_CLAUDE_BIN": "/absolute/path/on/the/mac/to/claude",
        "SSH_DEFAULT_DIR": "~/projects"
      }
    }
  }
}
```

A non-interactive SSH command doesn't load your full shell profile either, so the note above about provider settings applies here too. `~/.claude/settings.json` on the Mac is the dependable place.

## Settings

| Variable | Meaning |
|---|---|
| `BRIDGE_TRANSPORT` | `local` or `ssh`. Unset: `ssh` if `SSH_HOST` is set, otherwise `local` |
| `SSH_HOST` | ssh only. Host alias from `~/.ssh/config` |
| `SSH_BIN` | ssh only. Path to the ssh program (default `ssh`) |
| `BRIDGE_CLAUDE_BIN` | Path to `claude` on the target machine (default `$HOME/.local/bin/claude`) |
| `BRIDGE_LOGIN_SHELL` | local only. `1` runs commands through your login shell |
| `SSH_DEFAULT_DIR` | Directory commands and sessions start in when none is given |
| `SSH_READ_ONLY` | `1` makes `run_command` refuse commands that look like they change things. A rough word filter, not a security boundary, and it does not apply to `claude_send` |
| `BRIDGE_ALLOW_BYPASS` | `1` allows `permission_mode: bypassPermissions`. Off by default |
| `BRIDGE_TARGET_NAME` | How the target machine is named in tool descriptions |
| `BRIDGE_LOG_DIR` | Where the audit log goes (default `~/.ssh-tool`) |

## Tools

- **`claude_send`** hands a prompt to Claude Code. In the foreground it waits for the reply (up to 10 minutes) and returns a `session_id` that continues the same conversation. With `background: true` it starts a detached job and returns a job id at once.
- **`bridge_check`** reads the mailbox: one note per finished background job, with the session's final reply, plus jobs still running. `acknowledge` archives notes that have been reported.
- **`claude_note`** adds to a running background job's task. The session reads the note after the step it is on.
- **`run_command`** runs one shell command on the target machine, for looking at logs and files.

Nobody is at the target machine to approve prompts, so a session's permissions are fixed when it starts. `permission_mode: "default"` denies edits and most commands. `acceptEdits` allows file edits. `auto` lets the session work on its own with Claude Code's safety check still in place, if your Claude Code version and provider offer it.

## What it leaves on disk

- On the target machine, `~/.claude-bridge/`: a folder per background job (prompt, runner script, result, inbox), an `outbox` of finished-job notes and an `archive`. If an executable `~/.claude-bridge/notify.sh` exists, it is called as `notify.sh <job id> <exit code> <name>` when a background job ends.
- On the machine running Claude Desktop, `audit.jsonl` in the log folder: one line per call, including the first 2,000 characters of each prompt.

## Using it by voice

`skill/SKILL.md` is a skill for Claude Desktop that teaches it how to use the bridge well: start work without asking, pick foreground or background, and arrange a check-in for background jobs. Add it as a skill if your Claude Desktop allows skills, and edit the first section to describe your machine.

A background job can't call back into the chat. Its result arrives only when something calls `bridge_check`. If your Claude Desktop has scheduled check-ins, the skill uses them. If it doesn't, ask "check the bridge" when you want the result.

## Limits

- The local transport needs macOS or Linux. On Windows, use ssh to reach the machine that has Claude Code.
- A foreground call that runs past its timeout is cut off mid-work. Use the background for anything long.
- Background jobs keep running if Claude Desktop closes. Their notes wait in the outbox.
