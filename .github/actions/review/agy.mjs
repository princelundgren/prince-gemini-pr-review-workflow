// @ts-check
import { realpathSync } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const AGENT = "gemini-review";
// strict, not agy's default request-review, so init showing it proves the review's settings were read.
const LOCKED_PERMISSION_MODE = "strict";
const KNOWN_EVENTS = new Set(["init", "step_update", "result"]);
// `finish` is the step that hands back the answer in the shape `--json-schema` sets.
const QUIET_STEP_TYPES = new Set(["user_input", "agent_response", "checkpoint", "finish"]);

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

/**
 * Checks agy's stream-json output and takes the answer from it: `structured_output`, the answer `finish` held to
 * the schema, as JSON. A failure reason is the action's own text and never quotes the stream, so nothing the
 * model wrote reaches it. `init.tools` lists every tool agy has, not the agent's, so a tool call shows only in the
 * steps: any step but a prompt, an answer, a checkpoint or the finish that returns the answer fails the run, as
 * does any event but init, step_update and result.
 * @param {string} stream agy's stdout, one JSON event per line
 * @param {number} exitStatus agy's exit status
 * @returns {{ ok: true, response: string } | { ok: false, reason: string }}
 */
export function readStream(stream, exitStatus) {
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
    return { ok: false, reason: `agy stopped before it started a session (exit status ${exitStatus}); the job log has its errors.` };
  }
  if (inits.length !== 1 || init.permission_mode !== LOCKED_PERMISSION_MODE || init.agent !== AGENT) {
    return { ok: false, reason: "agy didn't start with the review's lockdown (its own agent and settings), so nothing it said is posted." };
  }
  if (events.some((event) => !KNOWN_EVENTS.has(event.event))) {
    return { ok: false, reason: "agy wrote an event the review doesn't know, so nothing it said is posted." };
  }
  const actedBeyondText = events.some(
    (event) => event.event === "step_update" &&
      (!isRecord(event.step_update) || !QUIET_STEP_TYPES.has(event.step_update.step_type) || event.step_update.subagent_info != null),
  );
  if (actedBeyondText) return { ok: false, reason: "agy took a step beyond answering, such as a tool call, so nothing it said is posted." };
  if (!isRecord(result)) return { ok: false, reason: `agy ended without a result (exit status ${exitStatus}); the job log has its errors.` };
  if (result.status !== "SUCCESS") {
    const status = typeof result.status === "string" && /^[A-Z_]{1,20}$/.test(result.status) ? result.status : "unknown";
    return { ok: false, reason: `agy's run ended with status ${status}; the job log has its errors.` };
  }
  if (exitStatus !== 0) return { ok: false, reason: `agy exited with status ${exitStatus} after its result; the job log has its errors.` };
  if (!isRecord(result.structured_output)) {
    return { ok: false, reason: "agy answered without its finish step, so the answer isn't held to the schema." };
  }
  return { ok: true, response: JSON.stringify(result.structured_output) };
}

/**
 * Reads the stream file and writes either the answer to `responseFile` or the failure reason to `failureFile`.
 * @param {{ streamFile: string, exitStatus: number, responseFile: string, failureFile: string }} input
 * @returns {Promise<boolean>} whether there is an answer
 */
export async function read({ streamFile, exitStatus, responseFile, failureFile }) {
  const outcome = readStream(await readFile(streamFile, "utf8"), exitStatus);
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
