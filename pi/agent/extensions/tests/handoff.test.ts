// Handoff outcome tests: the loader resolves one of three states, and a
// provider failure must reach the user as an error notice instead of the
// "Cancelled" an Esc produces. Only the /handoff command handler is exercised;
// the worker registry is faked at the `complete()` seam, which is exactly what
// workerComplete wraps in lib/worker.ts.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";

type Notice = { message: string; level: string };
type EditorCall = { title: string; initial: string };

type Outcome = {
    notices: Notice[];
    editorCalls: EditorCall[];
};

/** Project modes.json binding, so the real global modes.json is never read. */
const MODES = {
    currentMode: "work",
    modes: { work: { roles: { subagents: { provider: "p", modelId: "m" } } } },
};

const assistantMessage = (content: { type: string; text?: string }[], stopReason: string) => ({
    role: "assistant",
    content,
    api: "fake",
    provider: "p",
    model: "m",
    usage: {},
    stopReason,
    timestamp: 1,
});

/**
 * Drive the /handoff handler once with a fake registry whose complete() is the
 * given outcome. BorderedLoader is constructed for real, so the global theme
 * must be initialised first: its keyHint() reads the theme singleton, not the
 * theme passed to the factory.
 */
async function runHandoff(complete: () => Promise<unknown>): Promise<Outcome> {
    initTheme();

    const root = mkdtempSync(join(tmpdir(), "handoff-test-"));
    const notices: Notice[] = [];
    const editorCalls: EditorCall[] = [];
    try {
        mkdirSync(join(root, ".pi"), { recursive: true });
        writeFileSync(join(root, ".pi", "modes.json"), `${JSON.stringify(MODES)}\n`);

        const model = { provider: "p", id: "m", baseUrl: "https://example.invalid" };
        const ui = {
            notify(message: string, level: string) {
                notices.push({ message, level });
            },
            editor: async (title: string, initial: string) => {
                editorCalls.push({ title, initial });
                // Undefined means the user edited nothing: /handoff reports
                // "Cancelled" and stops before creating a session, which keeps
                // these tests to the loader outcome itself.
                return undefined;
            },
            /**
             * Mirrors pi's non-overlay showExtensionCustom: the factory mounts a
             * component, done() settles the promise, and the component is
             * disposed afterwards. Disposing matters here: Loader starts an
             * 80ms spinner interval that only dispose() clears, and a leaked
             * interval keeps the test process alive.
             */
            custom(
                factory: (
                    tui: unknown,
                    theme: unknown,
                    kb: unknown,
                    done: (value: unknown) => void,
                ) => { dispose?: () => void },
            ) {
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
                });
            },
        };

        const ctx: any = {
            mode: "tui",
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
                        message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 },
                    },
                ],
                getSessionId: () => "session-1",
                getSessionFile: () => join(root, "session.jsonl"),
            },
            ui,
            newSession: async () => ({ cancelled: true }),
        };

        const commands = new Map<string, any>();
        const pi: any = {
            on() {},
            registerCommand(name: string, definition: any) {
                commands.set(name, definition);
            },
            registerTool() {},
            registerEntryRenderer() {},
        };

        const { default: handoffExtension } = await import("../handoff.ts");
        handoffExtension(pi);

        const command = commands.get("handoff");
        assert.ok(command, "the extension must register the handoff command");
        await command.handler("do the thing", ctx);

        return { notices, editorCalls };
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}

test("a provider failure surfaces as an error, not as Cancelled", async () => {
    const { notices, editorCalls } = await runHandoff(async () => {
        throw new Error("provider exploded");
    });

    assert.deepEqual(notices, [
        { message: "Handoff generation failed: provider exploded", level: "error" },
    ]);
    assert.equal(
        notices.some((notice) => notice.message === "Cancelled"),
        false,
        "a failed generation must never be reported as a cancellation",
    );
    assert.equal(editorCalls.length, 0, "no prompt to edit when generation failed");
});

test("an aborted worker response still reports Cancelled", async () => {
    const { notices, editorCalls } = await runHandoff(async () =>
        assistantMessage([], "aborted"),
    );

    assert.deepEqual(notices, [{ message: "Cancelled", level: "info" }]);
    assert.equal(editorCalls.length, 0, "an abort produces no prompt");
});

test("a successful response opens the editor with the extracted text", async () => {
    const { notices, editorCalls } = await runHandoff(async () =>
        assistantMessage([{ type: "text", text: "## Context\nthe prompt" }], "stop"),
    );

    assert.equal(editorCalls.length, 1);
    assert.equal(editorCalls[0].initial, "## Context\nthe prompt");
    assert.equal(
        notices.some((notice) => notice.level === "error"),
        false,
        "a successful generation reports no error",
    );
});

test("an empty response still reaches the editor instead of reading as a cancel", async () => {
    const { notices, editorCalls } = await runHandoff(async () =>
        assistantMessage([{ type: "text", text: "" }], "stop"),
    );

    assert.equal(editorCalls.length, 1, "the empty string is a result, not a cancellation");
    assert.equal(editorCalls[0].initial, "");
    assert.equal(
        notices.some((notice) => notice.level === "error"),
        false,
        "an empty response is not an error either",
    );
});
