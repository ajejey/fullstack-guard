#!/usr/bin/env node

/**
 * init/compact-hook.ts
 *
 * Runs after Claude Code compacts the conversation (PostCompact hook).
 * Output is injected into the resumed context so Claude knows to recover
 * its task state via fullstack-guard tools instead of re-deriving it.
 *
 * Implemented as a node script (rather than `echo`) so output is identical
 * on cmd.exe, PowerShell, bash, and zsh. cmd.exe's `echo` prints the
 * surrounding quotes, which produces ugly output on Windows.
 */

console.log(
  "[fullstack-guard] Context was compacted. " +
  "Call get_session_state and get_project_context to recover your task context."
);
