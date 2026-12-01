import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

// What each script's main says when it runs with no arguments or variables, which it never says if it doesn't run.
for (const [script, said] of /** @type {const} */ ([
  ["agy.mjs", /unknown command/],
  ["pack.mjs", /usage: node pack\.mjs/],
  ["post.mjs", /REPO is not set/],
])) {
  test(`${script} runs when its folder is reached through a symlink, as a runner's path can be`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "entry-point-"));
    try {
      await symlink(resolve(".github/actions/review"), join(dir, "review"));
      const run = spawnSync(process.execPath, [join(dir, "review", script)], { env: { PATH: process.env.PATH }, encoding: "utf8" });
      assert.match(run.stdout + run.stderr, said);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}
