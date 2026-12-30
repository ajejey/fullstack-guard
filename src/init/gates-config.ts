/**
 * init/gates-config.ts
 *
 * Single source of truth for whether an enforcement gate is active.
 *
 * DESIGN PRINCIPLE: fullstack-guard is a co-developed assistant, not an
 * authority. Every gate must be bypassable — none may ever physically wedge
 * the developer's work. Claude remains the ultimate decider while coding.
 *
 * Bypass layers, highest priority first:
 *   1. FSG_GATES_OFF=1            → ALL gates off (one-flag kill switch)
 *   2. FSG_<GATE>_OFF=1           → that single gate off (see ENV_BY_GATE)
 *   3. .fullstack-guard/gates.json: { "postEditBlock": false, ... } per-gate
 *   4. default                    → ON
 *
 * Resolution fails OPEN toward "enabled" only for config errors, never toward
 * "blocked" — a malformed config must not silently disable safety, but it also
 * must not crash a hook. Any env kill-switch always wins.
 */

import * as fs from "fs";
import * as path from "path";

export type GateName = "postEditBlock" | "prePushGate" | "preEditGuard";

const ENV_BY_GATE: Record<GateName, string> = {
  postEditBlock: "FSG_POST_EDIT_OFF",
  prePushGate: "FSG_PRE_PUSH_OFF",
  preEditGuard: "FSG_PRE_EDIT_OFF",
};

function isTruthy(v: string | undefined): boolean {
  if (!v) return false;
  const s = v.trim().toLowerCase();
  return s === "1" || s === "true" || s === "yes" || s === "on";
}

/** True if `gate` should enforce; false if bypassed by any layer. */
export function isGateEnabled(gate: GateName, projectRoot: string): boolean {
  // 1. Global kill switch.
  if (isTruthy(process.env.FSG_GATES_OFF)) return false;

  // 2. Per-gate env switch.
  if (isTruthy(process.env[ENV_BY_GATE[gate]])) return false;

  // 3. Per-gate config file.
  try {
    const cfgPath = path.join(projectRoot, ".fullstack-guard", "gates.json");
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf-8"));
      if (cfg && cfg[gate] === false) return false;
    }
  } catch {
    // Malformed config → ignore and stay enabled (don't crash, don't silently disable).
  }

  return true;
}

/** One-line human summary of how to bypass a gate, for inclusion in gate output. */
export function bypassHint(gate: GateName): string {
  return `Bypass: FSG_GATES_OFF=1 (all gates) or ${ENV_BY_GATE[gate]}=1 (this gate), or .fullstack-guard/gates.json {"${gate}": false}.`;
}
