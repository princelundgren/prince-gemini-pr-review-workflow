import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import { AGENT, agentFile, prepare, read, readStream, userMessage } from "../.github/actions/review/agy.mjs";

const init = { event: "init", conversation_id: "c", init: { cwd: "/w", tools: ["run_command", "read_file"], permission_mode: "strict", agent: AGENT } };
const answer = { event: "step_update", step_update: { step_index: 2, state: "DONE", step_type: "agent_response", text_delta: "{}" } };
const success = { event: "result", result: { status: "SUCCESS", response: '{"summary":{}}\n', structured_output: { summary: {} } } };
/** @param {object[]} events */
const stream = (...events) => events.map((event) => JSON.stringify(event)).join("\n") + "\n";

test("readStream takes the response from a locked-down run with no tool step", () => {
  assert.deepEqual(readStream(stream(init, answer, success), 0), { ok: true, response: '{"summary":{}}' });
});

test("readStream ignores the tools init lists, which are agy's whole registry", () => {
  const withMany = { ...init, init: { ...init.init, tools: Array.from({ length: 60 }, (_, i) => `tool_${i}`) } };
  assert.equal(readStream(stream(withMany, success), 0).ok, true);
});

for (const [name, change] of /** @type {const} */ ([
  ["agy's default permission mode", { permission_mode: "request-review" }],
  ["another permission mode", { permission_mode: "always-proceed" }],
  ["another agent", { agent: "default" }],
  ["no agent", { agent: undefined }],
])) {
  test(`readStream refuses a run that started with ${name}`, () => {
    const outcome = readStream(stream({ ...init, init: { ...init.init, ...change } }, success), 0);
    assert.equal(outcome.ok, false);
    assert.match(/** @type {{ reason: string }} */ (outcome).reason, /lockdown/);
  });
}

test("readStream refuses a run with a tool step, even one that succeeded", () => {
  const tool = { event: "step_update", step_update: { step_type: "tool", tool_name: "run_command", state: "DONE", tool_info: { output: "secret" } } };
  /** @type {string[]} */
  const diagnostics = [];
  const outcome = readStream(stream(init, tool, success), 0, { onDiagnostic: (line) => diagnostics.push(line) });
  assert.deepEqual(outcome, { ok: false, reason: "agy took a step beyond answering, such as a tool call, so nothing it said is posted." });
  assert.deepEqual(diagnostics, ["agy rejected step: step_type=tool tool_name=run_command state=DONE result_status=SUCCESS exit_status=0"]);
  assert.doesNotMatch(diagnostics[0], /secret/);
});

test("readStream still reports a tool call when the run then ends in ERROR", () => {
  const tool = { event: "step_update", step_update: { step_type: "tool", tool_name: "manage_task" } };
  const failed = { event: "result", result: { status: "ERROR", error: "denied" } };
  /** @type {string[]} */
  const diagnostics = [];
  const outcome = readStream(stream(init, tool, failed), 1, { onDiagnostic: (line) => diagnostics.push(line) });
  assert.deepEqual(outcome, { ok: false, reason: "agy took a step beyond answering, such as a tool call, so nothing it said is posted." });
  assert.deepEqual(diagnostics, ["agy rejected step: step_type=tool tool_name=manage_task result_status=ERROR exit_status=1"]);
});

test("readStream reports the result status, not a tool call, when a non-tool unknown step accompanies ERROR", () => {
  const errStep = { event: "step_update", step_update: { step_type: "error", state: "FAILED" } };
  const failed = { event: "result", result: { status: "ERROR", error: "RESOURCE_EXHAUSTED" } };
  /** @type {string[]} */
  const diagnostics = [];
  const outcome = readStream(stream(init, errStep, failed), 1, { onDiagnostic: (line) => diagnostics.push(line) });
  assert.deepEqual(outcome, { ok: false, reason: "agy's run ended with status ERROR; the job log has its errors." });
  assert.deepEqual(diagnostics, ["agy rejected step: step_type=error state=FAILED result_status=ERROR exit_status=1"]);
});

