// clipboard.ts tests: the argv contract with pi.exec only. A fake host records
// every call, so no clipboard tool has to exist and nothing reaches the
// system clipboard.

import assert from "node:assert/strict";
import test from "node:test";

import type { ClipboardHost } from "./clipboard.ts";
import { copyToClipboard } from "./clipboard.ts";

type Call = { command: string; args: string[] };

/**
 * Fake host driven by a queue of exit codes. `codes` is consumed in call
 * order, so a test spells out the exact sequence: which probes, then execs.
 */
function fakeHost(codes: number[]): ClipboardHost & { calls: Call[] } {
	const calls: Call[] = [];
	return {
		calls,
		exec(command: string, args: string[]) {
			calls.push({ command, args });
			const code = codes.shift() ?? 0;
			return Promise.resolve({ stdout: "", stderr: "", code, killed: false, truncated: false });
		},
	};
}

const XCLIP_SCRIPT = 'printf %s "$1" | xclip -selection clipboard';
const PBCOPY_SCRIPT = 'printf %s "$1" | pbcopy';

test("text reaches the reader byte for byte, never through the script string", async () => {
	const text = "$(id) `id` 'quoted' \"double\"\nsecond line\nthird\\slash";
	const host = fakeHost([0, 0]);

	assert.equal(await copyToClipboard(host, text), true);

	const bash = host.calls.find((call) => call.command === "bash");
	assert.ok(bash, "expected a bash exec");
	assert.deepEqual(bash.args.slice(0, 3), ["-c", XCLIP_SCRIPT, "bash"]);
	assert.equal(bash.args.length, 4, "the text must be its own argv element");
	assert.equal(bash.args[3], text);
	// The script is a constant: nothing from the text may leak into it.
	assert.ok(!bash.args[1].includes("second line"));
	assert.ok(!bash.args[1].includes("$(id)"));
});

test("a failing xclip falls through to pbcopy with the same text", async () => {
	const text = "fallback\ntext";
	const host = fakeHost([0, 1, 0, 0]);

	assert.equal(await copyToClipboard(host, text), true);

	const bashCalls = host.calls.filter((call) => call.command === "bash");
	assert.equal(bashCalls.length, 2, "one attempt per installed reader");
	assert.deepEqual(bashCalls[0].args.slice(1, 3), [XCLIP_SCRIPT, "bash"]);
	assert.deepEqual(bashCalls[1].args.slice(1, 3), [PBCOPY_SCRIPT, "bash"]);
	assert.equal(bashCalls[0].args[3], text);
	assert.equal(bashCalls[1].args[3], text);
});

test("no reader on PATH means no bash and a false result", async () => {
	const host = fakeHost([1, 1]);

	assert.equal(await copyToClipboard(host, "unused"), false);

	assert.deepEqual(
		host.calls.map((call) => call.command),
		["which", "which"],
	);
});

test("an empty string is still delivered as one (empty) argv element", async () => {
	const host = fakeHost([0, 0]);

	assert.equal(await copyToClipboard(host, ""), true);

	const bash = host.calls.find((call) => call.command === "bash");
	assert.ok(bash);
	assert.equal(bash.args.length, 4);
	assert.equal(bash.args[3], "");
});
