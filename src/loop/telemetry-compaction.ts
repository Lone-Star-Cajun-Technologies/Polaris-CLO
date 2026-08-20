/**
 * Telemetry compaction at the telemetry writer.
 *
 * Deterministic compaction of telemetry JSONL entries. When the estimated token
 * count exceeds the threshold, older entries are summarized into a synthetic
 * compactionSummary entry and the most recent entries are kept verbatim.
 *
 * Reference: recursive-execution-skill/src/compaction.mjs
 *   (Compaction-aware context management; summarize older trace entries once
 *    token estimate crosses threshold; keep recent entries verbatim).
 *
 * Token estimate uses chars/4 heuristic (no tokenizer dependency). Zero new model calls.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

// ── Types ────────────────────────────────────────────────────────────────────

/**
 * A single telemetry JSONL entry.
 */
export interface TelemetryEntry {
  event: string;
  [key: string]: unknown;
}

/**
 * Result of compaction.
 */
export interface CompactionResult {
  /** Whether compaction was performed. */
  compacted: boolean;
  /** Estimated token count of the telemetry. */
  totalTokens: number;
  /** Number of entries after compaction (or original count if not compacted). */
  entryCount: number;
  /** Number of entries replaced by a summary. */
  replacedEntryCount: number;
}

/**
 * Configuration for telemetry compaction.
 */
export interface CompactionConfig {
  /**
   * Token threshold above which compaction triggers. Default: 10000.
   */
  thresholdTokens: number;
  /**
   * Estimated tokens to keep verbatim (most recent entries). Default: 4000.
   */
  keepRecentTokens: number;
  /**
   * Optional custom summarizer function for older entries.
   */
  summarize?: (entries: TelemetryEntry[]) => string;
}

export const DEFAULT_COMPACTION_CONFIG: CompactionConfig = {
  thresholdTokens: 10000,
  keepRecentTokens: 4000,
};

// ── Token estimation ─────────────────────────────────────────────────────────

/**
 * Rough, dependency-free token estimate (chars / 4).
 * Good enough for a budget gate. Same heuristic as Prime reference.
 */
export function estimateTokens(text: string): number {
  return Math.ceil((text?.length ?? 0) / 4);
}

/**
 * Estimate tokens for a telemetry entry.
 */
function entryTokens(entry: TelemetryEntry): number {
  return estimateTokens(JSON.stringify(entry));
}

// ── Compaction logic ──────────────────────────────────────────────────────────

/**
 * Compacts telemetry entries if the estimated token count exceeds threshold.
 *
 * Algorithm:
 *   1. Calculate total token estimate for all entries.
 *   2. If total <= threshold, return unchanged.
 *   3. Otherwise, walk backwards from the end, keeping whole entries until
 *      keepRecentTokens is reached.
 *   4. Summarize older entries into a synthetic compactionSummary entry.
 *   5. Return [summaryEntry, ...keptEntries].
 *
 * @param entries Append-only array of telemetry entries.
 * @param config Compaction configuration.
 * @returns Compacted entries and metadata.
 */
export function compactIfNeeded(
  entries: TelemetryEntry[],
  config: Partial<CompactionConfig> = {},
): { entries: TelemetryEntry[]; result: CompactionResult } {
  const cfg: CompactionConfig = { ...DEFAULT_COMPACTION_CONFIG, ...config };
  const totalTokens = entries.reduce((sum, e) => sum + entryTokens(e), 0);

  if (totalTokens <= cfg.thresholdTokens) {
    return {
      entries,
      result: {
        compacted: false,
        totalTokens,
        entryCount: entries.length,
        replacedEntryCount: 0,
      },
    };
  }

  // Walk backwards from the end, keeping whole entries until keepRecentTokens
  // is reached — this is the "kept boundary" (firstKeptEntryId) concept.
  const kept: TelemetryEntry[] = [];
  let keptTokens = 0;
  let splitIndex = entries.length;

  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const t = entryTokens(entries[i]);
    if (keptTokens + t > cfg.keepRecentTokens && kept.length > 0) {
      splitIndex = i + 1;
      break;
    }
    kept.unshift(entries[i]);
    keptTokens += t;
    splitIndex = i;
  }

  const older = entries.slice(0, splitIndex);
  if (older.length === 0) {
    return {
      entries,
      result: {
        compacted: false,
        totalTokens,
        entryCount: entries.length,
        replacedEntryCount: 0,
      },
    };
  }

  const summaryText = cfg.summarize
    ? cfg.summarize(older)
    : `Compacted ${older.length} earlier telemetry entries (${older.reduce(
        (s, e) => s + entryTokens(e),
        0,
      )} tokens).`;

  const summaryEntry: TelemetryEntry = {
    event: "compaction-summary",
    compacted_at: new Date().toISOString(),
    replaced_entry_count: older.length,
    summary: summaryText,
  };

  const compacted = [summaryEntry, ...kept];
  return {
    entries: compacted,
    result: {
      compacted: true,
      totalTokens,
      entryCount: compacted.length,
      replacedEntryCount: older.length,
    },
  };
}

/**
 * Read, compact, and rewrite a telemetry JSONL file in place.
 *
 * Reads the file, parses entries, compacts if needed, and writes back.
 * Creates parent directories if needed. No-ops when file does not exist.
 *
 * @param telemetryFile Path to the telemetry JSONL file.
 * @param config Compaction configuration.
 * @returns CompactionResult, or null when file does not exist.
 */
export function compactTelemetryFile(
  telemetryFile: string,
  config?: Partial<CompactionConfig>,
): CompactionResult | null {
  if (!existsSync(telemetryFile)) return null;

  let content: string;
  try {
    content = readFileSync(telemetryFile, "utf-8");
  } catch {
    return null;
  }

  const lines = content.trim().split("\n").filter(Boolean);
  const entries: TelemetryEntry[] = [];
  for (const line of lines) {
    try {
      entries.push(JSON.parse(line) as TelemetryEntry);
    } catch {
      // Preserve malformed lines as-is in the kept portion.
      entries.push({ event: "malformed", raw: line });
    }
  }

  const { entries: compacted, result } = compactIfNeeded(entries, config);
  if (!result.compacted) {
    return result;
  }

  // Ensure parent directory exists.
  try {
    const dir = dirname(telemetryFile);
    mkdirSync(dir, { recursive: true });
  } catch {
    // ignore
  }

  const output = compacted.map((e) => JSON.stringify(e)).join("\n") + "\n";
  writeFileSync(telemetryFile, output, "utf-8");
  return result;
}
