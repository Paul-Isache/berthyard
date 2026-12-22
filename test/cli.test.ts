// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Paul Isache

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  EXIT_FAILED,
  EXIT_NOT_IMPLEMENTED,
  EXIT_OK,
  EXIT_USAGE,
  PLAN_URL,
  run,
} from "../src/cli.js";
import { COMMANDS } from "../src/commands.js";
import { FakeBackend } from "./fake-backend.js";
import { repoRoot, runCli } from "./helpers.js";

describe("berth --help", () => {
  for (const argv of [[], ["-h"], ["--help"], ["help"]]) {
    it(`prints help for ${JSON.stringify(argv)}`, async () => {
      const r = await runCli(...argv);
      assert.equal(r.code, EXIT_OK);
      assert.match(r.stdout, /^berth: run AI coding agents in parallel/);
      assert.equal(r.stderr, "");
    });
  }

  it("lists every command with its summary, marking planned ones with their phase", async () => {
    const { stdout } = await runCli("--help");
    for (const cmd of COMMANDS) {
      const suffix = cmd.ready ? "" : ` \\(phase ${cmd.phase}\\)`;
      assert.match(
        stdout,
        new RegExp(`^  ${cmd.name}\\s+${escapeRegExp(cmd.summary)}${suffix}$`, "m"),
      );
    }
  });

  it("links to the roadmap", async () => {
    assert.ok((await runCli()).stdout.includes(PLAN_URL));
  });
});

describe("berth --version", () => {
  const { version } = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
    version: string;
  };
  for (const flag of ["-v", "--version"]) {
    it(`prints the package version for ${flag}`, async () => {
      const r = await runCli(flag);
      assert.equal(r.code, EXIT_OK);
      assert.equal(r.stdout, version);
    });
  }
});

describe("commands", () => {
  const notARepo = mkdtempSync(join(tmpdir(), "berth-cli-"));
  after(() => rmSync(notARepo, { recursive: true, force: true }));

  for (const cmd of COMMANDS) {
    it(`berth ${cmd.name} --help shows its usage`, async () => {
      const r = await runCli(cmd.name, "--help");
      assert.equal(r.code, EXIT_OK);
      assert.match(r.stdout, new RegExp(`^Usage: berth ${cmd.name}`));
      assert.ok(r.stdout.includes(cmd.summary));
    });

    it(`berth help ${cmd.name} matches berth ${cmd.name} -h`, async () => {
      assert.equal((await runCli("help", cmd.name)).stdout, (await runCli(cmd.name, "-h")).stdout);
    });

    if (!cmd.ready) {
      it(`berth ${cmd.name} says it is not implemented yet`, async () => {
        const r = await runCli(cmd.name, "some-task");
        assert.equal(r.code, EXIT_NOT_IMPLEMENTED);
        assert.match(r.stderr, new RegExp(`^berth ${cmd.name}: not implemented yet`));
        assert.ok(r.stderr.includes(`phase ${cmd.phase}`));
      });
    } else {
      it(`berth ${cmd.name} outside a git repository fails clearly`, async () => {
        const argv = cmd.name === "init" || cmd.name === "ls" ? [cmd.name] : [cmd.name, "a-task"];
        const err: string[] = [];
        const code = await run(
          argv,
          { out: () => {}, err: (l) => err.push(l) },
          { cwd: notARepo, backend: new FakeBackend(), isTTY: false },
        );
        assert.equal(code, EXIT_FAILED);
        assert.match(err.join("\n"), /is not inside a git repository/);
      });
    }
  }
});

describe("mistakes", () => {
  it("suggests the closest command after a typo", async () => {
    const r = await runCli("dwon");
    assert.equal(r.code, EXIT_USAGE);
    assert.match(r.stderr, /unknown command 'dwon'\. Did you mean 'down'\?/);
  });

  it("does not suggest anything for unrelated words", async () => {
    const r = await runCli("kubernetes");
    assert.equal(r.code, EXIT_USAGE);
    assert.doesNotMatch(r.stderr, /Did you mean/);
  });

  it("rejects help for an unknown command", async () => {
    const r = await runCli("help", "nope");
    assert.equal(r.code, EXIT_USAGE);
    assert.match(r.stderr, /unknown command 'nope'/);
  });

  it("rejects unknown top-level options", async () => {
    const r = await runCli("--frobnicate");
    assert.equal(r.code, EXIT_USAGE);
    assert.match(r.stderr, /unknown option '--frobnicate'/);
  });

  it("rejects unknown options of a command with its usage", async () => {
    const r = await runCli("up", "x", "--nope");
    assert.equal(r.code, EXIT_USAGE);
    assert.match(r.stderr, /Usage: berth up/);
  });

  it("rejects an invalid task name", async () => {
    const r = await runCli("up", "Not A Name");
    assert.equal(r.code, EXIT_FAILED);
    assert.match(r.stderr, /not a valid task name/);
  });

  it("rejects an unknown agent", async () => {
    const r = await runCli("init", "--agent", "gpt");
    assert.equal(r.code, EXIT_USAGE);
    assert.match(r.stderr, /unknown agent 'gpt'/);
  });

  it("rejects a --timeout that is not a number of seconds", async () => {
    const r = await runCli("up", "x", "--timeout", "soon");
    assert.equal(r.code, EXIT_USAGE);
    assert.match(r.stderr, /--timeout must be a number of seconds/);
  });

  it("needs a directory after -C", async () => {
    const r = await runCli("-C");
    assert.equal(r.code, EXIT_USAGE);
  });
});

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
