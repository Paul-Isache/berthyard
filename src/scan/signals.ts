// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Paul Isache

import type { Confidence } from "../manifest.js";

/** One piece of evidence for a value, and where it was found. */
export interface Signal {
  value: string;
  source: string;
}

export interface Decided {
  value: string;
  source: string;
  confidence: Confidence;
  /** Set when signals disagreed. */
  conflict?: string;
}

/**
 * Picks a value from signals given in priority order. Two or more sources that agree (by `key`)
 * give high confidence, one gives medium. Disagreement adds a conflict note, and gives low
 * confidence when the dissenting signals are at least as many as the agreeing sources.
 */
export function decide(
  signals: Signal[],
  key: (v: string) => string = (v) => v,
): Decided | undefined {
  const [first] = signals;
  if (!first) return undefined;
  const agreeing = signals.filter((s) => key(s.value) === key(first.value));
  const disagreeing = signals.filter((s) => key(s.value) !== key(first.value));
  const sources = [...new Set(agreeing.map((s) => s.source))];
  const decided: Decided = {
    value: first.value,
    source: sources.join(", "),
    confidence:
      disagreeing.length >= sources.length ? "low" : sources.length >= 2 ? "high" : "medium",
  };
  if (disagreeing.length > 0) {
    decided.conflict = `${first.source} says ${first.value}, but ${disagreeing
      .map((s) => `${s.source} says ${s.value}`)
      .join(", ")}`;
  }
  return decided;
}

/** The major version of something like "22", "v22.11.0", ">=22.12" or "^20 || ^22" (highest allowed wins). */
export function majorOf(v: string): string | undefined {
  // An upper bound such as "<21" excludes its own major: ">=18 <21" must not give 21.
  const majors = [...v.matchAll(/(<(?!=)\s*)?v?(\d+)((?:\.[\dx*]+)*)/g)].map((m) => {
    const major = Number.parseInt(m[2] ?? "", 10);
    const excluded = m[1] !== undefined && /^(\.[0x*]+)*$/.test(m[3] ?? "");
    return excluded ? major - 1 : major;
  });
  if (majors.length === 0) return undefined;
  return String(Math.max(...majors));
}

/** "3.12", ">=3.11", "^3.10", "3.12.4" → "3.12"-style major.minor (lowest bound for ranges). */
export function pythonMinorOf(v: string): string | undefined {
  const m = v.match(/(\d+)\.(\d+)/);
  return m ? `${m[1]}.${m[2]}` : undefined;
}
