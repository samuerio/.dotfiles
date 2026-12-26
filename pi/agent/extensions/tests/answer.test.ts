// Answer outcome tests: the extraction loader resolves one of three states, and
// a worker failure must reach the user as an error notice instead of the
// "Cancelled" an Esc produces. Only the /answer command handler is exercised;
// the worker registry is faked at the `complete()` seam, which is exactly what
// workerComplete wraps in lib/worker.ts.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";

type Notice = { message: string; level: string };
type SentMessage = { customType: string; content: string };

type Outcome = {
    notices: Notice[];
    sent: SentMessage[];
};

/** Project modes.json binding, so the real global modes.json is never read. */
const MODES = {
    currentMode: "work",
    modes: { work: { roles: { subagents: { provider: "p", modelId: "m" } } } },
};

const assistantMessage = (text: string, stopReason: string) => ({
    role: "assistant",
    content: [{ type: "text", text }],
    api: "fake",
    provider: "p",
    model: "m",
    usage: {},
    stopReason,
    timestamp: 1,
});

/**
 * Drive the /answer handler once with a fake registry whose complete() is the
 * given outcome. BorderedLoader and the Q&A component are constructed for real,
 * so the global theme must be initialised first: BorderedLoader's keyHint()
 * reads the theme singleton, not the theme passed to the factory.
 */
