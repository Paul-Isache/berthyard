// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Paul Isache

import { type ExecResult, exec, execOk } from "./exec.js";

/** Container labels are berth's source of truth for which tasks exist. */
export const LABEL = {
  project: "berth.project",
  task: "berth.task",
  branch: "berth.branch",
  base: "berth.base",
  agent: "berth.agent",
  repo: "berth.repo",
} as const;

export interface RunSpec {
  name: string;
  image: string;
  labels: Record<string, string>;
  env: Record<string, string>;
  /** host path → container path, read-only. */
  readOnlyMounts: Record<string, string>;
  /** Container ports to publish on a random localhost port. */
  ports: number[];
  cpus: number;
  memory: string;
  /** Run in the foreground, stream output, remove afterwards. */
  foreground?: boolean;
  onOutput?: (chunk: string) => void;
}

export interface ContainerInfo {
  id: string;
  name: string;
  state: string;
  status: string;
  labels: Record<string, string>;
  ports: string;
  createdAt: string;
}

/** What berth needs from a container runtime. Docker is the only implementation in Phase 1. */
export interface Backend {
  available(): Promise<{ ok: boolean; detail: string }>;
  imageExists(image: string): Promise<boolean>;
  build(opts: {
    image: string;
    dockerfile: string;
    context: string;
    onOutput?: (c: string) => void;
  }): Promise<void>;
  run(spec: RunSpec): Promise<ExecResult>;
  list(labels: Record<string, string>): Promise<ContainerInfo[]>;
  exec(
    container: string,
    cmd: string[],
    opts?: { user?: string; interactive?: boolean },
  ): Promise<ExecResult>;
  copyFrom(container: string, src: string, dest: string): Promise<void>;
  remove(container: string): Promise<void>;
  logs(container: string, follow: boolean): Promise<ExecResult>;
}

export class DockerBackend implements Backend {
  constructor(private readonly bin = process.env.BERTH_DOCKER ?? "docker") {}

  async available(): Promise<{ ok: boolean; detail: string }> {
    const r = await exec(this.bin, ["version", "--format", "{{.Server.Version}}"]);
    if (r.code === 0) return { ok: true, detail: `Docker ${r.stdout.trim()}` };
    if (r.code === 127) return { ok: false, detail: `${this.bin} is not installed` };
    return {
      ok: false,
      detail: (r.stderr || r.stdout).trim().split("\n").pop() ?? "Docker is not running",
    };
  }

  async imageExists(image: string): Promise<boolean> {
    return (await exec(this.bin, ["image", "inspect", image])).code === 0;
  }

  async build(opts: {
    image: string;
    dockerfile: string;
    context: string;
    onOutput?: (c: string) => void;
  }): Promise<void> {
    const args = [
      "build",
      "--progress=plain",
      "-t",
      opts.image,
      "-f",
      opts.dockerfile,
      opts.context,
    ];
    const r = await exec(this.bin, args, {
      onOutput: opts.onOutput,
      env: { ...process.env, DOCKER_BUILDKIT: "1" },
    });
    if (r.code !== 0) {
      const tail = (r.stderr || r.stdout).trim().split("\n").slice(-15).join("\n");
      throw new Error(`docker build failed:\n${tail}`);
    }
  }

  run(spec: RunSpec): Promise<ExecResult> {
    const args = [
      "run",
      "--init",
      "--name",
      spec.name,
      "--cpus",
      String(spec.cpus),
      "--memory",
      spec.memory,
    ];
    args.push(spec.foreground ? "--rm" : "--detach");
    for (const [k, v] of Object.entries(spec.labels)) args.push("--label", `${k}=${v}`);
    // Values go through docker's own environment, not its arguments: any local user can read the
    // arguments of a running process, and some of these are API keys.
    for (const k of Object.keys(spec.env)) args.push("--env", k);
    for (const [host, ctr] of Object.entries(spec.readOnlyMounts)) {
      args.push("--mount", mountSpec(["type=bind", `source=${host}`, `target=${ctr}`, "readonly"]));
    }
    for (const p of spec.ports) args.push("--publish", `127.0.0.1::${p}`);
    args.push(spec.image);
    return exec(this.bin, args, { onOutput: spec.onOutput, env: { ...process.env, ...spec.env } });
  }

  async list(labels: Record<string, string>): Promise<ContainerInfo[]> {
    const args = ["ps", "--all", "--no-trunc", "--format", "{{json .}}"];
    for (const [k, v] of Object.entries(labels)) args.push("--filter", `label=${k}=${v}`);
    const out = await execOk(this.bin, args);
    return out
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const j = JSON.parse(line) as Record<string, string>;
        return {
          id: j.ID ?? "",
          name: j.Names ?? "",
          state: j.State ?? "",
          status: j.Status ?? "",
          ports: j.Ports ?? "",
          createdAt: j.CreatedAt ?? "",
          labels: parseLabels(j.Labels ?? ""),
        };
      });
  }

  exec(
    container: string,
    cmd: string[],
    opts: { user?: string; interactive?: boolean } = {},
  ): Promise<ExecResult> {
    const args = ["exec"];
    if (opts.interactive) args.push("--interactive", "--tty");
    args.push("--user", opts.user ?? "agent", container, ...cmd);
    return exec(this.bin, args, { inherit: opts.interactive ?? false });
  }

  async copyFrom(container: string, src: string, dest: string): Promise<void> {
    await execOk(this.bin, ["cp", `${container}:${src}`, dest]);
  }

  async remove(container: string): Promise<void> {
    await execOk(this.bin, ["rm", "--force", "--volumes", container]);
  }

  logs(container: string, follow: boolean): Promise<ExecResult> {
    return exec(this.bin, ["logs", ...(follow ? ["--follow"] : []), container], { inherit: true });
  }
}

/** docker reads --mount as one CSV record, so a path with a comma or a quote must be quoted. */
export function mountSpec(fields: string[]): string {
  return fields.map((f) => (/[",]/.test(f) ? `"${f.replaceAll('"', '""')}"` : f)).join(",");
}

export function parseLabels(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of s.split(",")) {
    const i = pair.indexOf("=");
    if (i > 0) out[pair.slice(0, i)] = pair.slice(i + 1);
  }
  return out;
}
