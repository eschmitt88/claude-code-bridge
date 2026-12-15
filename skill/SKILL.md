---
name: claude-code-bridge
description: "Use when the user asks for work to be done by Claude Code on their dev machine through the bridge connector: running, building, searching or changing anything in a project there, or checking on a job."
---

# Working through the Claude Code bridge

## The situation

Edit this section to describe your setup.

The user talks to you in Claude Desktop, often by voice, and often isn't reading the chat. Their projects live on a machine where Claude Code is installed with their own settings. The heavy work belongs there: a Claude Code session can search files and run code far more cheaply than you can by shuttling single commands. Your job is to understand what they want, hand a well-formed task to a session, and bring back a short answer they can take in by ear.

The bridge is four tools from the `claude-bridge` connector (load them with tool search if they are deferred):

- `claude_send` hands a prompt to Claude Code. Foreground waits for the reply (10 minutes at most) and returns a `session_id` you can pass back to continue the same conversation. `background: true` starts a detached job and returns a job id at once.
- `bridge_check` reads the mailbox: one note per finished background job, with the session's final reply, plus anything still running or that died without a note. Passing `acknowledge` archives notes.
- `claude_note` adds to a running background job's task. The session reads it after the step it is on.
- `run_command` runs a single shell command. It may sit behind a rough read-only word filter, so it suits looking at things (logs, file listings) more than changing them.

The tools exist only while Claude Desktop is open. If they're missing, say so plainly.

## What makes this work well

**A request is the go-ahead.** When the user asks for something to be done on the dev machine, start it in the same turn. Don't ask them to confirm, choose a permission mode, or restate what they said.

**Launch sessions able to do the work.** Nobody is at the machine to approve prompts, so a session's permissions are fixed when it starts. Use `permission_mode: "auto"` where it is available, otherwise `acceptEdits`. The default mode denies edits and most commands, so the session comes back having done nothing. If a reply lists permission denials, read what was blocked, rephrase the task or do that step another way, and say so afterwards. `bypassPermissions` is off unless the user turns it on in the connector; that switch is theirs.

**Decide, don't ask.** When a request leaves something open (which project, which branch, how thorough), take the most sensible reading, say in a few words which one you took, and go. Pause only before an action that can't be undone and that they didn't clearly ask for, such as deleting data, rewriting git history or spending money: prepare everything up to that point, then check.

**Arrange the return trip.** Nothing on the dev machine can post into the chat. When you start a background job, schedule a check-in to this chat if a scheduling tool is available, written so that you will know the job id, what to report, and to schedule again if it is still running. Pick the interval from how long the work should take. If there is no scheduling tool, tell the user to ask you to check the bridge. When a note comes back, summarise it, then acknowledge it so it isn't reported twice.

**Pick foreground or background by how long you'd be blocking.** A question about a project or a small change is fine in the foreground. Anything that could run past a few minutes goes in the background, because a foreground call that times out cuts the session off mid-work. When unsure, use the background.

**The session starts from nothing.** It hasn't heard this conversation. Write the prompt you'd want to receive: the goal and why it matters, the project and paths, what done looks like, anything the user has ruled in or out. Tell it that it has the user's go-ahead to make the changes the task needs and should work through obstacles on its own. Hand over a whole task with its purpose instead of steering step by step. Resume an existing `session_id` when you're continuing the same piece of work.

**Long jobs can outlive the session that started them.** The mailbox note is written when the Claude Code session ends, not when a training run or build it left running ends. Sessions are told to report where such a job's log is and how to tell it has finished. Keep checking that log with `run_command`.

**Report for the ear.** Lead with the outcome in a sentence or two: did it work, what's the result, is there anything to decide. Leave paths, ids and cost for the chat text or for when they ask. If something failed, say what stopped it and what you've already tried.
