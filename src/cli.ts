// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Paul Isache

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type ParseArgsConfig, parseArgs } from "node:util";
import { type Backend, DockerBackend, LABEL } from "./backend.js";
import { COMMANDS, type CommandSpec, findCommand, suggestCommand } from "./commands.js";
import { exec } from "./exec.js";
import { init } from "./init.js";
import { AGENT_NAMES, type AgentName, ManifestError } from "./manifest.js";
import { loadProject, UserError } from "./project.js";
import { checkTaskName, findTask, listTasks, readState, remove, sync, up } from "./tasks.js";

export const EXIT_OK = 0;
export const EXIT_USAGE = 1;
/** Something went wrong while running a command. */
export const EXIT_FAILED = 2;
/** A planned command that has not been built yet. */
export const EXIT_NOT_IMPLEMENTED = 3;

export const PLAN_URL = "https://github.com/Paul-Isache/berthyard/blob/main/docs/plan.md";

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}

export interface Deps {
  backend: Backend;
  cwd: string;
  isTTY: boolean;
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
  const rows = COMMANDS.map(
    (c) => `  ${c.name.padEnd(width)}  ${c.summary}${c.ready ? "" : ` (phase ${c.phase})`}`,
  );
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
    "  -C <dir>       Run as if berth was started in <dir>",
    "",
    `Commands marked with a phase are planned, not built yet. Roadmap: ${PLAN_URL}`,
  ].join("\n");
}

export function commandHelp(cmd: CommandSpec): string {
  return [
    `Usage: ${usageLine(cmd)}`,
    "",
    cmd.summary,
    "",
    cmd.ready ? `Shipped in phase ${cmd.phase}.` : `Planned for phase ${cmd.phase}.`,
  ].join("\n");
}

/** Runs the CLI and returns the process exit code. Never calls process.exit. */
export async function run(
  argv: readonly string[],
  io: Io = defaultIo,
  deps?: Partial<Deps>,
): Promise<number> {
  let args = [...argv];
  let cwd = deps?.cwd ?? process.cwd();
  if (args[0] === "-C") {
    if (!args[1]) {
      io.err("berth: -C needs a directory.");
      return EXIT_USAGE;
    }
    cwd = args[1];
    args = args.slice(2);
  }
  const [first, ...rest] = args;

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

  const handler = HANDLERS[cmd.name];
  if (!cmd.ready || !handler) {
    io.err(
      `berth ${cmd.name}: not implemented yet (planned for phase ${cmd.phase}). See ${PLAN_URL}`,
    );
    return EXIT_NOT_IMPLEMENTED;
  }

  const full: Deps = {
    backend: deps?.backend ?? new DockerBackend(),
    cwd,
    isTTY: deps?.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY),
  };
  try {
    return await handler(rest, io, full);
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(`berth ${cmd.name}: ${e.message}\nUsage: ${usageLine(cmd)}`);
      return EXIT_USAGE;
    }
    if (e instanceof UserError || e instanceof ManifestError) {
      io.err(`berth ${cmd.name}: ${e.message}`);
      return EXIT_FAILED;
    }
    io.err(`berth ${cmd.name}: ${(e as Error).message}`);
    return EXIT_FAILED;
  }
}

class UsageError extends Error {}

type Options = NonNullable<ParseArgsConfig["options"]>;

