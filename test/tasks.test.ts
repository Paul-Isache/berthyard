// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Paul Isache

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  type ContainerInfo,
  DockerBackend,
  LABEL,
  mountSpec,
  type RunSpec,
} from "../src/backend.js";
import type { ExecResult } from "../src/exec.js";
import { parseLock } from "../src/generate.js";
import { init } from "../src/init.js";
import { ManifestError, normalize } from "../src/manifest.js";
import { ensureImage, type Project, UserError } from "../src/project.js";
import { remove, sync, syncRef, up } from "../src/tasks.js";
import { FakeBackend } from "./fake-backend.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=T", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

const quiet = { out: () => {}, err: () => {} };

/**
 * A backend whose one "container" is a clone of the host repository in a local directory, so
 * sync runs its real git commands without Docker.
 */
class CloneBackend extends FakeBackend {
  stateOk = true;
  constructor(
    readonly workspace: string,
    readonly base: string,
  ) {
    super();
  }
  override async exec(container: string, cmd: string[]): Promise<ExecResult> {
    this.calls.push(`exec ${container} ${cmd.slice(0, 2).join(" ")}`);
    if (cmd[0] === "bash") {
      if (!this.stateOk) return { code: 1, stdout: "", stderr: "container is restarting" };
      const ahead = git(this.workspace, "rev-list", "--count", `${this.base}..HEAD`);
      const dirty = git(this.workspace, "status", "--porcelain").split("\n").filter(Boolean);
      return { code: 0, stdout: `ready\nok\n${ahead}\n${dirty.length}\n\nok\n`, stderr: "" };
    }
    if (cmd[0] === "git" && cmd.includes("bundle")) {
      git(
        this.workspace,
        "bundle",
        "create",
        "--quiet",
        join(this.workspace, ".b"),
        cmd.at(-1) ?? "",
      );
      return { code: 0, stdout: "", stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  }
  override async copyFrom(_container: string, _src: string, dest?: string) {
    copyFileSync(join(this.workspace, ".b"), dest ?? "");
    rmSync(join(this.workspace, ".b"));
  }
}

describe("copying a task's commits to the host", () => {
  let dir = "";
  let host = "";
  let workspace = "";
  let base = "";
  let p: Project;
  let backend: CloneBackend;
  let info: ContainerInfo;

  const commit = (cwd: string, file: string, message: string) => {
    writeFileSync(join(cwd, file), `${message}\n`);
    git(cwd, "add", "-A");
    git(cwd, "commit", "-qm", message);
  };

  before(() => {
    dir = mkdtempSync(join(tmpdir(), "berth-sync-"));
    host = join(dir, "host repo");
    workspace = join(dir, "workspace");
    mkdirSync(host);
    git(host, "init", "-q", "-b", "main");
    commit(host, "a.txt", "first");
    base = git(host, "rev-parse", "HEAD");
    git(dir, "clone", "-q", host, workspace);
    git(workspace, "checkout", "-q", "-b", "agent/t", base);
    git(workspace, "remote", "remove", "origin");
    p = {
      root: host,
      gitCommonDir: join(host, ".git"),
      manifest: normalize({ project: "demo", agents: { default: "shell", install: [] } }),
      lock: undefined,
    };
    backend = new CloneBackend(workspace, base);
    info = {
      id: "1",
      name: "berth-demo-t",
      state: "running",
      status: "Up",
      ports: "",
      createdAt: "",
      labels: { [LABEL.task]: "t", [LABEL.branch]: "agent/t", [LABEL.base]: base },
    };
    backend.containers = [info];
  });

  after(() => rmSync(dir, { recursive: true, force: true }));

  it("copies commits to agent/<task>, in a repository whose path has a space", async () => {
    commit(workspace, "b.txt", "agent work");
    const s = await sync(p, backend, info);
    assert.equal(s.commits, 1);
    assert.equal(git(host, "log", "-1", "--format=%s", "agent/t"), "agent work");
    assert.equal(git(host, "rev-parse", "--abbrev-ref", "HEAD"), "main");
  });

  it("follows the agent when it rewrites its history", async () => {
    git(workspace, "commit", "-q", "--amend", "-m", "agent work, reworded");
    await sync(p, backend, info);
    assert.equal(git(host, "log", "-1", "--format=%s", "agent/t"), "agent work, reworded");
    assert.equal(git(host, "rev-list", "--count", "main..agent/t"), "1");
  });

  it("refuses to drop commits a person made on the task's branch on the host", async () => {
    const before = git(host, "rev-parse", "agent/t");
    git(host, "checkout", "-q", "agent/t");
    commit(host, "review.txt", "review fix made on the host");
    git(host, "checkout", "-q", "main");
    commit(workspace, "c.txt", "more agent work");
    await assert.rejects(sync(p, backend, info), (e: Error) => {
      assert.ok(e instanceof UserError);
      assert.match(e.message, /changed on the host/);
      return true;
    });
    assert.equal(git(host, "log", "-1", "--format=%s", "agent/t"), "review fix made on the host");
    // Once the person has moved their commits aside, the copy goes through again.
    git(host, "branch", "-m", "agent/t", "agent/t-host");
    await sync(p, backend, info);
    assert.equal(git(host, "log", "-1", "--format=%s", "agent/t"), "more agent work");
    assert.notEqual(git(host, "rev-parse", "agent/t"), before);
  });

  it("says so when the branch is checked out on the host, and leaves it alone", async () => {
    git(host, "checkout", "-q", "agent/t");
    commit(workspace, "d.txt", "even more");
    await assert.rejects(sync(p, backend, info), (e: Error) => {
      assert.ok(e instanceof UserError);
      assert.match(e.message, /is checked out on the host/);
      return true;
    });
    assert.equal(git(host, "status", "--porcelain"), "");
    assert.equal(git(host, "log", "-1", "--format=%s"), "more agent work");
    git(host, "checkout", "-q", "main");
    assert.equal((await sync(p, backend, info)).commits, 3);
  });

  it("never reports 'nothing to copy' when the task's state could not be read", async () => {
    backend.stateOk = false;
    try {
      await assert.rejects(sync(p, backend, info), (e: Error) => {
        assert.ok(e instanceof UserError);
        assert.match(e.message, /Could not read the git state/);
        assert.match(e.message, /--discard/);
        return true;
      });
    } finally {
      backend.stateOk = true;
    }
  });

  it("forgets its own note of the copy when the task is removed, and keeps the branch", async () => {
    assert.equal(git(host, "rev-parse", syncRef("t")), git(host, "rev-parse", "agent/t"));
    await remove(p, backend, info);
    assert.equal(git(host, "for-each-ref", "refs/berth"), "");
    assert.equal(git(host, "log", "-1", "--format=%s", "agent/t"), "even more");
    assert.ok(backend.calls.includes("rm berth-demo-t"));
  });

  it("removes the container docker left behind when a task fails to start", async () => {
    class FailingRun extends FakeBackend {
      override async run(spec: RunSpec): Promise<ExecResult> {
        this.calls.push(`run ${spec.name}`);
        return { code: 125, stdout: "", stderr: "port is already allocated" };
      }
    }
    const failing = new FailingRun();
    await assert.rejects(
      up(p, failing, "u", { agent: "shell" }, quiet),
      /port is already allocated/,
    );
    assert.deepEqual(failing.calls.slice(-2), ["run berth-demo-u", "rm berth-demo-u"]);
  });

  it("builds the image from the lockfiles even when berth.lock is missing", async () => {
    writeFileSync(join(host, "package.json"), JSON.stringify({ name: "x" }));
    writeFileSync(join(host, "package-lock.json"), "{}");
    const fresh: Project = {
      ...p,
      manifest: normalize({
        project: "demo",
        packageManager: { node: { name: "npm", confidence: "high" } },
      }),
      lock: undefined,
    };
    await ensureImage(fresh, new FakeBackend(), () => {});
    const lock = parseLock(readFileSync(join(host, "berth.lock"), "utf8"));
    assert.deepEqual(Object.keys(lock?.inputs ?? {}).sort(), [
      "berth.yaml",
      "package-lock.json",
      "package.json",
    ]);
    assert.ok(existsSync(join(host, ".berth/context/deps/package-lock.json")));
  });

  it("init refuses to write a berth.yaml that berth could not read back", async () => {
    await assert.rejects(
      init({ cwd: host, workdir: "../elsewhere", verify: false }, new FakeBackend(), quiet),
      ManifestError,
    );
    assert.ok(!existsSync(join(host, "berth.yaml")));
  });
});

describe("docker run arguments", () => {
  let dir = "";
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "berth-docker-"));
    writeFileSync(
      join(dir, "docker"),
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/args"\nprintf '%s' "$ANTHROPIC_API_KEY|$BERTH_PROMPT" > "${dir}/env"\n`,
      { mode: 0o755 },
    );
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("passes secrets and prompts through the environment, never on the command line", async () => {
    const prompt = 'fix the "login" bug; it\'s `urgent` $(now)\nsecond line';
    const r = await new DockerBackend(join(dir, "docker")).run({
      name: "berth-demo-t",
      image: "berth/demo:abc",
      labels: {},
      env: { ANTHROPIC_API_KEY: "sk-secret", BERTH_PROMPT: prompt },
      readOnlyMounts: { "/home/me/my repo, v2/.git": "/berth/host-git" },
      ports: [3000],
      cpus: 2,
      memory: "4g",
    });
    assert.equal(r.code, 0, r.stderr);
    const args = readFileSync(join(dir, "args"), "utf8");
    assert.doesNotMatch(args, /sk-secret|urgent/);
    assert.match(args, /^--env\nANTHROPIC_API_KEY\n--env\nBERTH_PROMPT$/m);
    assert.equal(readFileSync(join(dir, "env"), "utf8"), `sk-secret|${prompt}`);
    assert.match(
      args,
      /^type=bind,"source=\/home\/me\/my repo, v2\/\.git",target=\/berth\/host-git,readonly$/m,
    );
    assert.match(args, /^127\.0\.0\.1::3000$/m);
  });

  it("quotes a mount field only when docker's CSV reading needs it", () => {
    assert.equal(mountSpec(["type=bind", "source=/a b/.git"]), "type=bind,source=/a b/.git");
    assert.equal(mountSpec(['source=/a,"b"']), '"source=/a,""b"""');
  });
});
