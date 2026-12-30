#!/usr/bin/env node

/**
 * init/compact-hook.ts
 *
 * Runs after Claude Code compacts the conversation, as a SessionStart hook with
 * the matcher "compact": what that prints is added to the context, which a
 * PostCompact hook's output is not.
 *
 * Implemented as a node script (rather than `echo`) so output is identical
 * on cmd.exe, PowerShell, bash, and zsh. cmd.exe's `echo` prints the
 * surrounding quotes, which produces ugly output on Windows.
 */

console.log(
  "[fullstack-guard] Context was compacted. " +
  "Call get_session_state to see which files this session changed and what is still open."
);