function parse<T extends Options>(args: string[], options: T, positionals = 0) {
  let parsed: ReturnType<
    typeof parseArgs<{ args: string[]; options: T; allowPositionals: true; strict: true }>
  >;
  try {
    parsed = parseArgs({ args, options, allowPositionals: true, strict: true });
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  if (parsed.positionals.length > positionals) {
    throw new UsageError(`unexpected argument '${parsed.positionals[positionals]}'`);
  }
  return parsed;
}

function agentOption(v: string | undefined): AgentName | undefined {
  if (v === undefined) return undefined;
  if (!AGENT_NAMES.includes(v as AgentName)) {
    throw new UsageError(`unknown agent '${v}'; use ${AGENT_NAMES.join(", ")}`);
  }
  return v as AgentName;
}

type Handler = (args: string[], io: Io, deps: Deps) => Promise<number>;

const HANDLERS: Record<string, Handler> = {
  async init(args, io, deps) {
    const { values } = parse(args, {
      force: { type: "boolean" },
      "no-verify": { type: "boolean" },
      agent: { type: "string" },
      workdir: { type: "string" },
      "test-timeout": { type: "string" },
    });
    const opts: Parameters<typeof init>[0] = {
      cwd: deps.cwd,
      force: values.force ?? false,
      verify: !values["no-verify"],
    };
    const agent = agentOption(values.agent);
    if (agent) opts.agent = agent;
    if (values.workdir) opts.workdir = values.workdir;
    if (values["test-timeout"]) {
      const t = Number.parseInt(values["test-timeout"], 10);
      if (!(t > 0)) throw new UsageError("--test-timeout must be a number of seconds");
      opts.testTimeout = t;
    }
    return init(opts, deps.backend, io);
  },

  async up(args, io, deps) {
    const { values, positionals } = parse(
      args,
      {
        agent: { type: "string" },
        prompt: { type: "string", short: "p" },
        base: { type: "string" },
        detach: { type: "boolean", short: "d" },
        timeout: { type: "string" },
      },
      1,
    );
    const task = checkTaskName(positionals[0]);
    const opts: Parameters<typeof up>[3] = { detach: values.detach ?? false };
    const agent = agentOption(values.agent);
    if (agent) opts.agent = agent;
    if (values.prompt) opts.prompt = values.prompt;
    if (values.base) opts.base = values.base;
    if (values.timeout) {
      const t = Number.parseInt(values.timeout, 10);
      if (!(t > 0)) throw new UsageError("--timeout must be a number of seconds");
      opts.timeout = t;
    }
    const p = await loadProject(deps.cwd);
    await requireDocker(deps.backend);
    return up(p, deps.backend, task, opts, io);
  },

  async ls(args, io, deps) {
    const { values } = parse(args, { json: { type: "boolean" } });
    const p = await loadProject(deps.cwd);
    await requireDocker(deps.backend);
    const rows = await listTasks(p, deps.backend);
    if (values.json) {
      io.out(JSON.stringify(rows, null, 2));
      return EXIT_OK;
    }
    if (rows.length === 0) {
      io.out("No tasks. Start one with `berth up <task>`.");
      return EXIT_OK;
    }
    const table = [
      ["TASK", "AGENT", "STATE", "BRANCH", "COMMITS", "PORTS", "CREATED"],
      ...rows.map((r) => [
        r.task,
        r.agent,
        r.state,
        r.branch,
        `${r.ahead}${r.uncommitted > 0 ? ` +${r.uncommitted} uncommitted` : ""}`,
        r.ports || "-",
        r.created,
      ]),
    ];
    const widths = (table[0] ?? []).map((_, i) =>
      Math.max(...table.map((row) => (row[i] ?? "").length)),
    );
    for (const row of table) {
      io.out(
        row
          .map((c, i) => c.padEnd(widths[i] ?? 0))
          .join("  ")
          .trimEnd(),
      );
    }
    return EXIT_OK;
  },

  async attach(args, io, deps) {
    const { positionals } = parse(args, {}, 1);
    const task = checkTaskName(positionals[0]);
    const p = await loadProject(deps.cwd);
    await requireDocker(deps.backend);
    const info = await findTask(p, deps.backend, task);
    if (!deps.isTTY) throw new UserError("attach needs an interactive terminal.");
    const state = await readState(deps.backend, info.name);
    if (state.status !== "ready") {
      throw new UserError(
        `the task is not ready yet (${state.status || info.state}). \`berth logs ${info.labels[LABEL.task]}\` shows progress.`,
      );
    }
    io.out("berth: attaching. Detach with Ctrl-b then d; the agent keeps running.");
    const r = await deps.backend.exec(info.name, ["tmux", "attach-session", "-t", "agent"], {
      interactive: true,
    });
    return r.code === 0 ? EXIT_OK : EXIT_FAILED;
  },

  async logs(args, io, deps) {
    const { values, positionals } = parse(
      args,
      { install: { type: "boolean" }, follow: { type: "boolean", short: "f" } },
      1,
    );
    const task = checkTaskName(positionals[0]);
    const p = await loadProject(deps.cwd);
    await requireDocker(deps.backend);
    const info = await findTask(p, deps.backend, task);
    if (values.install) {
      const r = await deps.backend.exec(info.name, ["cat", "/home/agent/.berth/install.log"]);
      if (r.code !== 0) throw new UserError("no install log yet.");
      io.out(r.stdout.trimEnd());
      return EXIT_OK;
    }
    const r = await deps.backend.logs(info.name, values.follow ?? false);
    return r.code === 0 ? EXIT_OK : EXIT_FAILED;
  },

  async diff(args, io, deps) {
    const { values, positionals } = parse(args, { stat: { type: "boolean" } }, 1);
    const task = checkTaskName(positionals[0]);
    const p = await loadProject(deps.cwd);
    await requireDocker(deps.backend);
    const info = await findTask(p, deps.backend, task);
    const s = await sync(p, deps.backend, info);
    if (s.uncommitted > 0) {
      io.err(
        `berth: ${plural(s.uncommitted, "uncommitted change")} in the task ${s.uncommitted === 1 ? "is" : "are"} not included. Ask the agent to commit.`,
      );
    }
    if (s.commits === 0) {
      io.out("berth: no commits in this task yet.");
      return EXIT_OK;
    }
    io.out(`berth: ${plural(s.commits, "commit")} copied to ${s.branch}.`);
    const gitArgs = [
      "--no-pager",
      "diff",
      ...(values.stat ? ["--stat"] : []),
      `${s.base}...${s.branch}`,
    ];
    const r = await exec("git", gitArgs, { cwd: p.root, inherit: true });
    return r.code === 0 ? EXIT_OK : EXIT_FAILED;
  },

  async down(args, io, deps) {
    const { values, positionals } = parse(args, { discard: { type: "boolean" } }, 1);
    const task = checkTaskName(positionals[0]);
    const p = await loadProject(deps.cwd);
    await requireDocker(deps.backend);
    const info = await findTask(p, deps.backend, task);
    if (!values.discard) {
      if (info.state !== "running") {
        throw new UserError(
          `the container is ${info.state}, so its commits cannot be copied. Start it with \`docker start ${info.name}\`, or use --discard.`,
        );
      }
      const s = await sync(p, deps.backend, info);
      if (s.uncommitted > 0) {
        throw new UserError(
          `${plural(s.uncommitted, "uncommitted change")} would be lost. Ask the agent to commit, or use --discard.`,
        );
      }
      if (s.commits > 0) io.out(`berth: ${plural(s.commits, "commit")} kept on ${s.branch}.`);
    }
    await remove(p, deps.backend, info);
    io.out(`berth: removed task '${task}'.`);
    return EXIT_OK;
  },
};

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

async function requireDocker(backend: Backend): Promise<void> {
  const a = await backend.available();
  if (!a.ok) throw new UserError(`Docker is not available: ${a.detail}.`);
}

function unknownCommand(name: string, io: Io): number {
  const suggestion = suggestCommand(name);
  const hint = suggestion ? ` Did you mean '${suggestion}'?` : "";
  io.err(`berth: unknown command '${name}'.${hint} Run 'berth --help' for the list.`);
  return EXIT_USAGE;
}
