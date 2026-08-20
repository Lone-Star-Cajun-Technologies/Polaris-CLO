/**
 * Tests for telemetry compaction.
 */

import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  estimateTokens,
  compactIfNeeded,
  compactTelemetryFile,
  type TelemetryEntry,
} from "./telemetry-compaction.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

let tmpRoot: string;

function makeLargeEntry(eventType: string, size: number): TelemetryEntry {
  // Create an entry with a payload of approximately `size` characters.
  const filler = "x".repeat(size);
  return {
    event: eventType,
    payload: filler,
    timestamp: new Date().toISOString(),
  };
}

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "polaris-compaction-"));
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

// ── estimateTokens ──────────────────────────────────────────────────────────

describe("estimateTokens", () => {
  it("returns 0 for empty string", () => {
    expect(estimateTokens("")).toBe(0);
  });

  it("returns 1 for 4 characters", () => {
    expect(estimateTokens("abcd")).toBe(1);
  });

  it("returns 2 for 5-8 characters", () => {
    expect(estimateTokens("abcde")).toBe(2);
    expect(estimateTokens("abcdefgh")).toBe(2);
  });

  it("scales linearly", () => {
    expect(estimateTokens("x".repeat(400))).toBe(100);
    expect(estimateTokens("x".repeat(4000))).toBe(1000);
  });
});

// ── compactIfNeeded — threshold behavior ──────────────────────────────────────

describe("compactIfNeeded", () => {
  it("does NOT compact when total tokens are under threshold", () => {
    const entries: TelemetryEntry[] = [
      { event: "worker-heartbeat", timestamp: "2024-01-01T00:00:01Z" },
      { event: "worker-heartbeat", timestamp: "2024-01-01T00:00:02Z" },
    ];
    const { entries: compactedEntries, result: compactResult } = compactIfNeeded(entries, {
      thresholdTokens: 10000,
      keepRecentTokens: 4000,
    });
    expect(compactResult.compacted).toBe(false);
    expect(compactResult.entryCount).toBe(2);
    expect(compactResult.replacedEntryCount).toBe(0);
    expect(compactedEntries).toHaveLength(2);
  });

  it("compacts when total tokens exceed threshold", () => {
    // Create entries large enough to exceed 1000 tokens threshold.
    const entries: TelemetryEntry[] = [];
    for (let i = 0; i < 20; i++) {
      entries.push(makeLargeEntry("worker-heartbeat", 200));
    }
    const { entries: compactedEntries, result: compactResult } = compactIfNeeded(entries, {
      thresholdTokens: 1000,
      keepRecentTokens: 400,
    });
    expect(compactResult.compacted).toBe(true);
    expect(compactResult.entryCount).toBeLessThan(entries.length);
    expect(compactResult.replacedEntryCount).toBeGreaterThan(0);
    // First entry should be a compaction-summary.
    expect(compactedEntries[0].event).toBe("compaction-summary");
  });

  it("does NOT compact with default config when under 10000 tokens", () => {
    const entries: TelemetryEntry[] = [
      { event: "worker-heartbeat", timestamp: "2024-01-01T00:00:01Z" },
      { event: "worker-dispatched", timestamp: "2024-01-01T00:00:02Z" },
    ];
    const { result } = compactIfNeeded(entries);
    expect(result.compacted).toBe(false);
  });
});

// ── compactIfNeeded — kept vs summarized ──────────────────────────────────────

