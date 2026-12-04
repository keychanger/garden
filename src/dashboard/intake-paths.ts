// Bead-intake on-disk stamp paths and their status reader. A deliberate leaf
// (fs/path/config/paths only, like designer-paths.ts): `garden status` reports
// intake liveness (DELEGATION.md Decision 11) and status.ts is reachable from
// dist/hook.js via header.ts, so these paths cannot live in poller-intake.ts
// — the hook-bundle guard forbids any dashboard/poller-* module there.
import fs from "node:fs";
import path from "node:path";
import { SESSIONS_DIR } from "../config.js";
import { CONTROL_DIR } from "../paths.js";
import { atomicWriteFile } from "./atomic-write.js";

// Mtime records when the last intake pass started; doubles as the throttle
// anchor (see intakeDue in poller-intake.ts). This stamp and the error stamp
// below are written only by the unsandboxed poller, so they live in the
// control tree: in the worker-writable sessions dir, a worker could future-date
// the stamp to hold background intake off, or forge the error board's chip
// shows. A build from before the move kept both in the sessions dir; after the
// deploy the first pass finds no stamp and runs at once, and only an error
// this build stamps is reported.
export function intakeStampPath(project: string): string {
  return path.join(CONTROL_DIR, `intake-last-${project}`);
}

// Touched by `garden poke` (and board's gate keys, via the same CLI) so the
// next poller wake runs intake immediately instead of riding the throttle.
// Stays in the sessions dir, which a sandboxed caller can write.
export function intakePokePath(project: string): string {
  return path.join(SESSIONS_DIR, `intake-poke-${project}`);
}

// JSON {at, message, since} written when an intake pass throws; removed by the
// next successful pass. Present = the newest pass failed; `since` is when the
// current run of failures began.
export function intakeErrorPath(project: string): string {
  return path.join(CONTROL_DIR, `intake-error-${project}`);
}

interface IntakeErrorStamp {
  at: string;
  message: string;
  /** First failure of the current run; absent in a stamp an older build wrote. */
  since?: string;
}

function isIntakeErrorStamp(v: unknown): v is IntakeErrorStamp {
  return typeof v === "object" && v !== null
    && typeof (v as IntakeErrorStamp).at === "string"
    && typeof (v as IntakeErrorStamp).message === "string";
}

// Returns when the current run of failures began: the prior stamp's start, or
// now when this is the first failure since a pass succeeded.
export function writeIntakeError(project: string, message: string): string {
  const at = new Date().toISOString();
  let since = at;
  try {
    const prior: unknown = JSON.parse(fs.readFileSync(intakeErrorPath(project), "utf8"));
    if (isIntakeErrorStamp(prior)) since = prior.since ?? prior.at;
  } catch { /* no prior failure */ }
  const stamp: IntakeErrorStamp = { at, message, since };
  try {
    atomicWriteFile(intakeErrorPath(project), JSON.stringify(stamp));
  } catch { /* best-effort; the poller log still carries the error */ }
  return since;
}

export function clearIntakeError(project: string): void {
  try { fs.unlinkSync(intakeErrorPath(project)); } catch { /* absent */ }
}

export interface IntakeStatus {
  lastIntakeAt?: string;
  lastIntakeError?: string;
}

// The `garden status --json` transport board's dispatch-stalled chip reads:
// when the last intake pass ran (stamp mtime) and the error the newest pass
// caught, if any.
export function readIntakeStatus(project: string): IntakeStatus {
  const out: IntakeStatus = {};
  try {
    out.lastIntakeAt = fs.statSync(intakeStampPath(project)).mtime.toISOString();
  } catch { /* never ran */ }
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(intakeErrorPath(project), "utf8"));
    if (isIntakeErrorStamp(parsed)) out.lastIntakeError = parsed.message;
  } catch { /* no error stamp */ }
  return out;
}