test("readStream reports missing result, not a tool call, when a non-tool unknown step has no result", () => {
  const errStep = { event: "step_update", step_update: { step_type: "error" } };
  /** @type {string[]} */
  const diagnostics = [];
  const outcome = readStream(stream(init, errStep), 1, { onDiagnostic: (line) => diagnostics.push(line) });
  assert.deepEqual(outcome, { ok: false, reason: "agy ended without a result (exit status 1); the job log has its errors." });
  assert.deepEqual(diagnostics, ["agy rejected step: step_type=error result_status=<none> exit_status=1"]);
});

test("readStream refuses a step type it doesn't know on a successful run", () => {
  const browser = { event: "step_update", step_update: { step_type: "browser" } };
  /** @type {string[]} */
  const diagnostics = [];
  const outcome = readStream(stream(init, browser, success), 0, { onDiagnostic: (line) => diagnostics.push(line) });
  assert.deepEqual(outcome, { ok: false, reason: "agy took a step beyond answering, such as a tool call, so nothing it said is posted." });
  assert.deepEqual(diagnostics, ["agy rejected step: step_type=browser result_status=SUCCESS exit_status=0"]);
});

test("readStream sanitizes unexpected characters in diagnostic fields", () => {
  const bad = { event: "step_update", step_update: { step_type: "tool", tool_name: "bad name\nsecret", state: "ok\x1b[31m" } };
  /** @type {string[]} */
  const diagnostics = [];
  readStream(stream(init, bad, success), 0, { onDiagnostic: (line) => diagnostics.push(line) });
  assert.deepEqual(diagnostics, ["agy rejected step: step_type=tool tool_name=<unexpected> state=<unexpected> result_status=SUCCESS exit_status=0"]);
});

test("readStream rejects an unexpected tool_name even on a non-tool step", () => {
  for (const [step_update, endEvent, code, expectedStatus] of /** @type {const} */ ([
    [{ step_type: "agent_response", tool_name: "run_command" }, success, 0, "SUCCESS"],
    [{ step_type: "finish", tool_name: "run_command" }, success, 0, "SUCCESS"],
    [{ step_type: "error_message", tool_name: "run_command" }, success, 0, "SUCCESS"],
    [{ step_type: "error", tool_name: "manage_task" }, { event: "result", result: { status: "ERROR" } }, 1, "ERROR"],
  ])) {
    /** @type {string[]} */
    const diagnostics = [];
    const outcome = readStream(stream(init, { event: "step_update", step_update }, endEvent), code, {
      onDiagnostic: (line) => diagnostics.push(line),
    });
    assert.deepEqual(outcome, { ok: false, reason: "agy took a step beyond answering, such as a tool call, so nothing it said is posted." });
    assert.deepEqual(diagnostics, [
      `agy rejected step: step_type=${step_update.step_type} tool_name=${step_update.tool_name} result_status=${expectedStatus} exit_status=${code}`,
    ]);
  }
});

test("readStream accepts the prompt, answer, checkpoint, finish and recovered error_message steps", () => {
  const steps = [
    { step_type: "user_input", tool_name: "" },
    { step_type: "agent_response", tool_name: "" },
    { step_type: "checkpoint" },
    { step_type: "error_message", state: "DONE" },
    { step_type: "finish", tool_name: "finish" },
  ].map((step_update) => ({ event: "step_update", step_update }));
  /** @type {string[]} */
  const diagnostics = [];
  assert.deepEqual(readStream(stream(init, ...steps, success), 0, { onDiagnostic: (line) => diagnostics.push(line) }), {
    ok: true,
    response: '{"summary":{}}',
  });
  assert.deepEqual(diagnostics, []);
});

test("readStream still reports ERROR when error_message accompanies a failed result", () => {
  const errMsg = { event: "step_update", step_update: { step_type: "error_message", state: "DONE" } };
  const failed = { event: "result", result: { status: "ERROR", error: "transient" } };
  /** @type {string[]} */
  const diagnostics = [];
  assert.deepEqual(readStream(stream(init, errMsg, failed), 1, { onDiagnostic: (line) => diagnostics.push(line) }), {
    ok: false,
    reason: "agy's run ended with status ERROR; the job log has its errors.",
  });
  assert.deepEqual(diagnostics, []);
});

