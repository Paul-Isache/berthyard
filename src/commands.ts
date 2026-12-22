// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Paul Isache

/** Roadmap phase in which a command is planned to ship. See docs/plan.md. */
export type Phase = 1 | 2 | 3;

export interface CommandSpec {
  /** Name typed after `berth`. */
  readonly name: string;
  /** Arguments and flags, shown in usage lines. */
  readonly args: string;
  /** One line describing what the command does. */
  readonly summary: string;
  /** Roadmap phase that ships it. */
  readonly phase: Phase;
}

/** Every command in the plan, in the order `berth --help` lists them. */
export const COMMANDS: readonly CommandSpec[] = [
  {
    name: "init",
    args: "",
    summary: "Scan the repo, write berth.yaml, generate artifacts, run verification",
    phase: 1,
  },
  {
    name: "doctor",
    args: "",
    summary: "Check Docker, free RAM, manifest health, unresolved fields, stale image",
    phase: 2,
  },
  {
    name: "up",
    args: '<branch> [--agent <name>] [-p "task"]',
    summary: "Create the branch, start the environment, launch the agent",
    phase: 1,
  },
  {
    name: "ls",
    args: "",
    summary: "List tasks with status, branch, ports, RAM and last activity",
    phase: 1,
  },
  { name: "attach", args: "<branch>", summary: "Open the agent's terminal session", phase: 1 },
  { name: "logs", args: "<branch>", summary: "Show agent and service logs", phase: 2 },
  { name: "open", args: "<branch>", summary: "Open that branch's preview URL", phase: 2 },
  { name: "diff", args: "<branch>", summary: "Show the diff against the base branch", phase: 1 },
  {
    name: "review",
    args: "<branch>",
    summary: "Diff, test result, agent summary and preview in one view",
    phase: 3,
  },
  {
    name: "merge",
    args: "<branch>",
    summary: "Fetch commits, then merge locally or push and open a PR",
    phase: 3,
  },
  {
    name: "down",
    args: "<branch>",
    summary: "Remove the container, services and volumes",
    phase: 1,
  },
  {
    name: "gc",
    args: "",
    summary: "Remove orphaned containers, old images and dead volumes",
    phase: 2,
  },
];

export function findCommand(name: string): CommandSpec | undefined {
  return COMMANDS.find((c) => c.name === name);
}

/** Levenshtein distance, used to suggest a command after a typo. */
export function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0] ?? 0;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j] ?? 0;
      const left = prev[j - 1] ?? 0;
      prev[j] = Math.min(up + 1, left + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length] ?? 0;
}

/** The closest command name, or undefined when nothing is close enough. */
export function suggestCommand(input: string): string | undefined {
  let best: { name: string; distance: number } | undefined;
  for (const { name } of COMMANDS) {
    const distance = editDistance(input.toLowerCase(), name);
    if (!best || distance < best.distance) best = { name, distance };
  }
  if (!best) return undefined;
  const limit = Math.max(1, Math.floor(best.name.length / 2));
  return best.distance <= limit ? best.name : undefined;
}
