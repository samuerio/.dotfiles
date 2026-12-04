// Inline outcome tests: the describe loader resolves one of three states, and a
// worker failure must reach the user as an error notice instead of the
// "Cancelled" an Esc produces. Only the /inline command handler is exercised;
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

/** rg output for one marker; only its shape matters to the parser. */
const SCAN = "src/a.ts:3:// PI!: rename this\nsrc/a.ts-4-const x = 1;\n";

/** Model output carrying the same marker as a <pi-task> block. */
const DESCRIBED = `<pi-task file="src/a.ts" line="3">
src/a.ts:3:// PI!: rename this
src/a.ts-4-const x = 1;
</pi-task>`;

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
 * Drive the /inline handler once with a fake registry whose complete() is the
 * given outcome. BorderedLoader is constructed for real, so the global theme
 * must be initialised first: its keyHint() reads the theme singleton, not the
 * theme passed to the factory.
 */
async function runInline(complete: () => Promise<unknown>): Promise<Outcome> {
    initTheme();

    const root = mkdtempSync(join(tmpdir(), "inline-test-"));
    const notices: Notice[] = [];
    const sent: SentMessage[] = [];
    try {
        mkdirSync(join(root, ".pi"), { recursive: true });
        writeFileSync(join(root, ".pi", "modes.json"), `${JSON.stringify(MODES)}\n`);

        const model = { provider: "p", id: "m", baseUrl: "https://example.invalid" };
        const theme = { fg: (_color: string, text: string) => text };
        const ui = {
            theme,
            notify(message: string, level: string) {
                notices.push({ message, level });
            },
            setStatus() {},
            /**
             * Mirrors pi's non-overlay showExtensionCustom: the factory mounts a
             * component, done() settles the promise, and the component is
             * disposed afterwards. Disposing matters here because Loader starts
             * an 80ms spinner interval that only dispose() clears, and a leaked
             * interval keeps the test process alive.
             */
            custom(
                factory: (
                    tui: unknown,
                    theme: unknown,
                    kb: unknown,
                    done: (value: unknown) => void,
                ) => { dispose?: () => void } | undefined,
            ) {
                return new Promise((resolve) => {
                    let component: { dispose?: () => void } | undefined;
                    const done = (value: unknown) => {
                        resolve(value);
                        component?.dispose?.();
                    };
                    component = factory(
                        { requestRender() {} },
                        theme,
                        { getKeys: () => [] },
                        done,
                    );
                });
            },
        };

        const exec = async (command: string) => ({
            stdout: command === "rg" ? SCAN : "",
            stderr: "",
            code: 0,
            killed: false,
            truncated: false,
        });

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
                getBranch: () => [],
                getSessionId: () => "session-1",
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
            exec,
            sendMessage(message: SentMessage) {
                sent.push(message);
            },
        };

        const { default: inlineExtension } = await import("../inline.ts");
        inlineExtension(pi);

        const command = commands.get("inline");
        assert.ok(command, "the extension must register the inline command");
        await command.handler("", ctx);

        return { notices, sent };
    } finally {
        // The batch state is module level, so clear it through the real reset
        // path; a stale batch would divert the next test into the continue
        // branch. A silent ui keeps the reset notice out of the assertions.
        const { default: inlineExtension } = await import("../inline.ts");
        const commands = new Map<string, any>();
        const silentPi: any = {
            on() {},
            registerCommand(name: string, definition: any) {
                commands.set(name, definition);
            },
            appendEntry() {},
            exec: async () => ({ stdout: "", stderr: "", code: 0, killed: false, truncated: false }),
        };
        inlineExtension(silentPi);
        await commands.get("inline").handler("-r", {
            mode: "tui",
            hasUI: true,
            cwd: root,
            ui: {
                theme: { fg: (_color: string, text: string) => text },
                notify() {},
                setStatus() {},
            },
        });
        rmSync(root, { recursive: true, force: true });
    }
}

test("a worker failure surfaces as one error, never as Cancelled", async () => {
    const { notices, sent } = await runInline(async () => {
        throw new Error("provider exploded");
    });

    assert.deepEqual(notices, [
        { message: "Inline failed: provider exploded", level: "error" },
    ]);
    assert.equal(
        notices.some((notice) => notice.message === "Cancelled"),
        false,
        "a failed describe must not also be reported as a cancellation",
    );
    assert.equal(sent.length, 0, "nothing is handed off when describe failed");
});

test("an aborted worker response still reports Cancelled once", async () => {
    const { notices, sent } = await runInline(async () => assistantMessage("", "aborted"));

    assert.deepEqual(notices, [{ message: "Cancelled", level: "info" }]);
    assert.equal(sent.length, 0, "an abort hands off nothing");
});

test("a successful describe still builds the batch and hands off the first group", async () => {
    const { notices, sent } = await runInline(async () =>
        assistantMessage(DESCRIBED, "stop"),
    );

    assert.equal(
        notices.some((notice) => notice.level === "error"),
        false,
        "a successful describe reports no error",
    );
    assert.equal(notices.some((notice) => notice.message === "Cancelled"), false);
    assert.equal(sent.length, 1, "the first file group must be sent once");
    assert.equal(sent[0].customType, "inline");
    assert.ok(
        sent[0].content.includes("PI!: rename this"),
        `the marker must reach the prompt: ${sent[0].content}`,
    );
});
