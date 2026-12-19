// @ts-check
import { realpathSync } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const AGENT = "gemini-review";
// strict, not agy's default request-review, so init showing it proves the review's settings were read.
const LOCKED_PERMISSION_MODE = "strict";
const KNOWN_EVENTS = new Set(["init", "step_update", "result"]);
// `finish` is the step that hands back the answer in the shape `--json-schema` sets;
// `error_message` can appear when agy recovers from a transient error before finishing with SUCCESS.
const QUIET_STEP_TYPES = new Set(["user_input", "agent_response", "checkpoint", "finish", "error_message"]);

/**
 * The agent file agy runs the review as: only the `finish` tool, with the review prompt as its instructions.
 * `--json-schema` holds the answer to its schema through `finish`, and without the tool agy answers in free text,
 * whose strings can break JSON. agy gives an agent with no `tools` key a default set, so the list is written
 * explicitly; it still offers `manage_task`, and readStream fails a run with any other tool step.
 * @param {string} systemPrompt
 */
export const agentFile = (systemPrompt) =>
  [
    "---",
    `name: ${AGENT}`,
    "description: Reviews the pull request in the material it is given.",
    "tools: [finish]",
    "subagent: false",
    "mainAgent: true",
    "---",
    "",
    systemPrompt,
  ].join("\n");

/**
 * The material as the one stream-json message agy reads on stdin.
 * @param {string} material
 */
export const userMessage = (material) => `${JSON.stringify({ event: "user", message: { content: material } })}\n`;

/**
 * Writes agy's settings and the review's agent into `home`, a fresh directory, the stdin message into
 * `messageFile`, and the answer's schema, the one the API call sends, into `schemaFile` for `--json-schema`.
 * @param {{ home: string, systemFile: string, materialFile: string, messageFile: string, schemaFile: string }} paths
 */
export async function prepare({ home, systemFile, materialFile, messageFile, schemaFile }) {
  const settingsDir = join(home, ".gemini/antigravity-cli");
  const agentsDir = join(home, ".gemini/config/agents");
  await mkdir(settingsDir, { recursive: true });
  await mkdir(agentsDir, { recursive: true });
  const actionDir = dirname(fileURLToPath(import.meta.url));
  await copyFile(join(actionDir, "agy-settings.json"), join(settingsDir, "settings.json"));
  await writeFile(join(agentsDir, `${AGENT}.md`), agentFile(await readFile(systemFile, "utf8")));
  await writeFile(messageFile, userMessage(await readFile(materialFile, "utf8")));
  const requestBody = JSON.parse(await readFile(join(actionDir, "request-body.json"), "utf8"));
  await writeFile(schemaFile, JSON.stringify(requestBody.response_format.schema));
}

/** @param {unknown} value @returns {value is Record<string, any>} */
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

const SAFE_IDENT = /^[A-Za-z0-9_.:-]{1,64}$/;
const QUOTA_ERROR_PATTERN = /\bRESOURCE_EXHAUSTED\b|\b(?:individual|third-party|model)\s+quota\s+reached\b|\bquota\s+exhausted\b/i;
const RESET_DURATION_PATTERN = /\bResets in (\d+[dhms](?: ?\d+[dhms]){0,3})\b(?! ?\d)/i;
const MAX_RESET_DURATION_LENGTH = 24;
/** @param {unknown} value */
const safeIdent = (value) => {
  if (value == null) return "<none>";
  return typeof value === "string" && SAFE_IDENT.test(value) ? value : "<unexpected>";
};

/**
 * Extracts a bounded, sanitized reset duration token (for example `4m52s` or `151h25m37s`) from an error message.
 * Only digits, unit letters (`d`/`h`/`m`/`s`), and single spaces are accepted.
 * @param {unknown} text
 * @returns {string | undefined}
 */
function extractResetDuration(text) {
  if (typeof text !== "string") return undefined;
  const match = RESET_DURATION_PATTERN.exec(text);
  if (!match) return undefined;
  const duration = match[1].toLowerCase();
  return duration.length <= MAX_RESET_DURATION_LENGTH ? duration : undefined;
}

/**
 * Returns the last structured `AGY_ERROR: {...}` JSON object written by agy to stderr, if any.
 * @param {string | undefined} stderr
 * @returns {Record<string, any> | undefined}
 */
function parseLastAgyError(stderr) {
  if (typeof stderr !== "string" || stderr === "") return undefined;
  /** @type {Record<string, any> | undefined} */
  let last;
  for (const rawLine of stderr.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("AGY_ERROR:")) continue;
    try {
      const parsed = JSON.parse(line.slice("AGY_ERROR:".length).trim());
      if (isRecord(parsed)) last = parsed;
    } catch {
      // Ignore malformed AGY_ERROR lines.
    }
  }
  return last;
}

