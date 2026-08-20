/**
 * Heartbeat-delta no-progress detection.
 *
 * Compares worker-heartbeat events across dispatch cycles for a single child.
 * When step_cursor (or progress_pct) fails to advance across N consecutive
 * heartbeats, the child is flagged as making no progress.
 *
 * Deterministic — operates entirely on telemetry JSONL. Zero new model calls.
 *
 * Reference: recursive-execution-skill/src/noProgressDetector.mjs
 *   (Patience-based stagnation detection on evaluation scores;
 *    adapted here for heartbeat step_cursor / progress_pct delta).
 */

import { existsSync, readFileSync } from "node:fs";

// ── Types ────────────────────────────────────────────────────────────────────

/**
 * A single parsed worker-heartbeat event from the telemetry JSONL stream.
 */
export interface HeartbeatEntry {
  event: "worker-heartbeat";
  run_id: string;
  child_id: string;
  step_cursor: string;
  timestamp: string;
  progress_pct?: number;
  files_changed?: number;
  current_file?: string;
}

/**
 * Result of a no-progress detection check.
 */
export interface NoProgressResult {
  /** True when the child has been flagged for no progress. */
  noProgress: boolean;
  /** Number of consecutive heartbeats with no delta. */
  stagnationStreak: number;
  /** Configured threshold that triggers no-progress. */
  stagnationThreshold: number;
  /** Total heartbeats found for this child. */
  totalHeartbeats: number;
  /** The step_cursor value that is repeating (if stagnant). */
  stagnantStepCursor: string | null;
  /** Timestamp of the first heartbeat in the stagnant streak. */
  stagnantSince: string | null;
}

// ── Configuration ─────────────────────────────────────────────────────────────

export interface NoProgressDetectorConfig {
  /**
   * Number of consecutive heartbeats with unchanged step_cursor before
   * flagging no-progress. Default: 3.
   */
  stagnationThreshold: number;
  /**
   * When true, also check progress_pct for delta. When false, only
   * step_cursor changes count as progress.
   */
  useProgressPct: boolean;
}

export const DEFAULT_CONFIG: NoProgressDetectorConfig = {
  stagnationThreshold: 3,
  useProgressPct: true,
};

// ── Parsing ──────────────────────────────────────────────────────────────────

/**
 * Parse all worker-heartbeat events for a specific child from a telemetry JSONL file.
 * Returns them in chronological order (oldest first).
 */
export function parseHeartbeats(
  telemetryFile: string,
  childId: string,
): HeartbeatEntry[] {
  if (!existsSync(telemetryFile)) return [];

  let content: string;
  try {
    content = readFileSync(telemetryFile, "utf-8");
  } catch {
    return [];
  }

  const lines = content.trim().split("\n").filter(Boolean);
  const entries: HeartbeatEntry[] = [];

  for (const line of lines) {
    try {
      const event = JSON.parse(line) as HeartbeatEntry;
      if (event.event === "worker-heartbeat" && event.child_id === childId) {
        entries.push(event);
      }
    } catch {
      // Skip malformed lines.
      continue;
    }
  }

  // Sort chronologically.
  entries.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  return entries;
}

// ── Detection logic ───────────────────────────────────────────────────────────

/**
 * Detect whether a child is making no progress based on its heartbeat history.
 *
 * Algorithm (deterministic):
 *   1. Parse all worker-heartbeat events for the child from telemetry JSONL.
 *   2. Walk chronologically, comparing each heartbeat to the previous one.
 *   3. If step_cursor is unchanged AND (optionally) progress_pct did not
 *      advance, increment the stagnation streak.
 *   4. When the streak reaches `stagnationThreshold`, flag no-progress.
 *
 * Returns a NoProgressResult describing the detection outcome.
 */
export function detectNoProgress(
  telemetryFile: string,
  childId: string,
  config: Partial<NoProgressDetectorConfig> = {},
): NoProgressResult {
  const cfg: NoProgressDetectorConfig = { ...DEFAULT_CONFIG, ...config };
  const heartbeats = parseHeartbeats(telemetryFile, childId);

  if (heartbeats.length === 0) {
    return {
      noProgress: false,
      stagnationStreak: 0,
      stagnationThreshold: cfg.stagnationThreshold,
      totalHeartbeats: 0,
      stagnantStepCursor: null,
      stagnantSince: null,
    };
  }

  let streak = 0;
  let stagnantSince: string | null = null;
  let stagnantStepCursor: string | null = null;

  for (let i = 1; i < heartbeats.length; i++) {
    const prev = heartbeats[i - 1];
    const curr = heartbeats[i];

    const stepCursorChanged = prev.step_cursor !== curr.step_cursor;
    const progressPctAdvanced =
      cfg.useProgressPct &&
      typeof prev.progress_pct === "number" &&
      typeof curr.progress_pct === "number" &&
      curr.progress_pct > prev.progress_pct;

    if (stepCursorChanged || progressPctAdvanced) {
      // Progress detected — reset streak.
      streak = 0;
      stagnantSince = null;
      stagnantStepCursor = null;
    } else {
      // No progress — extend the stagnant run.
      streak += 1;
      if (streak === 1) {
        stagnantSince = curr.timestamp;
      }
      stagnantStepCursor = curr.step_cursor;
      if (streak >= cfg.stagnationThreshold) {
        // Early-exit: stagnation confirmed, no need to continue.
        break;
      }
    }
  }

  return {
    noProgress: streak >= cfg.stagnationThreshold,
    stagnationStreak: streak,
    stagnationThreshold: cfg.stagnationThreshold,
    totalHeartbeats: heartbeats.length,
    stagnantStepCursor,
    stagnantSince,
  };
}

/**
 * Convenience: returns true when no-progress is detected.
 */
export function isStagnant(
  telemetryFile: string,
  childId: string,
  config?: Partial<NoProgressDetectorConfig>,
): boolean {
  return detectNoProgress(telemetryFile, childId, config).noProgress;
}