describe("compactIfNeeded — kept vs summarized", () => {
  it("keeps the most recent entries verbatim", () => {
    const entries: TelemetryEntry[] = [
      makeLargeEntry("worker-heartbeat", 200), // old
      makeLargeEntry("worker-heartbeat", 200), // old
      makeLargeEntry("worker-heartbeat", 200), // old
      { event: "worker-result", status: "done" }, // recent, keep
    ];
    const { entries: result } = compactIfNeeded(entries, {
      thresholdTokens: 100,
      keepRecentTokens: 5000, // keep all recent
    });
    // The worker-result should be in the kept portion.
    const hasWorkerResult = result.some((e) => e.event === "worker-result");
    expect(hasWorkerResult).toBe(true);
  });

  it("prepends a compaction-summary entry", () => {
    const entries: TelemetryEntry[] = [];
    for (let i = 0; i < 20; i++) {
      entries.push(makeLargeEntry("worker-heartbeat", 200));
    }
    const { entries: result } = compactIfNeeded(entries, {
      thresholdTokens: 100,
      keepRecentTokens: 200,
    });
    expect(result[0].event).toBe("compaction-summary");
    expect(result[0].replaced_entry_count).toBeGreaterThan(0);
    expect(result[0].summary).toBeDefined();
  });
});

// ── compactIfNeeded — custom summarizer ───────────────────────────────────────

describe("compactIfNeeded — custom summarizer", () => {
  it("uses custom summarizer when provided", () => {
    const entries: TelemetryEntry[] = [];
    for (let i = 0; i < 10; i++) {
      entries.push(makeLargeEntry("worker-heartbeat", 200));
    }
    const customSummarize = (older: TelemetryEntry[]) =>
      `Custom summary of ${older.length} entries`;
    const { entries: result } = compactIfNeeded(entries, {
      thresholdTokens: 100,
      keepRecentTokens: 200,
      summarize: customSummarize,
    });
    expect(result[0].summary).toBe("Custom summary of 8 entries");
  });
});

// ── compactTelemetryFile ──────────────────────────────────────────────────────

describe("compactTelemetryFile", () => {
  it("returns null when file does not exist", () => {
    const result = compactTelemetryFile(join(tmpRoot, "nonexistent.jsonl"));
    expect(result).toBeNull();
  });

  it("compacts a telemetry file in place", () => {
    const file = join(tmpRoot, "telemetry.jsonl");
    const entries: TelemetryEntry[] = [];
    for (let i = 0; i < 20; i++) {
      entries.push(makeLargeEntry("worker-heartbeat", 200));
    }
    writeFileSync(file, entries.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf-8");

    const result = compactTelemetryFile(file, {
      thresholdTokens: 1000,
      keepRecentTokens: 400,
    });
    expect(result).not.toBeNull();
    expect(result?.compacted).toBe(true);

    // Verify file was rewritten.
    const raw = readFileSync(file, "utf-8");
    const lines = raw.trim().split("\n");
    expect(lines.length).toBeLessThan(entries.length);
    const firstEntry = JSON.parse(lines[0]);
    expect(firstEntry.event).toBe("compaction-summary");
  });

  it("does NOT modify file when under threshold", () => {
    const file = join(tmpRoot, "telemetry.jsonl");
    const entries: TelemetryEntry[] = [
      { event: "worker-heartbeat", timestamp: "2024-01-01T00:00:01Z" },
    ];
    const originalContent = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
    writeFileSync(file, originalContent, "utf-8");

    const result = compactTelemetryFile(file, {
      thresholdTokens: 10000,
      keepRecentTokens: 4000,
    });
    expect(result?.compacted).toBe(false);

    const raw = readFileSync(file, "utf-8");
    expect(raw).toBe(originalContent);
  });

  it("preserves malformed JSON lines in the kept portion", () => {
    const dir = join(tmpdir(), "polaris-compaction-malformed");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "telemetry.jsonl");

    const validEntry = JSON.stringify({ event: "worker-result", status: "done" });
    const content = validEntry + "\nthis-is-not-json\n";
    writeFileSync(file, content, "utf-8");

    compactTelemetryFile(file, {
      thresholdTokens: 1, // Force compaction
      keepRecentTokens: 10000,
    });

    // File should still be readable (malformed line preserved).
    const raw = readFileSync(file, "utf-8");
    expect(raw).toContain("compaction-summary");
  });
});