test("readStream refuses a run that started a subagent", () => {
  const subagent = { event: "step_update", step_update: { step_type: "agent_response", subagent_info: { subagents: ["secret-agent"] } } };
  /** @type {string[]} */
  const diagnostics = [];
  assert.equal(readStream(stream(init, subagent, success), 0, { onDiagnostic: (line) => diagnostics.push(line) }).ok, false);
  assert.deepEqual(diagnostics, ["agy rejected step: step_type=agent_response subagent=true result_status=SUCCESS exit_status=0"]);
  assert.doesNotMatch(diagnostics[0], /secret-agent/);
});

test("readStream logs non-object step_update diagnostics and refuses the run", () => {
  const malformed = { event: "step_update", step_update: null };
  /** @type {string[]} */
  const diagnostics = [];
  const outcome = readStream(stream(init, malformed, success), 0, { onDiagnostic: (line) => diagnostics.push(line) });
  assert.deepEqual(outcome, { ok: false, reason: "agy took a step beyond answering, such as a tool call, so nothing it said is posted." });
  assert.deepEqual(diagnostics, ["agy rejected step: step_update=<non-object> result_status=SUCCESS exit_status=0"]);
});

test("readStream says agy needs signing in when the only event is an authentication error", () => {
  const failed = { event: "result", result: { status: "ERROR", error: "authentication failed or timed out" } };
  const outcome = readStream(stream(failed), 1);
  assert.equal(outcome.ok, false);
  assert.match(/** @type {{ reason: string }} */ (outcome).reason, /isn't signed in/);
});

test("readStream names the exit status when agy stops before its session", () => {
  assert.deepEqual(readStream("", 2), { ok: false, reason: "agy stopped before it started a session (exit status 2); the job log has its errors." });
});

test("readStream names a status agy reports, and nothing else from the result", () => {
  const ended = { event: "result", result: { status: "ERROR", error: "quota", response: "model text" } };
  const outcome = readStream(stream(init, ended), 1);
  assert.deepEqual(outcome, { ok: false, reason: "agy's run ended with status ERROR; the job log has its errors." });
});

test("readStream doesn't quote a status that isn't one of agy's", () => {
  const ended = { event: "result", result: { status: "<img src=x>" } };
  const outcome = /** @type {{ reason: string }} */ (readStream(stream(init, ended), 1));
  assert.match(outcome.reason, /status unknown/);
});

test("readStream refuses a second init event, whatever it says", () => {
  assert.equal(readStream(stream(init, init, success), 0).ok, false);
});

test("readStream tolerates a null subagent_info", () => {
  const step = { event: "step_update", step_update: { step_type: "agent_response", subagent_info: null } };
  assert.equal(readStream(stream(init, step, success), 0).ok, true);
});

test("readStream refuses a successful result when agy then exits non-zero", () => {
  assert.deepEqual(readStream(stream(init, success), 137), { ok: false, reason: "agy exited with status 137 after its result; the job log has its errors." });
});

test("readStream refuses a line of JSON that isn't an event object", () => {
  assert.equal(readStream(stream(init, success) + "null\n", 0).ok, false);
});

test("readStream refuses a run with no result", () => {
  assert.equal(readStream(stream(init, answer), 0).ok, false);
});

test("readStream refuses output that isn't JSON lines, without quoting it", () => {
  const outcome = readStream(`${JSON.stringify(init)}\nnot json from the model\n${JSON.stringify(success)}\n`, 0);
  assert.deepEqual(outcome, { ok: false, reason: "agy wrote a line that isn't a JSON event, so nothing it said is posted; the job log has its errors." });
});

test("readStream refuses an event it doesn't know", () => {
  /** @type {string[]} */
  const diagnostics = [];
  const outcome = readStream(stream(init, { event: "tool_call", name: "run_command" }, success), 0, { onDiagnostic: (line) => diagnostics.push(line) });
  assert.deepEqual(outcome, { ok: false, reason: "agy wrote an event the review doesn't know, so nothing it said is posted." });
  assert.deepEqual(diagnostics, ["agy rejected unknown event: event=tool_call result_status=SUCCESS exit_status=0"]);
});

test("readStream refuses a successful result with only a free-text response", () => {
  const freeText = { event: "result", result: { status: "SUCCESS", response: '{"summary":{}}' } };
  assert.deepEqual(readStream(stream(init, freeText), 0), {
    ok: false,
    reason: "agy answered without its finish step, so the answer isn't held to the schema.",
  });
});

test("agentFile gives the agent only the finish tool and the prompt as its body", () => {
  const file = agentFile("## Role\n\nReview.");
  assert.match(file, /^---\nname: gemini-review\n/);
  assert.match(file, /\ntools: \[finish\]\n/);
  assert.ok(file.endsWith("---\n\n## Role\n\nReview."));
});

test("userMessage is one line of stream-json, whatever the material holds", () => {
  const line = userMessage("a\nb \"c\"");
  assert.equal(line.split("\n").length, 2);
  assert.deepEqual(JSON.parse(line), { event: "user", message: { content: "a\nb \"c\"" } });
});

/** @type {string} */ let dir;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "agy-test-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

test("prepare writes the settings, the agent, the message and the API call's answer schema", async () => {
  await writeFile(join(dir, "system.md"), "## Role");
  await writeFile(join(dir, "material.md"), "=== diff ===");
  const home = join(dir, "home");
  const schemaFile = join(dir, "answer-schema.json");
  await prepare({ home, systemFile: join(dir, "system.md"), materialFile: join(dir, "material.md"), messageFile: join(dir, "message.jsonl"), schemaFile });
  const settings = JSON.parse(await readFile(join(home, ".gemini/antigravity-cli/settings.json"), "utf8"));
  assert.equal(settings.toolPermission, "strict");
  assert.equal(settings.agentMode, "");
  assert.equal(settings.allowNonWorkspaceAccess, false);
  assert.ok(settings.permissions.deny.includes("command(*)"));
  assert.equal(await readFile(join(home, ".gemini/config/agents/gemini-review.md"), "utf8"), agentFile("## Role"));
  assert.equal(await readFile(join(dir, "message.jsonl"), "utf8"), userMessage("=== diff ==="));
  const requestBody = JSON.parse(await readFile(new URL("../.github/actions/review/request-body.json", import.meta.url), "utf8"));
  assert.deepEqual(JSON.parse(await readFile(schemaFile, "utf8")), requestBody.response_format.schema);
});

test("read writes the answer, or only the reason and logs diagnostics to stderr", async () => {
  const paths = { streamFile: join(dir, "s"), responseFile: join(dir, "r"), failureFile: join(dir, "f") };
  await writeFile(paths.streamFile, stream(init, success));
  assert.equal(await read({ ...paths, exitStatus: 0 }), true);
  assert.equal(await readFile(paths.responseFile, "utf8"), '{"summary":{}}');

  await rm(paths.responseFile);
  await writeFile(paths.streamFile, "");
  assert.equal(await read({ ...paths, exitStatus: 3 }), false);
  await assert.rejects(readFile(paths.responseFile));
  assert.match(await readFile(paths.failureFile, "utf8"), /exit status 3/);

  const tool = { event: "step_update", step_update: { step_type: "tool", tool_name: "manage_task" } };
  await writeFile(paths.streamFile, stream(init, tool, success));
  /** @type {string[]} */
  const logged = [];
  const origError = console.error;
  console.error = (...args) => logged.push(args.join(" "));
  try {
    assert.equal(await read({ ...paths, exitStatus: 0, model: "gemini-4-neon-high" }), false);
  } finally {
    console.error = origError;
  }
  assert.deepEqual(logged, ["[gemini-4-neon-high] agy rejected step: step_type=tool tool_name=manage_task result_status=SUCCESS exit_status=0"]);
  const failure = await readFile(paths.failureFile, "utf8");
  assert.equal(failure, "agy took a step beyond answering, such as a tool call, so nothing it said is posted.");
  assert.doesNotMatch(failure, /manage_task/);
});
