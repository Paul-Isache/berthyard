// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Paul Isache

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { COMMANDS, type CommandSpec, findCommand, suggestCommand } from "./commands.js";

export const EXIT_OK = 0;
export const EXIT_USAGE = 1;
/** A planned command that has not been built yet. */
export const EXIT_NOT_IMPLEMENTED = 3;

export const PLAN_URL = "https://github.com/Paul-Isache/berthyard/blob/main/docs/plan.md";

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}

const defaultIo: Io = {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
};

/** Reads the version from the nearest package.json above this file. */
export function packageVersion(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const candidate = join(dir, "package.json");
    if (existsSync(candidate)) {
      const pkg = JSON.parse(readFileSync(candidate, "utf8")) as {
        name?: string;
        version?: string;
      };
      if (pkg.name === "berthyard" && pkg.version) return pkg.version;
    }
    const parent = dirname(dir);
    if (parent === dir) return "0.0.0-unknown";
    dir = parent;
  }
}

export function usageLine(cmd: CommandSpec): string {
  return `berth ${cmd.name}${cmd.args ? ` ${cmd.args}` : ""}`;
}

export function helpText(): string {
  const width = Math.max(...COMMANDS.map((c) => c.name.length));
  const rows = COMMANDS.map((c) => `  ${c.name.padEnd(width)}  ${c.summary}`);
  return [
    "berth: run AI coding agents in parallel, one branch and one environment each.",
    "",
    "Usage: berth <command> [options]",
    "",
    "Commands:",
    ...rows,
    "",
    "Options:",
    "  -h, --help     Show help, or help for one command: berth <command> --help",
    "  -v, --version  Show the version",
    "",
    `Status: early scaffold. Commands are planned, not built yet. Roadmap: ${PLAN_URL}`,
  ].join("\n");
}

export function commandHelp(cmd: CommandSpec): string {
  return [`Usage: ${usageLine(cmd)}`, "", cmd.summary, "", `Planned for phase ${cmd.phase}.`].join(
    "\n",
  );
}

/** Runs the CLI and returns the process exit code. Never calls process.exit. */
export function run(argv: readonly string[], io: Io = defaultIo): number {
  const [first, ...rest] = argv;

  if (first === undefined || first === "-h" || first === "--help" || first === "help") {
    const topic = first === "help" ? rest[0] : undefined;
    if (topic === undefined) {
      io.out(helpText());
      return EXIT_OK;
    }
    const cmd = findCommand(topic);
    if (!cmd) return unknownCommand(topic, io);
    io.out(commandHelp(cmd));
    return EXIT_OK;
  }

  if (first === "-v" || first === "--version") {
    io.out(packageVersion());
    return EXIT_OK;
  }

  if (first.startsWith("-")) {
    io.err(`berth: unknown option '${first}'. Run 'berth --help' for usage.`);
    return EXIT_USAGE;
  }

  const cmd = findCommand(first);
  if (!cmd) return unknownCommand(first, io);

  if (rest.includes("-h") || rest.includes("--help")) {
    io.out(commandHelp(cmd));
    return EXIT_OK;
  }

  io.err(
    `berth ${cmd.name}: not implemented yet (planned for phase ${cmd.phase}). See ${PLAN_URL}`,
  );
  return EXIT_NOT_IMPLEMENTED;
}

function unknownCommand(name: string, io: Io): number {
  const suggestion = suggestCommand(name);
  const hint = suggestion ? ` Did you mean '${suggestion}'?` : "";
  io.err(`berth: unknown command '${name}'.${hint} Run 'berth --help' for the list.`);
  return EXIT_USAGE;
}
