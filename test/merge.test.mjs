import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { formatModelsLine, mergeOutcomes, runCli, shortModelLabel } from "../.github/actions/review/merge.mjs";

/** @param {{ summary?: Partial<import("../.github/actions/review/contract.mjs").Answer["summary"]>, findings?: import("../.github/actions/review/contract.mjs").Finding[] }} [overrides] */
const baseAnswer = (overrides = {}) => ({
  summary: { critical: "None.", suggestions: "None.", nits: "None.", checked: "Read the diff.", ...overrides.summary },
  findings: overrides.findings ?? [],
});

test("shortModelLabel maps known model IDs and falls back to the ID", () => {
  assert.equal(shortModelLabel("gemini-4-neon-high"), "Neon");
  assert.equal(shortModelLabel("claude-opus-5-5-medium"), "Opus");
  assert.equal(shortModelLabel("claude-sonnet-5-5-high"), "Sonnet");
  assert.equal(shortModelLabel("custom-model-1"), "custom-model-1");
});

test("formatModelsLine lists succeeded models and unavailable models", () => {
  assert.equal(
    formatModelsLine([
      { model: "gemini-4-neon-high", ok: true, answer: baseAnswer() },
      { model: "claude-opus-5-5-medium", ok: true, answer: baseAnswer() },
    ]),
    "*Models: gemini-4-neon-high, claude-opus-5-5-medium*",
  );
  assert.equal(
    formatModelsLine([
      { model: "gemini-4-neon-high", ok: true, answer: baseAnswer() },
      { model: "claude-opus-5-5-medium", ok: false, reason: "quota exceeded" },
    ]),
    "*Models: gemini-4-neon-high (claude-opus-5-5-medium unavailable)*",
  );
});

test("mergeOutcomes deduplicates nearby findings on the same path/side, promotes severity, and tags [Both]", () => {
  const neon = baseAnswer({
    summary: { critical: "None.", suggestions: "Retry bug.", nits: "None.", checked: "Checked retry.js." },
    findings: [
      { severity: "🟡", path: "src/retry.js", line: 10, side: "RIGHT", body: "Retries 404." },
      { severity: "🔵", path: "src/util.js", line: 5, side: "RIGHT", body: "Rename x." },
    ],
  });
  const opus = baseAnswer({
    summary: { critical: "Retry loop bug.", suggestions: "None.", nits: "None.", checked: "Checked retry.js and util.js." },
    findings: [
      { severity: "🔴", path: "src/retry.js", line: 12, side: "RIGHT", body: "Infinite retry on 4xx." },
      { severity: "🟡", path: "src/auth.js", line: 20, side: "RIGHT", body: "Missing check." },
    ],
  });

  const merged = mergeOutcomes([
    { model: "gemini-4-neon-high", ok: true, answer: neon },
    { model: "claude-opus-5-5-medium", ok: true, answer: opus },
  ]);
  assert.equal(merged.ok, true);
  assert.equal(merged.modelsLine, "*Models: gemini-4-neon-high, claude-opus-5-5-medium*");
  assert.equal(merged.answer.summary.critical, "[Opus] Retry loop bug.");
  assert.equal(merged.answer.summary.suggestions, "[Neon] Retry bug.");
  assert.equal(merged.answer.summary.nits, "None.");
  assert.match(merged.answer.summary.checked, /\[Neon\].*\[Opus\]/s);

  assert.equal(merged.answer.findings.length, 3);
  // Sorted 🔴 -> 🟡 -> 🔵
  assert.equal(merged.answer.findings[0].severity, "🔴");
  assert.match(merged.answer.findings[0].body, /^\[Both\] \*\*Neon:\*\* Retries 404\.\n\n\*\*Opus:\*\* Infinite retry on 4xx\.$/);
  assert.equal(merged.answer.findings[1].severity, "🟡");
  assert.equal(merged.answer.findings[1].body, "[Opus] Missing check.");
  assert.equal(merged.answer.findings[2].severity, "🔵");
  assert.equal(merged.answer.findings[2].body, "[Neon] Rename x.");
});

test("mergeOutcomes gracefully falls back when one model fails", () => {
  const neon = baseAnswer({
    findings: [{ severity: "🟡", path: "a.js", line: 1, side: "RIGHT", body: "One issue." }],
  });
  const merged = mergeOutcomes([
    { model: "gemini-4-neon-high", ok: true, answer: neon },
    { model: "claude-opus-5-5-medium", ok: false, reason: "RESOURCE_EXHAUSTED" },
  ]);
  assert.equal(merged.ok, true);
  assert.equal(merged.modelsLine, "*Models: gemini-4-neon-high (claude-opus-5-5-medium unavailable)*");
  assert.equal(merged.answer.findings[0].body, "One issue.");
});

test("mergeOutcomes fails when all models fail", () => {
  const merged = mergeOutcomes([
    { model: "gemini-4-neon-high", ok: false, reason: "timeout" },
    { model: "claude-opus-5-5-medium", ok: false, reason: "quota" },
  ]);
  assert.equal(merged.ok, false);
  assert.match(merged.reason, /gemini-4-neon-high: timeout/);
  assert.match(merged.reason, /claude-opus-5-5-medium: quota/);
});

test("runCli reads per-model outputs and writes merged response and models line", async () => {
  const dir = await mkdtemp(join(tmpdir(), "merge-cli-"));
  try {
    const r1 = join(dir, "r1.txt");
    const f1 = join(dir, "f1.txt");
    const r2 = join(dir, "r2.txt");
    const f2 = join(dir, "f2.txt");
    await writeFile(r1, JSON.stringify(baseAnswer({ findings: [{ severity: "🟡", path: "a.js", line: 3, side: "RIGHT", body: "N1" }] })));
    await writeFile(r2, JSON.stringify(baseAnswer({ findings: [{ severity: "🟡", path: "a.js", line: 4, side: "RIGHT", body: "O1" }] })));
    const mergeInput = join(dir, "input.json");
    await writeFile(mergeInput, JSON.stringify([
      { model: "gemini-4-neon-high", responseFile: r1, failureFile: f1 },
      { model: "claude-opus-5-5-medium", responseFile: r2, failureFile: f2 },
    ]));
    const outResp = join(dir, "resp.txt");
    const outFail = join(dir, "fail.txt");
    const outModels = join(dir, "models.txt");

    await runCli({ MERGE_INPUT: mergeInput, RESPONSE_FILE: outResp, FAILURE_FILE: outFail, MODELS_LINE_FILE: outModels });
    const answer = JSON.parse(await readFile(outResp, "utf8"));
    assert.equal(answer.findings.length, 1);
    assert.match(answer.findings[0].body, /^\[Both\]/);
    assert.equal(await readFile(outModels, "utf8"), "*Models: gemini-4-neon-high, claude-opus-5-5-medium*");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
