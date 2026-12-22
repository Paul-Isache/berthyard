// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Paul Isache

import { spawn } from "node:child_process";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  cwd?: string | undefined;
  /** Connect the child to this terminal instead of capturing its output. */
  inherit?: boolean | undefined;
  input?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  /** Called with each chunk of captured output, for progress. */
  onOutput?: ((chunk: string) => void) | undefined;
}

/** Runs a program without a shell. Never throws for a non-zero exit: check `code`. */
export function exec(
  cmd: string,
  args: readonly string[],
  opts: ExecOptions = {},
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: opts.inherit ? "inherit" : ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8").on("data", (d: string) => {
      stdout += d;
      opts.onOutput?.(d);
    });
    child.stderr?.setEncoding("utf8").on("data", (d: string) => {
      stderr += d;
      opts.onOutput?.(d);
    });
    child.on("error", (e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") resolve({ code: 127, stdout, stderr: `${cmd}: command not found` });
      else reject(e);
    });
    child.on("close", (code, signal) =>
      resolve({ code: code ?? (signal ? 128 : 1), stdout, stderr }),
    );
    if (child.stdin) {
      if (opts.input !== undefined) child.stdin.end(opts.input);
      else child.stdin.end();
    }
  });
}

/** Like exec, but throws with the command's stderr when it fails. Returns trimmed stdout. */
export async function execOk(
  cmd: string,
  args: readonly string[],
  opts: ExecOptions = {},
): Promise<string> {
  const r = await exec(cmd, args, opts);
  if (r.code !== 0) {
    const detail = (r.stderr || r.stdout).trim().split("\n").slice(-5).join("\n");
    throw new CommandFailed(`${cmd} ${args.join(" ")}`, r.code, detail);
  }
  return r.stdout.trim();
}

export class CommandFailed extends Error {
  constructor(
    readonly command: string,
    readonly code: number,
    readonly detail: string,
  ) {
    super(`${command} failed (exit ${code})${detail ? `:\n${detail}` : ""}`);
    this.name = "CommandFailed";
  }
}