/**
 * Returns a canned quota-exhausted notice when agy failed with RESOURCE_EXHAUSTED / HTTP 429
 * (either in stderr's last `AGY_ERROR` JSON object or in `result.error`), without quoting raw text.
 * @param {Record<string, any> | undefined} result
 * @param {string | undefined} stderr
 * @returns {string | undefined}
 */
function quotaFailureReason(result, stderr) {
  const agyError = parseLastAgyError(stderr);
  const agyErrorIsQuota =
    agyError != null &&
    (agyError.status === "RESOURCE_EXHAUSTED" ||
      (agyError.error_code === 429 && (agyError.code_kind === "http" || agyError.code_kind == null)) ||
      (agyError.error_code === 8 && agyError.code_kind === "grpc"));
  const resultErrorText = isRecord(result) && typeof result.error === "string" ? result.error : undefined;
  const resultErrorIsQuota = resultErrorText != null && QUOTA_ERROR_PATTERN.test(resultErrorText);
  if (!agyErrorIsQuota && !resultErrorIsQuota) return undefined;
  const resetIn =
    (agyErrorIsQuota ? extractResetDuration(agyError.short_error) : undefined) ??
    extractResetDuration(resultErrorText);
  return resetIn
    ? `agy hit its quota limit (resets in ${resetIn}); the job log has its errors.`
    : "agy hit its quota limit; the job log has its errors.";
}

/** @param {Record<string, any>} step */
const hasUnexpectedToolName = (step) =>
  step.tool_name != null &&
  step.tool_name !== "" &&
  !(step.step_type === "finish" && step.tool_name === "finish");

/**
 * Formats a safe, bounded diagnostic summary of a rejected `step_update` event for the job log.
 * Never quotes model text, tool arguments, tool outputs, or raw payloads.
 * @param {Record<string, any>} event
 * @param {Record<string, any> | undefined} result
 * @param {number} exitStatus
 */
function describeRejectedStep(event, result, exitStatus) {
  const step = event.step_update;
  if (!isRecord(step)) {
    return `agy rejected step: step_update=<non-object> result_status=${safeIdent(result?.status)} exit_status=${exitStatus}`;
  }
  const parts = [
    `step_type=${safeIdent(step.step_type)}`,
    ...(step.tool_name != null && step.tool_name !== "" ? [`tool_name=${safeIdent(step.tool_name)}`] : []),
    ...(step.state != null && step.state !== "" ? [`state=${safeIdent(step.state)}`] : []),
    ...(step.subagent_info != null ? ["subagent=true"] : []),
    `result_status=${safeIdent(result?.status)}`,
    `exit_status=${exitStatus}`,
  ];
  return `agy rejected step: ${parts.join(" ")}`;
}

/**
 * Checks agy's stream-json output and takes the answer from it: `structured_output`, the answer `finish` held to
 * the schema, as JSON. A failure reason is the action's own text and never quotes the stream, so nothing the
 * model wrote reaches it. `init.tools` lists every tool agy has, not the agent's, so a tool call shows only in the
 * steps: a tool or subagent step fails the run immediately, any other step outside `QUIET_STEP_TYPES` fails a
 * successful run (while letting a non-SUCCESS result report its own status), and any unknown event fails the run.
 * @param {string} stream agy's stdout, one JSON event per line
 * @param {number} exitStatus agy's exit status
 * @param {{ onDiagnostic?: (line: string) => void, stderr?: string }} [options]
 * @returns {{ ok: true, response: string } | { ok: false, reason: string }}
 */
