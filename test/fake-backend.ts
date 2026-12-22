// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Paul Isache

import type { Backend, ContainerInfo, RunSpec } from "../src/backend.js";
import type { ExecResult } from "../src/exec.js";

/** A backend that records calls and never touches Docker. */
export class FakeBackend implements Backend {
  readonly calls: string[] = [];
  images = new Set<string>();
  containers: ContainerInfo[] = [];
  dockerOk = true;

  async available() {
    this.calls.push("available");
    return { ok: this.dockerOk, detail: this.dockerOk ? "fake" : "Docker is not running" };
  }
  async imageExists(image: string) {
    return this.images.has(image);
  }
  async build(opts: { image: string }) {
    this.calls.push(`build ${opts.image}`);
    this.images.add(opts.image);
  }
  async run(spec: RunSpec): Promise<ExecResult> {
    this.calls.push(`run ${spec.name}`);
    return { code: 0, stdout: "", stderr: "" };
  }
  async list(labels: Record<string, string>) {
    return this.containers.filter((c) =>
      Object.entries(labels).every(([k, v]) => c.labels[k] === v),
    );
  }
  async exec(container: string, cmd: string[]): Promise<ExecResult> {
    this.calls.push(`exec ${container} ${cmd.join(" ")}`);
    return { code: 0, stdout: "", stderr: "" };
  }
  async copyFrom(container: string, src: string) {
    this.calls.push(`cp ${container}:${src}`);
  }
  async remove(container: string) {
    this.calls.push(`rm ${container}`);
    this.containers = this.containers.filter((c) => c.name !== container);
  }
  async logs(container: string): Promise<ExecResult> {
    this.calls.push(`logs ${container}`);
    return { code: 0, stdout: "", stderr: "" };
  }
}
