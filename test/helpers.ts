// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Paul Isache

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type Io, run } from "../src/cli.js";

/** Repository root. Tests run from dist/test, two levels below it. */
export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs the CLI in-process and captures what it prints. */
export async function runCli(...argv: string[]): Promise<RunResult> {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { out: (l) => out.push(l), err: (l) => err.push(l) };
  const code = await run(argv, io);
  return { code, stdout: out.join("\n"), stderr: err.join("\n") };
}