export function readStream(stream, exitStatus, options = {}) {
  const { onDiagnostic, stderr } = options;
  /** @type {Record<string, any>[]} */
  const events = [];
  for (const line of stream.split("\n")) {
    if (line.trim() === "") continue;
    /** @type {unknown} */
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      event = undefined;
    }
    if (!isRecord(event)) {
      return { ok: false, reason: "agy wrote a line that isn't a JSON event, so nothing it said is posted; the job log has its errors." };
    }
    events.push(event);
  }
  const inits = events.filter((event) => event.event === "init");
  const init = inits[0]?.init;
  const result = events.findLast((event) => event.event === "result")?.result;

  if (!isRecord(init)) {
    if (isRecord(result) && typeof result.error === "string" && /authentication/i.test(result.error)) {
      return { ok: false, reason: "agy isn't signed in on this runner: the maintainer signs it in again from the runner's desktop." };
    }
    if (!isRecord(result) || result.status === "ERROR") {
      const quotaReason = quotaFailureReason(result, stderr);
      if (quotaReason) return { ok: false, reason: quotaReason };
    }
    return { ok: false, reason: `agy stopped before it started a session (exit status ${exitStatus}); the job log has its errors.` };
  }
  if (inits.length !== 1 || init.permission_mode !== LOCKED_PERMISSION_MODE || init.agent !== AGENT) {
    return { ok: false, reason: "agy didn't start with the review's lockdown (its own agent and settings), so nothing it said is posted." };
  }
  const unknownEvent = events.find((event) => !KNOWN_EVENTS.has(event.event));
  if (unknownEvent) {
    onDiagnostic?.(`agy rejected unknown event: event=${safeIdent(unknownEvent.event)} result_status=${safeIdent(result?.status)} exit_status=${exitStatus}`);
    return { ok: false, reason: "agy wrote an event the review doesn't know, so nothing it said is posted." };
  }
  const toolOrSubagentStep = events.find(
    (event) => event.event === "step_update" && isRecord(event.step_update) &&
      (event.step_update.step_type === "tool" || hasUnexpectedToolName(event.step_update) || event.step_update.subagent_info != null),
  );
  if (toolOrSubagentStep) {
    onDiagnostic?.(describeRejectedStep(toolOrSubagentStep, result, exitStatus));
    return { ok: false, reason: "agy took a step beyond answering, such as a tool call, so nothing it said is posted." };
  }
  const otherUnknownStep = events.find(
    (event) => event.event === "step_update" &&
      (!isRecord(event.step_update) || !QUIET_STEP_TYPES.has(event.step_update.step_type)),
  );
  if (!isRecord(result)) {
    if (otherUnknownStep) onDiagnostic?.(describeRejectedStep(otherUnknownStep, result, exitStatus));
    const quotaReason = quotaFailureReason(undefined, stderr);
    if (quotaReason) return { ok: false, reason: quotaReason };
    return { ok: false, reason: `agy ended without a result (exit status ${exitStatus}); the job log has its errors.` };
  }
  if (result.status !== "SUCCESS") {
    if (otherUnknownStep) onDiagnostic?.(describeRejectedStep(otherUnknownStep, result, exitStatus));
    if (result.status === "ERROR") {
      const quotaReason = quotaFailureReason(result, stderr);
      if (quotaReason) return { ok: false, reason: quotaReason };
    }
    const status = typeof result.status === "string" && /^[A-Z_]{1,20}$/.test(result.status) ? result.status : "unknown";
    return { ok: false, reason: `agy's run ended with status ${status}; the job log has its errors.` };
  }
  if (otherUnknownStep) {
    onDiagnostic?.(describeRejectedStep(otherUnknownStep, result, exitStatus));
    return { ok: false, reason: "agy took a step beyond answering, such as a tool call, so nothing it said is posted." };
  }
  if (exitStatus !== 0) return { ok: false, reason: `agy exited with status ${exitStatus} after its result; the job log has its errors.` };
  if (!isRecord(result.structured_output)) {
    return { ok: false, reason: "agy answered without its finish step, so the answer isn't held to the schema." };
  }
  return { ok: true, response: JSON.stringify(result.structured_output) };
}

/**
 * Reads the stream file and writes either the answer to `responseFile` or the failure reason to `failureFile`.
 * @param {{ streamFile: string, exitStatus: number, responseFile: string, failureFile: string, model?: string, stderrFile?: string }} input
 * @returns {Promise<boolean>} whether there is an answer
 */
export async function read({ streamFile, exitStatus, responseFile, failureFile, model, stderrFile }) {
  const prefix = model ? `[${safeIdent(model)}] ` : "";
  let stderr = "";
  if (stderrFile) {
    try {
      stderr = await readFile(stderrFile, "utf8");
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error)?.code !== "ENOENT") throw error;
    }
  }
  const outcome = readStream(await readFile(streamFile, "utf8"), exitStatus, {
    onDiagnostic: (line) => console.error(`${prefix}${line}`),
    stderr,
  });
  if (outcome.ok) await writeFile(responseFile, outcome.response);
  else await writeFile(failureFile, outcome.reason);
  return outcome.ok;
}

/** @param {string} name */
function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/** @param {string} text */
function exitStatus(text) {
  if (!/^\d+$/.test(text)) throw new Error(`AGY_EXIT_STATUS is not an exit status: '${text}'`);
  return Number(text);
}

async function main() {
  const command = process.argv[2];
  if (command === "prepare") {
    await prepare({
      home: required("AGY_HOME"),
      systemFile: required("SYSTEM_FILE"),
      materialFile: required("MATERIAL_FILE"),
      messageFile: required("MESSAGE_FILE"),
      schemaFile: required("SCHEMA_FILE"),
    });
  } else if (command === "read") {
    const ok = await read({
      streamFile: required("STREAM_FILE"),
      exitStatus: exitStatus(required("AGY_EXIT_STATUS")),
      responseFile: required("RESPONSE_FILE"),
      failureFile: required("FAILURE_FILE"),
      model: process.env.AGY_MODEL,
      stderrFile: process.env.STDERR_FILE,
    });
    process.exitCode = ok ? 0 : 1;
  } else {
    throw new Error(`unknown command '${command}': use prepare or read`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((error) => {
    console.log(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
