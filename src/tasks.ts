// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Paul Isache

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Backend, type ContainerInfo, LABEL } from "./backend.js";
import { exec, execOk } from "./exec.js";
import type { AgentName } from "./manifest.js";
import { ensureImage, type Project, UserError } from "./project.js";

export const TASK_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;

export function containerName(project: string, task: string): string {
  return `berth-${project}-${task}`;
}

export function branchName(task: string): string {
  return `agent/${task}`;
}

export function checkTaskName(task: string | undefined): string {
  if (!task) throw new UserError("Give the task a name, such as `berth up fix-login`.");
  if (!TASK_NAME.test(task)) {
    throw new UserError(
      `'${task}' is not a valid task name: use lower case letters, digits, '.', '_' or '-'.`,
    );
  }
  return task;
}

export interface UpOptions {
  agent?: AgentName;
  prompt?: string;
  base?: string;
  detach?: boolean;
  /** Seconds to wait for the environment to be ready. */
  timeout?: number;
}

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}

export async function up(
  p: Project,
  backend: Backend,
  task: string,
  opts: UpOptions,
  io: Io,
): Promise<number> {
  const name = containerName(p.manifest.project, task);
  const branch = branchName(task);
  const existing = await backend.list({ [LABEL.project]: p.manifest.project, [LABEL.task]: task });
  if (existing.length > 0)
    throw new UserError(
      `Task '${task}' already exists. Use \`berth attach ${task}\`, or \`berth down ${task}\` first.`,
    );
  if (
    (
      await exec("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
        cwd: p.root,
      })
    ).code === 0
  ) {
    throw new UserError(
      `Branch ${branch} already exists on the host. Delete it or choose another task name.`,
    );
  }
  const baseRef = opts.base ?? "HEAD";
  const base = (
    await exec("git", ["rev-parse", "--verify", `${baseRef}^{commit}`], { cwd: p.root })
  ).stdout.trim();
  if (!base) throw new UserError(`'${baseRef}' is not a commit in this repository.`);
  const dirty = (
    await execOk("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: p.root })
  ).trim();
  if (dirty && baseRef === "HEAD") {
    io.err(
      "berth: you have uncommitted changes; the task starts from the last commit and will not see them.",
    );
  }

  const agent = opts.agent ?? p.manifest.agents.default;
  if (agent !== "shell" && !p.manifest.agents.install.includes(agent)) {
    throw new UserError(
      `Agent '${agent}' is not installed in the image. Add it to agents.install in berth.yaml.`,
    );
  }
  const { image } = await ensureImage(p, backend, io.out);

  const env: Record<string, string> = {
    BERTH_BRANCH: branch,
    BERTH_BASE: base,
    BERTH_AGENT: agent,
    BERTH_INSTALL: p.manifest.commands.install?.run ?? "true",
  };
  if (p.manifest.commands.test) env.BERTH_TEST = p.manifest.commands.test.run;
  if (p.manifest.workdir) env.BERTH_WORKDIR = p.manifest.workdir;
  if (opts.prompt) env.BERTH_PROMPT = opts.prompt;
  const gitName = (await exec("git", ["config", "user.name"], { cwd: p.root })).stdout.trim();
  const gitEmail = (await exec("git", ["config", "user.email"], { cwd: p.root })).stdout.trim();
  if (gitName) env.BERTH_GIT_NAME = `${gitName} (berth ${agent})`;
  if (gitEmail) env.BERTH_GIT_EMAIL = gitEmail;
  const passed: string[] = [];
  for (const key of p.manifest.env.fromHost) {
    const v = process.env[key];
    if (v) {
      env[key] = v;
      passed.push(key);
    }
  }
  if (agent !== "shell" && passed.length === 0 && p.manifest.env.fromHost.length > 0) {
    io.err(
      `berth: none of ${p.manifest.env.fromHost.join(", ")} is set on the host, so ${agent} will ask you to sign in when you attach.`,
    );
  }

  const r = await backend.run({
    name,
    image,
    labels: {
      [LABEL.project]: p.manifest.project,
      [LABEL.task]: task,
      [LABEL.branch]: branch,
      [LABEL.base]: base,
      [LABEL.agent]: agent,
      [LABEL.repo]: p.root,
    },
    env,
    readOnlyMounts: { [p.gitCommonDir]: "/berth/host-git" },
    ports: p.manifest.ports.map((x) => x.container),
    cpus: p.manifest.resources.cpus,
    memory: p.manifest.resources.memory,
  });
  if (r.code !== 0) {
    // docker can leave a created container behind, which would make the next `up` say it exists.
    await backend.remove(name).catch(() => undefined);
    throw new Error(`Could not start the task container:\n${(r.stderr || r.stdout).trim()}`);
  }
  io.out(`berth: started task '${task}' (${agent}) on branch ${branch} from ${base.slice(0, 8)}.`);
  if (opts.detach) {
    io.out(
      `berth: setting up in the background. \`berth ls\` shows progress; \`berth attach ${task}\` opens the agent.`,
    );
    return 0;
  }
  return waitReady(
    backend,
    name,
    { [LABEL.project]: p.manifest.project, [LABEL.task]: task },
    task,
    opts.timeout ?? 900,
    io,
  );
}

