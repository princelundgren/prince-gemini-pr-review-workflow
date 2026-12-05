// @ts-check
import { realpathSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

import { readAnswer } from "./contract.mjs";

/** @typedef {import("./contract.mjs").Answer} Answer */
/** @typedef {import("./contract.mjs").Finding} Finding */
/** @typedef {import("./contract.mjs").Severity} Severity */
/** @typedef {{ model: string, ok: true, answer: Answer } | { model: string, ok: false, reason: string }} ModelOutcome */

const SEVERITY_RANK = /** @type {Record<Severity, number>} */ ({ "🔴": 0, "🟡": 1, "🔵": 2 });
const SUMMARY_KEYS = /** @type {const} */ (["critical", "suggestions", "nits", "checked"]);
const MERGE_LINE_WINDOW = 3;

/**
 * Short display label for a model ID, used to tag findings in multi-model reviews.
 * @param {string} model
 * @returns {string}
 */
export function shortModelLabel(model) {
  if (/gemini-4-neon/i.test(model)) return "Neon";
  if (/gemini-4-carbon/i.test(model)) return "Carbon";
  if (/gemini-4-hydrogen/i.test(model)) return "Hydrogen";
  if (/claude-opus/i.test(model)) return "Opus";
  if (/claude-sonnet/i.test(model)) return "Sonnet";
  return model;
}

/**
 * Formats the `*Models: ...*` attribution line shown under the review heading.
 * @param {ModelOutcome[]} outcomes
 * @returns {string}
 */
export function formatModelsLine(outcomes) {
  const succeeded = outcomes.filter((o) => o.ok).map((o) => o.model);
  const failed = outcomes.filter((o) => !o.ok).map((o) => `${o.model} unavailable`);
  const parts = [];
  if (succeeded.length > 0) parts.push(succeeded.join(", "));
  if (failed.length > 0) parts.push(`(${failed.join("; ")})`);
  return parts.length > 0 ? `*Models: ${parts.join(" ")}*` : "";
}

/**
 * Combines parsed answers from one or more models into a single `Answer`, deduplicating
 * nearby findings on the same `(path, side)` and tagging each finding with its source model(s).
 * @param {ModelOutcome[]} outcomes
 * @returns {{ ok: true, answer: Answer, modelsLine: string } | { ok: false, reason: string, modelsLine: string }}
 */
export function mergeOutcomes(outcomes) {
  const modelsLine = formatModelsLine(outcomes);
  const good = /** @type {Array<{ model: string, ok: true, answer: Answer }>} */ (outcomes.filter((o) => o.ok));
  if (good.length === 0) {
    const reasons = outcomes
      .filter((o) => !o.ok)
      .map((o) => `${o.model}: ${o.reason}`)
      .join(" | ");
    return { ok: false, reason: reasons || "No models produced a review.", modelsLine };
  }
  if (good.length === 1) {
    return { ok: true, answer: good[0].answer, modelsLine };
  }

  /** @type {Record<"critical" | "suggestions" | "nits" | "checked", string>} */
  const summary = { critical: "None.", suggestions: "None.", nits: "None.", checked: "" };
  for (const key of SUMMARY_KEYS) {
    const entries = good
      .map(({ model, answer }) => ({ label: shortModelLabel(model), text: answer.summary[key].trim() }))
      .filter(({ text }) => text !== "" && text !== "None.");
    summary[key] = entries.length > 0 ? entries.map(({ label, text }) => `[${label}] ${text}`).join("\n\n") : "None.";
  }

  /** @type {Array<{ finding: Finding, labels: string[], bodies: Array<{ label: string, body: string }> }>} */
  const groups = [];
  for (const { model, answer } of good) {
    const label = shortModelLabel(model);
    for (const finding of answer.findings) {
      const existing = groups.find(
        (g) =>
          !g.labels.includes(label) &&
          g.finding.path === finding.path &&
          g.finding.side === finding.side &&
          Math.abs(g.finding.line - finding.line) <= MERGE_LINE_WINDOW,
      );
      if (existing) {
        existing.labels.push(label);
        existing.bodies.push({ label, body: finding.body });
        if (SEVERITY_RANK[finding.severity] < SEVERITY_RANK[existing.finding.severity]) {
          existing.finding = { ...existing.finding, severity: finding.severity };
        }
      } else {
        groups.push({ finding: { ...finding }, labels: [label], bodies: [{ label, body: finding.body }] });
      }
    }
  }

  const allLabelsCount = good.length;
  const findings = groups
    .map(({ finding, labels, bodies }) => {
      const tag = labels.length === allLabelsCount ? "[Both]" : `[${labels.join(" + ")}]`;
      const body =
        bodies.length === 1
          ? `${tag} ${bodies[0].body}`
          : `${tag} ${bodies.map(({ label, body: b }) => `**${label}:** ${b}`).join("\n\n")}`;
      return { ...finding, body };
    })
    .sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);

  return { ok: true, answer: { summary, findings }, modelsLine };
}

/**
 * CLI entry point: reads `MERGE_INPUT` JSON (`[{ model, responseFile, failureFile }]`) and writes
 * `RESPONSE_FILE`, `MODELS_LINE_FILE`, and (when all models failed) `FAILURE_FILE`.
 * @param {Record<string, string | undefined>} env
 */
export async function runCli(env) {
  const inputPath = env.MERGE_INPUT;
  const responseFile = env.RESPONSE_FILE;
  const failureFile = env.FAILURE_FILE;
  const modelsLineFile = env.MODELS_LINE_FILE;
  if (!inputPath || !responseFile || !failureFile || !modelsLineFile) {
    throw new Error("MERGE_INPUT, RESPONSE_FILE, FAILURE_FILE and MODELS_LINE_FILE are required");
  }
  /** @type {Array<{ model: string, responseFile: string, failureFile: string }>} */
  const specs = JSON.parse(await readFile(inputPath, "utf8"));
  /** @type {ModelOutcome[]} */
  const outcomes = [];
  for (const spec of specs) {
    let failure = "";
    try {
      failure = (await readFile(spec.failureFile, "utf8")).trim();
    } catch {
      // No failure file for this model.
    }
    if (failure) {
      outcomes.push({ model: spec.model, ok: false, reason: failure });
      continue;
    }
    let raw = "";
    try {
      raw = (await readFile(spec.responseFile, "utf8")).trim();
    } catch {
      outcomes.push({ model: spec.model, ok: false, reason: "The model's answer file could not be read." });
      continue;
    }
    if (!raw) {
      outcomes.push({ model: spec.model, ok: false, reason: "The model gave no answer." });
      continue;
    }
    const parsed = readAnswer(raw);
    if (!parsed.ok) {
      outcomes.push({ model: spec.model, ok: false, reason: `Answer could not be read: ${parsed.reason}.` });
      continue;
    }
    outcomes.push({ model: spec.model, ok: true, answer: parsed.answer });
  }

  const merged = mergeOutcomes(outcomes);
  await writeFile(modelsLineFile, merged.modelsLine);
  if (merged.ok) {
    await writeFile(responseFile, JSON.stringify(merged.answer));
  } else {
    await writeFile(failureFile, merged.reason);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  runCli(process.env).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
