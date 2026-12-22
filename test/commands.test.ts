// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Paul Isache

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { COMMANDS, editDistance, findCommand, suggestCommand } from "../src/commands.js";

describe("command registry", () => {
  it("has unique, lower-case names", () => {
    const names = COMMANDS.map((c) => c.name);
    assert.equal(new Set(names).size, names.length);
    for (const n of names) assert.match(n, /^[a-z]+$/);
  });

  it("puts every command in roadmap phase 1, 2 or 3", () => {
    for (const c of COMMANDS) assert.ok([1, 2, 3].includes(c.phase), c.name);
  });

  it("ships the MVP commands named in the plan", () => {
    for (const n of ["init", "up", "ls", "attach", "diff", "down"]) {
      assert.equal(findCommand(n)?.phase, 1, n);
      assert.equal(findCommand(n)?.ready, true, n);
    }
  });

  it("marks every later-phase command as not ready", () => {
    for (const c of COMMANDS) if (c.phase > 1) assert.equal(c.ready, false, c.name);
  });

  it("finds commands by exact name only", () => {
    assert.equal(findCommand("up")?.name, "up");
    assert.equal(findCommand("UP"), undefined);
    assert.equal(findCommand(""), undefined);
  });
});

describe("editDistance", () => {
  const cases: [string, string, number][] = [
    ["", "", 0],
    ["down", "down", 0],
    ["", "abc", 3],
    ["abc", "", 3],
    ["dwon", "down", 2],
    ["kitten", "sitting", 3],
  ];
  for (const [a, b, d] of cases) {
    it(`${JSON.stringify(a)} -> ${JSON.stringify(b)} is ${d}`, () => {
      assert.equal(editDistance(a, b), d);
      assert.equal(editDistance(b, a), d);
    });
  }
});

describe("suggestCommand", () => {
  it("fixes common typos", () => {
    assert.equal(suggestCommand("int"), "init");
    assert.equal(suggestCommand("doctr"), "doctor");
    assert.equal(suggestCommand("revew"), "review");
    assert.equal(suggestCommand("LS"), "ls");
  });

  it("stays quiet when nothing is close", () => {
    assert.equal(suggestCommand("deploy-to-production"), undefined);
    assert.equal(suggestCommand("xyz"), undefined);
  });
});
