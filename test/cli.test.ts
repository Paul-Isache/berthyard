// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Paul Isache

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { EXIT_NOT_IMPLEMENTED, EXIT_OK, EXIT_USAGE, PLAN_URL } from "../src/cli.js";
import { COMMANDS } from "../src/commands.js";
import { repoRoot, runCli } from "./helpers.js";

describe("berth --help", () => {
  for (const argv of [[], ["-h"], ["--help"], ["help"]]) {
    it(`prints help for ${JSON.stringify(argv)}`, () => {
      const r = runCli(...argv);
      assert.equal(r.code, EXIT_OK);
      assert.match(r.stdout, /^berth: run AI coding agents in parallel/);
      assert.equal(r.stderr, "");
    });
  }

  it("lists every command with its summary", () => {
    const { stdout } = runCli("--help");
    for (const cmd of COMMANDS) {
      assert.match(stdout, new RegExp(`^  ${cmd.name}\\s+${escapeRegExp(cmd.summary)}$`, "m"));
    }
  });

  it("links to the roadmap", () => {
    assert.ok(runCli().stdout.includes(PLAN_URL));
  });
});

describe("berth --version", () => {
  const { version } = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
    version: string;
  };
  for (const flag of ["-v", "--version"]) {
    it(`prints the package version for ${flag}`, () => {
      const r = runCli(flag);
      assert.equal(r.code, EXIT_OK);
      assert.equal(r.stdout, version);
    });
  }
});

describe("planned commands", () => {
  for (const cmd of COMMANDS) {
    it(`berth ${cmd.name} says it is not implemented yet`, () => {
      const r = runCli(cmd.name, "some-branch");
      assert.equal(r.code, EXIT_NOT_IMPLEMENTED);
      assert.equal(r.stdout, "");
      assert.match(r.stderr, new RegExp(`^berth ${cmd.name}: not implemented yet`));
      assert.ok(r.stderr.includes(`phase ${cmd.phase}`));
    });

    it(`berth ${cmd.name} --help shows its usage`, () => {
      const r = runCli(cmd.name, "--help");
      assert.equal(r.code, EXIT_OK);
      assert.match(r.stdout, new RegExp(`^Usage: berth ${cmd.name}`));
      assert.ok(r.stdout.includes(cmd.summary));
    });

    it(`berth help ${cmd.name} matches berth ${cmd.name} --help`, () => {
      assert.equal(runCli("help", cmd.name).stdout, runCli(cmd.name, "-h").stdout);
    });
  }
});

describe("mistakes", () => {
  it("suggests the closest command after a typo", () => {
    const r = runCli("dwon");
    assert.equal(r.code, EXIT_USAGE);
    assert.match(r.stderr, /unknown command 'dwon'\. Did you mean 'down'\?/);
  });

  it("does not suggest anything for unrelated words", () => {
    const r = runCli("kubernetes");
    assert.equal(r.code, EXIT_USAGE);
    assert.doesNotMatch(r.stderr, /Did you mean/);
  });

  it("rejects help for an unknown command", () => {
    const r = runCli("help", "nope");
    assert.equal(r.code, EXIT_USAGE);
    assert.match(r.stderr, /unknown command 'nope'/);
  });

  it("rejects unknown top-level options", () => {
    const r = runCli("--frobnicate");
    assert.equal(r.code, EXIT_USAGE);
    assert.match(r.stderr, /unknown option '--frobnicate'/);
  });
});

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
