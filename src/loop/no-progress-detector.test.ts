/**
 * Tests for heartbeat-delta no-progress detection.
 */

import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseHeartbeats,
  detectNoProgress,
  isStagnant,
  type HeartbeatEntry,
} from "./no-progress-detector.js";

// ── Helpers ───────────────────────────────────────────────────────────────────

let tmpRoot: string;

function makeTelemetry(events: Record<string, unknown>[]): string {
  const file = join(tmpRoot, "telemetry.jsonl");
  const lines = events.map((e) => JSON.stringify(e)).join("\n");
  writeFileSync(file, lines + "\n", "utf-8");
  return file;
}

function heartbeat(overrides: Partial<HeartbeatEntry>): HeartbeatEntry {
  return {
    event: "worker-heartbeat",
    run_id: "run-test",
    child_id: "POL-TEST",
    step_cursor: "implement",
    timestamp: new Date().toISOString(),
    progress_pct: 50,
    files_changed: 1,
    current_file: "src/index.ts",
    ...overrides,
  };
}

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "polaris-no-progress-"));
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

// ── parseHeartbeats ──────────────────────────────────────────────────────────

describe("parseHeartbeats", () => {
  it("returns empty array when telemetry file does not exist", () => {
    const result = parseHeartbeats(join(tmpRoot, "nonexistent.jsonl"), "POL-1");
    expect(result).toEqual([]);
  });

  it("returns empty array when telemetry file is empty", () => {
    const file = makeTelemetry([]);
    const result = parseHeartbeats(file, "POL-1");
    expect(result).toEqual([]);
  });

  it("parses heartbeat events for the matching child only", () => {
    const file = makeTelemetry([
      heartbeat({ child_id: "POL-A", timestamp: "2024-01-01T00:00:01Z" }),
      heartbeat({ child_id: "POL-B", timestamp: "2024-01-01T00:00:02Z" }),
      heartbeat({ child_id: "POL-A", timestamp: "2024-01-01T00:00:03Z" }),
    ]);
    const result = parseHeartbeats(file, "POL-A");
    expect(result).toHaveLength(2);
    expect(result.every((e) => e.child_id === "POL-A")).toBe(true);
  });

  it("sorts results chronologically (oldest first)", () => {
    const file = makeTelemetry([
      heartbeat({ timestamp: "2024-01-01T00:00:03Z" }),
      heartbeat({ timestamp: "2024-01-01T00:00:01Z" }),
      heartbeat({ timestamp: "2024-01-01T00:00:02Z" }),
    ]);
    const result = parseHeartbeats(file, "POL-TEST");
    expect(result).toHaveLength(3);
    expect(result[0].timestamp).toBe("2024-01-01T00:00:01Z");
    expect(result[1].timestamp).toBe("2024-01-01T00:00:02Z");
    expect(result[2].timestamp).toBe("2024-01-01T00:00:03Z");
  });

  it("skips malformed JSON lines gracefully", () => {
    const file = join(tmpRoot, "telemetry.jsonl");
    const valid = JSON.stringify(heartbeat({ timestamp: "2024-01-01T00:00:01Z" }));
    writeFileSync(file, valid + "\nnot-json\n", "utf-8");
    const result = parseHeartbeats(file, "POL-TEST");
    expect(result).toHaveLength(1);
  });

  it("ignores non-heartbeat events", () => {
    const file = makeTelemetry([
      { event: "worker-dispatched", child_id: "POL-TEST", timestamp: "2024-01-01T00:00:01Z" },
      heartbeat({ timestamp: "2024-01-01T00:00:02Z" }),
      { event: "worker-result", child_id: "POL-TEST", timestamp: "2024-01-01T00:00:03Z" },
    ]);
    const result = parseHeartbeats(file, "POL-TEST");
    expect(result).toHaveLength(1);
  });
});

// ── detectNoProgress — basic behavior ────────────────────────────────────────

describe("detectNoProgress", () => {
  it("returns noProgress=false when telemetry is empty", () => {
    const file = makeTelemetry([]);
    const result = detectNoProgress(file, "POL-TEST");
    expect(result.noProgress).toBe(false);
    expect(result.stagnationStreak).toBe(0);
    expect(result.totalHeartbeats).toBe(0);
  });

  it("returns noProgress=false with a single heartbeat", () => {
    const file = makeTelemetry([
      heartbeat({ step_cursor: "implement", progress_pct: 10, timestamp: "2024-01-01T00:00:01Z" }),
    ]);
    const result = detectNoProgress(file, "POL-TEST");
    expect(result.noProgress).toBe(false);
    expect(result.stagnationStreak).toBe(0);
    expect(result.totalHeartbeats).toBe(1);
  });

  it("returns noProgress=false when step_cursor changes every heartbeat", () => {
    const file = makeTelemetry([
      heartbeat({ step_cursor: "init", timestamp: "2024-01-01T00:00:01Z" }),
      heartbeat({ step_cursor: "implement", timestamp: "2024-01-01T00:00:02Z" }),
      heartbeat({ step_cursor: "validate", timestamp: "2024-01-01T00:00:03Z" }),
      heartbeat({ step_cursor: "finalize", timestamp: "2024-01-01T00:00:04Z" }),
    ]);
    const result = detectNoProgress(file, "POL-TEST");
    expect(result.noProgress).toBe(false);
    expect(result.stagnationStreak).toBe(0);
  });

  it("returns noProgress=true after 3 consecutive identical step_cursor heartbeats", () => {
    const file = makeTelemetry([
      heartbeat({ step_cursor: "implement", timestamp: "2024-01-01T00:00:01Z" }),
      heartbeat({ step_cursor: "implement", timestamp: "2024-01-01T00:00:02Z" }),
      heartbeat({ step_cursor: "implement", timestamp: "2024-01-01T00:00:03Z" }),
      heartbeat({ step_cursor: "implement", timestamp: "2024-01-01T00:00:04Z" }),
    ]);
    const result = detectNoProgress(file, "POL-TEST");
    expect(result.noProgress).toBe(true);
    expect(result.stagnationStreak).toBe(3);
    expect(result.stagnantStepCursor).toBe("implement");
  });

  it("does NOT flag no-progress with only 2 identical heartbeats (default threshold=3)", () => {
    const file = makeTelemetry([
      heartbeat({ step_cursor: "implement", timestamp: "2024-01-01T00:00:01Z" }),
      heartbeat({ step_cursor: "implement", timestamp: "2024-01-01T00:00:02Z" }),
      heartbeat({ step_cursor: "implement", timestamp: "2024-01-01T00:00:03Z" }),
    ]);
    const result = detectNoProgress(file, "POL-TEST");
    expect(result.noProgress).toBe(false);
    expect(result.stagnationStreak).toBe(2);
  });
});

