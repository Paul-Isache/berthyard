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
  /** Built and working, rather than a planned stub. */
  readonly ready: boolean;
}

/** Every command in the plan, in the order `berth --help` lists them. */
export const COMMANDS: readonly CommandSpec[] = [
  {
    name: "init",
    args: "[--force] [--no-verify] [--agent <name>] [--workdir <dir>] [--test-timeout <s>]",
    summary: "Scan the repo, write berth.yaml, generate artifacts, run verification",
    phase: 1,
    ready: true,
  },
  {
    name: "doctor",
    args: "",
    summary: "Check Docker, free RAM, manifest health, unresolved fields, stale image",
    phase: 2,
    ready: false,
  },
  {
    name: "up",
    args: '<task> [--agent <name>] [-p "prompt"] [--base <ref>] [--detach]',
    summary: "Create the branch, start the environment, launch the agent",
    phase: 1,
    ready: true,
  },
  {
    name: "ls",
    args: "[--json]",
    summary: "List tasks with their state, branch, commits and ports",
    phase: 1,
    ready: true,
  },
  {
    name: "attach",
    args: "<task>",
    summary: "Open the agent's terminal session",
    phase: 1,
    ready: true,
  },
  {
    name: "logs",
    args: "<task> [--install] [--follow]",
    summary: "Show the task's setup and install logs",
    phase: 1,
    ready: true,
  },
  {
    name: "open",
    args: "<task>",
    summary: "Open that branch's preview URL",
    phase: 2,
    ready: false,
  },
  {
    name: "diff",
    args: "<task> [--stat]",
    summary: "Copy the task's commits to its branch and show the diff against its base",
    phase: 1,
    ready: true,
  },
  {
    name: "review",
    args: "<task>",
    summary: "Diff, test result, agent summary and preview in one view",
    phase: 3,
    ready: false,
  },
  {
    name: "merge",
    args: "<task>",
    summary: "Fetch commits, then merge locally or push and open a PR",
    phase: 3,
    ready: false,
  },
  {
    name: "down",
    args: "<task> [--discard]",
    summary: "Copy the task's commits to its branch, then remove its container",
    phase: 1,
    ready: true,
  },
  {
    name: "gc",
    args: "",
    summary: "Remove orphaned containers, old images and dead volumes",
    phase: 2,
    ready: false,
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