async function waitReady(
  backend: Backend,
  name: string,
  labels: Record<string, string>,
  task: string,
  timeout: number,
  io: Io,
): Promise<number> {
  const deadline = Date.now() + timeout * 1000;
  let last = "";
  while (Date.now() < deadline) {
    const s = await readState(backend, name);
    if (s.status !== last && s.status) {
      last = s.status;
      if (s.status !== "ready") io.out(`berth: ${s.status}…`);
    }
    if (s.status === "ready") {
      if (s.install === "failed") {
        io.err(
          `berth: the install command failed. The task is running; see \`berth logs ${task}\`.`,
        );
      }
      io.out(`berth: task '${task}' is ready. Attach with \`berth attach ${task}\`.`);
      return s.install === "failed" ? 4 : 0;
    }
    if (s.status.startsWith("failed")) {
      io.err(`berth: setup ${s.status}. See \`berth logs ${task}\`.`);
      return 4;
    }
    const [info] = await backend.list(labels);
    if (info && info.state !== "running") {
      io.err(`berth: the task container stopped (${info.status}). See \`berth logs ${task}\`.`);
      return 4;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  io.err(
    `berth: still not ready after ${timeout}s; it keeps going in the background. \`berth ls\` shows progress.`,
  );
  return 0;
}

export interface TaskState {
  status: string;
  install: string;
  ahead: number;
  uncommitted: number;
  /** "agent" while the agent runs in its terminal; empty once it has exited to a shell. */
  foreground: string;
  /** False when the commit and change counts could not be read, so they say nothing. */
  gitOk: boolean;
}

/** Reads a task's progress from inside its container, in one exec. */
export async function readState(backend: Backend, name: string): Promise<TaskState> {
  const script = [
    "s=$(cat ~/.berth/status 2>/dev/null)",
    "i=$(cat ~/.berth/install 2>/dev/null)",
    'a=0; u=0; g=ok; if [ -d /workspace/.git ]; then a=$(git -C /workspace rev-list --count "$BERTH_BASE..HEAD" 2>/dev/null) || g=failed; u=$(set -o pipefail; git -C /workspace status --porcelain 2>/dev/null | wc -l) || g=failed; fi',
    // The agent runs as a child of the pane's script; once it exits, a plain shell replaces the script.
    "pp=$(tmux display-message -p -t agent '#{pane_pid}' 2>/dev/null)",
    'f=""; if [ -n "$pp" ] && [ -f ~/.berth/agent.sh ] && pgrep -P "$pp" >/dev/null 2>&1 && grep -qx "$pp" <(pgrep -f "bash $HOME/.berth/agent.sh"); then f=agent; fi',
    'printf "%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n" "$s" "$i" "$a" "$u" "$f" "$g"',
  ].join("; ");
  const r = await backend.exec(name, ["bash", "-c", script]);
  const [status = "", install = "", ahead = "0", uncommitted = "0", foreground = "", git = ""] =
    r.stdout.split("\n");
  return {
    status: r.code === 0 ? status.trim() : "",
    install: install.trim(),
    ahead: Number.parseInt(ahead, 10) || 0,
    uncommitted: Number.parseInt(uncommitted, 10) || 0,
    foreground: foreground.trim(),
    gitOk: r.code === 0 && git.trim() === "ok",
  };
}

export interface TaskRow {
  task: string;
  agent: string;
  state: string;
  branch: string;
  ahead: number;
  uncommitted: number;
  ports: string;
  created: string;
}

export async function listTasks(p: Project, backend: Backend): Promise<TaskRow[]> {
  const infos = await backend.list({ [LABEL.project]: p.manifest.project });
  const rows: TaskRow[] = [];
  for (const info of infos) {
    const label = (k: string) => info.labels[k] ?? "";
    let state = info.state;
    let ahead = 0;
    let uncommitted = 0;
    if (info.state === "running") {
      const s = await readState(backend, info.name);
      ahead = s.ahead;
      uncommitted = s.uncommitted;
      state = describe(s, label(LABEL.agent));
    }
    rows.push({
      task: label(LABEL.task),
      agent: label(LABEL.agent),
      state,
      branch: label(LABEL.branch),
      ahead,
      uncommitted,
      ports: shortPorts(info.ports),
      created: info.createdAt.replace(/ [+-]\d{4} \w+$/, ""),
    });
  }
  return rows.sort((a, b) => a.task.localeCompare(b.task));
}

function describe(s: TaskState, agent: string): string {
  if (s.status !== "ready") return s.status || "starting";
  const suffix = s.install === "failed" ? " (install failed)" : "";
  if (agent === "shell") return `ready${suffix}`;
  if (s.foreground !== "agent") return `agent exited${suffix}`;
  return `running${suffix}`;
}

function shortPorts(ports: string): string {
  return [...ports.matchAll(/127\.0\.0\.1:(\d+)->(\d+)\/tcp/g)]
    .map((m) => `${m[1]}→${m[2]}`)
    .join(" ");
}

export async function findTask(p: Project, backend: Backend, task: string): Promise<ContainerInfo> {
  const [info] = await backend.list({
    [LABEL.project]: p.manifest.project,
    [LABEL.task]: checkTaskName(task),
  });
  if (!info) throw new UserError(`No task '${task}'. \`berth ls\` lists the tasks.`);
  return info;
}

export interface SyncResult {
  branch: string;
  base: string;
  commits: number;
  uncommitted: number;
}

/** Where berth notes the commit it last copied to a task's branch, to tell its own updates from the person's. */
export function syncRef(task: string): string {
  return `refs/berth/tasks/${task}`;
}

async function commitAt(root: string, ref: string): Promise<string> {
  const r = await exec("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
    cwd: root,
  });
  return r.code === 0 ? r.stdout.trim() : "";
}

/**
 * Copies the task's commits to the host branch agent/<task> through a git bundle.
 * The container never gets write access to the host repository: the host pulls.
 * The branch is overwritten, because an agent may rewrite its history, but only while it still
 * holds what berth last put there: commits a person added on the host are never dropped.
 */
export async function sync(p: Project, backend: Backend, info: ContainerInfo): Promise<SyncResult> {
  const branch = info.labels[LABEL.branch] ?? "";
  const base = info.labels[LABEL.base] ?? "";
  const task = info.labels[LABEL.task] ?? "";
  if (info.state !== "running")
    throw new UserError(
      `Task container is ${info.state}; start it with \`docker start ${info.name}\` to sync.`,
    );
  const state = await readState(backend, info.name);
  if (!state.gitOk)
    throw new UserError(
      `Could not read the git state of task '${task}', so its commits cannot be copied. See \`berth logs ${task}\`; \`berth down ${task} --discard\` removes it without copying.`,
    );
  if (state.ahead === 0) return { branch, base, commits: 0, uncommitted: state.uncommitted };
  const onHost = await commitAt(p.root, `refs/heads/${branch}`);
  if (onHost && onHost !== (await commitAt(p.root, syncRef(task)))) {
    throw new UserError(
      `Branch ${branch} changed on the host since berth last copied the task's commits to it, and copying again would drop that. Keep it under another name (\`git branch -m ${branch} ${branch}-host\`) and run this again.`,
    );
  }
  const bundle = "/tmp/berth-sync.bundle";
  const made = await backend.exec(info.name, [
    "git",
    "-C",
    "/workspace",
    "bundle",
    "create",
    "--quiet",
    bundle,
    `${base}..HEAD`,
  ]);
  if (made.code !== 0)
    throw new Error(`Could not bundle the task's commits:\n${made.stderr.trim()}`);
  const dir = mkdtempSync(join(tmpdir(), "berth-"));
  try {
    const local = join(dir, "task.bundle");
    await backend.copyFrom(info.name, bundle, local);
    const fetched = await exec(
      "git",
      [
        "fetch",
        "--quiet",
        "--no-tags",
        local,
        `+HEAD:refs/heads/${branch}`,
        `+HEAD:${syncRef(task)}`,
      ],
      { cwd: p.root },
    );
    if (fetched.code !== 0) {
      if (/refusing to fetch into/i.test(fetched.stderr)) {
        throw new UserError(
          `Branch ${branch} is checked out on the host, so berth cannot update it. Switch to another branch there and run this again.`,
        );
      }
      throw new Error(`Could not fetch the task's commits:\n${fetched.stderr.trim()}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return { branch, base, commits: state.ahead, uncommitted: state.uncommitted };
}

/** Removes the task's container, and berth's note of what it copied: the branch itself stays. */
export async function remove(p: Project, backend: Backend, info: ContainerInfo): Promise<void> {
  await backend.remove(info.name);
  const task = info.labels[LABEL.task];
  if (task) await exec("git", ["update-ref", "-d", syncRef(task)], { cwd: p.root });
}