// ── detectNoProgress — reset on progress ─────────────────────────────────────

describe("detectNoProgress — reset on progress", () => {
  it("resets streak when step_cursor changes after stagnation", () => {
    const file = makeTelemetry([
      heartbeat({ step_cursor: "implement", timestamp: "2024-01-01T00:00:01Z" }),
      heartbeat({ step_cursor: "implement", timestamp: "2024-01-01T00:00:02Z" }),
      heartbeat({ step_cursor: "implement", timestamp: "2024-01-01T00:00:03Z" }),
      // Streak of 3 — would be no-progress, but then:
      heartbeat({ step_cursor: "implement", timestamp: "2024-01-01T00:00:04Z" }),
      heartbeat({ step_cursor: "validate", timestamp: "2024-01-01T00:00:05Z" }), // changed!
      heartbeat({ step_cursor: "validate", timestamp: "2024-01-01T00:00:06Z" }),
    ]);
    const result = detectNoProgress(file, "POL-TEST");
    expect(result.noProgress).toBe(true);
    expect(result.stagnationStreak).toBe(3);
  });

  it("resets streak when progress_pct advances even with same step_cursor", () => {
    const file = makeTelemetry([
      heartbeat({ step_cursor: "implement", progress_pct: 10, timestamp: "2024-01-01T00:00:01Z" }),
      heartbeat({ step_cursor: "implement", progress_pct: 10, timestamp: "2024-01-01T00:00:02Z" }),
      heartbeat({ step_cursor: "implement", progress_pct: 20, timestamp: "2024-01-01T00:00:03Z" }), // progress!
      heartbeat({ step_cursor: "implement", progress_pct: 20, timestamp: "2024-01-01T00:00:04Z" }),
    ]);
    const result = detectNoProgress(file, "POL-TEST");
    expect(result.noProgress).toBe(false);
    expect(result.stagnationStreak).toBe(1);
  });
});

// ── detectNoProgress — configurable threshold ────────────────────────────────

describe("detectNoProgress — configurable threshold", () => {
  it("flags no-progress with custom threshold=2", () => {
    const file = makeTelemetry([
      heartbeat({ step_cursor: "implement", timestamp: "2024-01-01T00:00:01Z" }),
      heartbeat({ step_cursor: "implement", timestamp: "2024-01-01T00:00:02Z" }),
      heartbeat({ step_cursor: "implement", timestamp: "2024-01-01T00:00:03Z" }),
    ]);
    const result = detectNoProgress(file, "POL-TEST", { stagnationThreshold: 2 });
    expect(result.noProgress).toBe(true);
    expect(result.stagnationStreak).toBe(2);
  });

  it("does NOT flag no-progress with threshold=5 and only 4 identical heartbeats", () => {
    const file = makeTelemetry([
      heartbeat({ step_cursor: "implement", timestamp: "2024-01-01T00:00:01Z" }),
      heartbeat({ step_cursor: "implement", timestamp: "2024-01-01T00:00:02Z" }),
      heartbeat({ step_cursor: "implement", timestamp: "2024-01-01T00:00:03Z" }),
      heartbeat({ step_cursor: "implement", timestamp: "2024-01-01T00:00:04Z" }),
    ]);
    const result = detectNoProgress(file, "POL-TEST", { stagnationThreshold: 5 });
    expect(result.noProgress).toBe(false);
    expect(result.stagnationStreak).toBe(3);
  });
});

// ── isStagnant ──────────────────────────────────────────────────────────────

describe("isStagnant", () => {
  it("returns true when stagnation is detected", () => {
    const file = makeTelemetry([
      heartbeat({ step_cursor: "implement", timestamp: "2024-01-01T00:00:01Z" }),
      heartbeat({ step_cursor: "implement", timestamp: "2024-01-01T00:00:02Z" }),
      heartbeat({ step_cursor: "implement", timestamp: "2024-01-01T00:00:03Z" }),
      heartbeat({ step_cursor: "implement", timestamp: "2024-01-01T00:00:04Z" }),
    ]);
    expect(isStagnant(file, "POL-TEST")).toBe(true);
  });

  it("returns false when no stagnation", () => {
    const file = makeTelemetry([
      heartbeat({ step_cursor: "init", timestamp: "2024-01-01T00:00:01Z" }),
      heartbeat({ step_cursor: "implement", timestamp: "2024-01-01T00:00:02Z" }),
    ]);
    expect(isStagnant(file, "POL-TEST")).toBe(false);
  });
});