async function runAnswer(complete: () => Promise<unknown>): Promise<Outcome> {
    initTheme();

    const root = mkdtempSync(join(tmpdir(), "answer-test-"));
    const notices: Notice[] = [];
    const sent: SentMessage[] = [];
    try {
        mkdirSync(join(root, ".pi"), { recursive: true });
        writeFileSync(join(root, ".pi", "modes.json"), `${JSON.stringify(MODES)}\n`);

        const model = { provider: "p", id: "m", baseUrl: "https://example.invalid" };
        let customCalls = 0;
        const ui = {
            notify(message: string, level: string) {
                notices.push({ message, level });
            },
            /**
             * Mirrors pi's non-overlay showExtensionCustom: the factory mounts a
             * component, done() settles the promise, and the component is
             * disposed afterwards. Disposing matters here because Loader starts
             * an 80ms spinner interval that only dispose() clears, and a leaked
             * interval keeps the test process alive.
             *
             * The second call is the Q&A stage; the test answers it immediately
             * so the assertions see the whole chain reach sendMessage. The stage
             * under test is the extraction outcome above it, which stays real.
             */
            custom(
                factory: (
                    tui: unknown,
                    theme: unknown,
                    kb: unknown,
                    done: (value: unknown) => void,
                ) => { dispose?: () => void } | undefined,
            ) {
                customCalls += 1;
                const stage = customCalls;
                return new Promise((resolve) => {
                    let component: { dispose?: () => void } | undefined;
                    const done = (value: unknown) => {
                        resolve(value);
                        component?.dispose?.();
                    };
                    component = factory(
                        { requestRender() {} },
                        { fg: (_color: string, text: string) => text },
                        { getKeys: () => [] },
                        done,
                    );
                    if (stage > 1) done({ kind: "submit", text: "A: 42" });
                });
            },
        };

        const ctx: any = {
            mode: "tui",
            hasUI: true,
            cwd: root,
            modelRegistry: {
                find: () => model,
                hasConfiguredAuth: () => true,
                complete,
            },
            sessionManager: {
                getBranch: () => [
                    {
                        type: "message",
                        id: "m1",
                        message: assistantMessage("Which database should we use?", "stop"),
                    },
                ],
                getSessionId: () => "session-1",
                getSessionFile: () => join(root, "session.jsonl"),
            },
            ui,
        };

        const commands = new Map<string, any>();
        const pi: any = {
            on() {},
            registerCommand(name: string, definition: any) {
                commands.set(name, definition);
            },
            registerShortcut() {},
            registerTool() {},
            registerEntryRenderer() {},
            appendEntry() {},
            sendMessage(message: SentMessage) {
                sent.push(message);
            },
        };

        const { default: answerExtension } = await import("../answer.ts");
        answerExtension(pi);

        const command = commands.get("answer");
        assert.ok(command, "the extension must register the answer command");
        await command.handler("", ctx);

        return { notices, sent };
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}

const EXTRACTION_JSON = '{"questions":[{"question":"Which database should we use?"}]}';

test("a worker failure surfaces as one error, never as Cancelled", async () => {
    const { notices, sent } = await runAnswer(async () => {
        throw new Error("provider exploded");
    });

    assert.deepEqual(notices, [
        { message: "Extraction failed: provider exploded", level: "error" },
    ]);
    assert.equal(
        notices.some((notice) => notice.message === "Cancelled"),
        false,
        "a failed extraction must not also be reported as a cancellation",
    );
    assert.equal(sent.length, 0, "no answers are sent when extraction failed");
});

test("an aborted worker response still reports Cancelled once", async () => {
    const { notices, sent } = await runAnswer(async () => assistantMessage("", "aborted"));

    assert.deepEqual(notices, [{ message: "Cancelled", level: "info" }]);
    assert.equal(sent.length, 0, "an abort sends no answers");
});

test("a successful extraction reaches the Q&A stage and sends the answers", async () => {
    const { notices, sent } = await runAnswer(async () =>
        assistantMessage(EXTRACTION_JSON, "stop"),
    );

    assert.equal(
        notices.some((notice) => notice.level === "error"),
        false,
        "a successful extraction reports no error",
    );
    assert.equal(notices.some((notice) => notice.message === "Cancelled"), false);
    assert.equal(sent.length, 1, "the answered questions must be sent once");
    assert.equal(sent[0].customType, "answers");
    assert.ok(
        sent[0].content.includes("A: 42"),
        `the submitted answers must reach sendMessage: ${sent[0].content}`,
    );
});

// Malformed extraction payloads: the worker is an untrusted producer, so a null
// element or a non-string question must be a Bad response rather than a crash in
// render() or a "Q: undefined" line reaching the user.
test("a null question element fails as a Bad response, never as a crash", async () => {
    const { notices, sent } = await runAnswer(async () =>
        assistantMessage('{"questions":[null]}', "stop"),
    );

    assert.equal(notices.length, 1);
    assert.equal(notices[0].level, "error");
    assert.ok(
        notices[0].message.startsWith("Extraction failed: Bad response"),
        `a malformed question must be reported as Bad response: ${notices[0].message}`,
    );
    assert.equal(sent.length, 0, "no answers are sent for a malformed extraction");
});

test("a question without a question string fails as a Bad response", async () => {
    const { notices, sent } = await runAnswer(async () =>
        assistantMessage('{"questions":[{"context":"only context"}]}', "stop"),
    );

    assert.equal(notices.length, 1);
    assert.ok(
        notices[0].message.startsWith("Extraction failed: Bad response"),
        `a missing question string must be reported as Bad response: ${notices[0].message}`,
    );
    assert.equal(sent.length, 0);
});

test("a non-string context fails as a Bad response", async () => {
    const { notices, sent } = await runAnswer(async () =>
        assistantMessage('{"questions":[{"question":"Which?","context":5}]}', "stop"),
    );

    assert.equal(notices.length, 1);
    assert.ok(
        notices[0].message.startsWith("Extraction failed: Bad response"),
        `a non-string context must be reported as Bad response: ${notices[0].message}`,
    );
    assert.equal(sent.length, 0);
});

test("a null context is treated as absent, so the extraction still succeeds", async () => {
    const { notices, sent } = await runAnswer(async () =>
        assistantMessage('{"questions":[{"question":"Which?","context":null}]}', "stop"),
    );

    // The Q&A stage is stubbed by the harness, so success is observed through
    // the notices and the sent message rather than the rendered answer text.
    assert.deepEqual(
        notices.filter((notice) => notice.level === "error"),
        [],
        `a null context must not fail the extraction: ${JSON.stringify(notices)}`,
    );
    assert.equal(sent.length, 1, "the extraction must still reach sendMessage");
    assert.equal(sent[0].customType, "answers");
});

// The parser delegates fence stripping to extractJsonObject (lib/worker.ts),
// which also rescues JSON that a model wrapped in prose without a code fence.
// This test pins that wider tolerance: the old local regex required either a
// fence or a response that was nothing but JSON.
test("JSON wrapped in prose without a fence still extracts", async () => {
    const { notices, sent } = await runAnswer(async () =>
        assistantMessage(
            'Sure, here are the questions:\n{"questions":[{"question":"Which database?"}]}\nLet me know if that helps.',
            "stop",
        ),
    );

    assert.deepEqual(
        notices.filter((notice) => notice.level === "error"),
        [],
        `prose-wrapped JSON must parse: ${JSON.stringify(notices)}`,
    );
    assert.equal(sent.length, 1, "the extraction must reach sendMessage");
    assert.equal(sent[0].customType, "answers");
});
