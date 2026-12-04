// OSC 777 sink tests: model output must not be able to terminate or extend the
// desktop notification's escape sequence. Only the non-tmux branch is exercised,
// because that is the one that builds a raw escape sequence.
import assert from "node:assert/strict";
import test from "node:test";

type Handler = (event: unknown, ctx: unknown) => unknown;

/**
 * Run the extension's agent_end handler once with TMUX unset, capturing what it
 * writes to stdout. Everything it mutates is restored afterwards.
 */
async function startHarness(payload: string): Promise<string> {
    const handlers = new Map<string, Handler>();
    const pi: any = {
        on(event: string, handler: Handler) {
            handlers.set(event, handler);
        },
        exec: async () => ({ code: 1, stdout: "", stderr: "", killed: false, truncated: false }),
    };

    const { default: notifyExtension } = await import("../notify.ts");
    notifyExtension(pi);

    const handler = handlers.get("agent_end");
    assert.ok(handler, "the extension must register an agent_end handler");

    const chunks: string[] = [];
    const originalWrite = process.stdout.write.bind(process.stdout);
    const hadTmux = process.env.TMUX;
    const hadPane = process.env.TMUX_PANE;
    delete process.env.TMUX;
    delete process.env.TMUX_PANE;
    (process.stdout as { write: unknown }).write = (chunk: unknown) => {
        chunks.push(typeof chunk === "string" ? chunk : String(chunk));
        return true;
    };

    try {
        await handler(
            {
                type: "agent_end",
                messages: [{ role: "assistant", content: [{ type: "text", text: payload }] }],
            },
            {},
        );
    } finally {
        (process.stdout as { write: unknown }).write = originalWrite;
        if (hadTmux !== undefined) process.env.TMUX = hadTmux;
        if (hadPane !== undefined) process.env.TMUX_PANE = hadPane;
    }

    return chunks.join("");
}

const OSC_PREFIX = "\x1b]777;notify;";

function assertWellFormed(output: string): void {
    assert.ok(output.startsWith(OSC_PREFIX), `must start with the OSC 777 prefix: ${output}`);
    assert.ok(output.endsWith("\x07"), `must end with a single BEL: ${output}`);
    assert.equal(
        output.split("\x07").length - 1,
        1,
        `exactly one BEL may appear (it terminates the OSC): ${output}`,
    );
    assert.equal(
        output.indexOf("\x1b", 1),
        -1,
        `no ESC may follow the opener, or a terminal aborts the OSC: ${output}`,
    );
}

test("an embedded OSC 52 cannot escape the notification or reach the clipboard", async () => {
    const output = await startHarness("hello \x1b]52;c;SGVsbG8=\x07 world");

    assertWellFormed(output);
    assert.equal(output.includes("52;c;"), false, `the payload must be gone: ${output}`);
    assert.ok(output.includes("hello"), "ordinary text before the sequence must survive");
    assert.ok(output.includes("world"), "ordinary text after the sequence must survive");
});

test("a lone BEL cannot truncate the notification", async () => {
    const output = await startHarness("hello\x07world");

    assertWellFormed(output);
    assert.ok(
        output.includes("hello world"),
        `the control run collapses to one space: ${output}`,
    );
});

test("colour codes are stripped with their parameters", async () => {
    const output = await startHarness("hello \x1b[31mred\x1b[0m world");

    assertWellFormed(output);
    assert.equal(output.includes("[31m"), false, `CSI parameters must go too: ${output}`);
    assert.ok(output.includes("red"), "the styled text itself must survive");
});

test("C1 control bytes are flattened as well as C0", async () => {
    const output = await startHarness("hello\u009d world");

    assertWellFormed(output);
    assert.equal(/[\u0080-\u009f]/.test(output), false, `no C1 byte may survive: ${output}`);
    assert.ok(output.includes("hello"), "ordinary text must survive");
});

test("plain text passes through untouched", async () => {
    const output = await startHarness("plain text, no control bytes");

    assertWellFormed(output);
    assert.equal(output, `${OSC_PREFIX}π;plain text, no control bytes\x07`);
});
