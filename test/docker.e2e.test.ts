// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Paul Isache

// End-to-end tests against a real Docker daemon. They build images and start containers, so they
// run only with BERTH_DOCKER_TESTS=1:  BERTH_DOCKER_TESTS=1 npm test
// BERTH_REAL_REPOS=/path/a,/path/b also scans those repositories (read only) and checks the result.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { DockerBackend } from "../src/backend.js";
import { run } from "../src/cli.js";
import { parseManifest, validateManifest } from "../src/manifest.js";
import { loadRepo } from "../src/scan/repo.js";
import { scan } from "../src/scan/scan.js";

const docker = process.env.BERTH_DOCKER_TESTS === "1";

async function berth(cwd: string, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(
    argv,
    { out: (l) => out.push(l), err: (l) => err.push(l) },
    { cwd, isTTY: false },
  );
  return { code, stdout: out.join("\n"), stderr: err.join("\n") };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("berth on a real Docker daemon", {
  skip: !docker && "set BERTH_DOCKER_TESTS=1",
  timeout: 900_000,
}, () => {
  let repo = "";
  const project = `e2e-${process.pid}`;

  before(() => {
    repo = join(mkdtempSync(join(tmpdir(), "berth-e2e-")), project);
    execFileSync("mkdir", ["-p", repo]);
    writeFileSync(
      join(repo, "package.json"),
      JSON.stringify(
        { name: "fixture", version: "1.0.0", scripts: { test: "node --test" } },
        null,
        2,
      ),
    );
    writeFileSync(
      join(repo, "package-lock.json"),
      JSON.stringify({
        name: "fixture",
        version: "1.0.0",
        lockfileVersion: 3,
        requires: true,
        packages: { "": { name: "fixture", version: "1.0.0" } },
      }),
    );
    writeFileSync(join(repo, ".nvmrc"), "22\n");
    writeFileSync(
      join(repo, "sum.test.mjs"),
      "import { test } from 'node:test';\nimport assert from 'node:assert';\ntest('adds', () => assert.equal(1 + 1, 2));\n",
    );
    git(repo, "init", "-q", "-b", "main");
    git(repo, "-c", "user.name=T", "-c", "user.email=t@t", "add", "-A");
    git(repo, "-c", "user.name=T", "-c", "user.email=t@t", "commit", "-qm", "fixture");
    git(repo, "config", "user.name", "T");
    git(repo, "config", "user.email", "t@t");
  });

  after(async () => {
    for (const t of ["one", "two"]) await berth(repo, "down", t, "--discard");
    rmSync(join(repo, ".."), { recursive: true, force: true });
  });

  it("init writes berth.yaml, builds the image and verifies install and tests", async () => {
    const r = await berth(repo, "init", "--agent", "shell");
    assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /verified\. The environment installs and the tests pass/);
    const m = parseManifest(readFileSync(join(repo, "berth.yaml"), "utf8"));
    assert.equal(m.commands.test?.run, "npm test");
    assert.equal(m.runtime.node?.version, "22");
  });

  it("init refuses to overwrite berth.yaml without --force", async () => {
    const r = await berth(repo, "init", "--no-verify");
    assert.equal(r.code, 2);
    assert.match(r.stderr, /already exists/);
  });

  it("runs two tasks side by side, each on its own branch", async () => {
    for (const t of ["one", "two"]) {
      const r = await berth(repo, "up", t, "--agent", "shell");
      assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
      assert.match(r.stdout, new RegExp(`task '${t}' is ready`));
    }
    const ls = await berth(repo, "ls", "--json");
    const rows = JSON.parse(ls.stdout) as { task: string; state: string; branch: string }[];
    assert.deepEqual(
      rows.map((r) => [r.task, r.state, r.branch]),
      [
        ["one", "ready", "agent/one"],
        ["two", "ready", "agent/two"],
      ],
    );
  });

  it("refuses a second task with the same name", async () => {
    const r = await berth(repo, "up", "one", "--agent", "shell");
    assert.equal(r.code, 2);
    assert.match(r.stderr, /already exists/);
  });

  it("copies the task's commits back with diff, and keeps them on down", async () => {
    const backend = new DockerBackend();
    const name = `berth-${project}-one`;
    const c = await backend.exec(name, [
      "bash",
      "-lc",
      "cd /workspace && echo 'export const x = 1;' > x.mjs && git add x.mjs && git commit -qm 'Add x' && echo wip > wip.txt",
    ]);
    assert.equal(c.code, 0, c.stderr);
    const diff = await berth(repo, "diff", "one", "--stat");
    assert.equal(diff.code, 0, diff.stderr);
    assert.match(diff.stdout, /1 commit copied to agent\/one/);
    assert.match(diff.stderr, /1 uncommitted change/);
    assert.equal(git(repo, "log", "-1", "--format=%s", "agent/one"), "Add x");

    const refused = await berth(repo, "down", "one");
    assert.equal(refused.code, 2);
    assert.match(refused.stderr, /would be lost/);
    await backend.exec(name, [
      "bash",
      "-lc",
      "cd /workspace && git add -A && git commit -qm 'More'",
    ]);
    const down = await berth(repo, "down", "one");
    assert.equal(down.code, 0, down.stderr);
    assert.equal(git(repo, "rev-list", "--count", "main..agent/one"), "2");
    assert.equal(git(repo, "rev-parse", "--abbrev-ref", "HEAD"), "main");
  });

  it("the host repository is never written by a task", async () => {
    const backend = new DockerBackend();
    const r = await backend.exec(`berth-${project}-two`, [
      "bash",
      "-lc",
      "touch /berth/host-git/x",
    ]);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /Read-only file system/);
  });

  it("keeps berth's PATH in the login shells that run the install and test commands", async () => {
    const r = await new DockerBackend().exec(`berth-${project}-two`, ["bash", "-lc", "echo $PATH"]);
    assert.match(r.stdout, /^\/home\/agent\/\.local\/bin:/);
  });

  it("down --discard removes a task with nothing to keep", async () => {
    const r = await berth(repo, "down", "two", "--discard");
    assert.equal(r.code, 0, r.stderr);
    assert.match((await berth(repo, "ls")).stdout, /No tasks/);
  });
});

const realRepos = (process.env.BERTH_REAL_REPOS ?? "").split(",").filter(Boolean);

describe("berth init's scan on real repositories", {
  skip: realRepos.length === 0 && "set BERTH_REAL_REPOS",
}, () => {
  for (const path of realRepos) {
    it(`scans ${path} into a valid manifest`, async () => {
      const { manifest } = scan(await loadRepo(path));
      assert.deepEqual(validateManifest(manifest), []);
    });
  }
});
