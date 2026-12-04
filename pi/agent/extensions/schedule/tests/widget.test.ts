// schedule/index.ts widget: the idle to active transition.
//
// Runs are dispatched by a cron-driven detached tick plus detached `pi -p`
// children, so nothing in this process learns about a run starting. The widget
// therefore has to poll; this test proves a run that appears on disk while the
// session is idle reaches the screen with no event fired at all.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import scheduleExtension from "../index.ts";
import { claimRun } from "../run.ts";
import { addTask, tasksDir } from "../store.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;

type WidgetCall = { key: string; content: unknown };

const WIDGET_KEY = "schedule-running";

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Register the extension and record its handlers, as pi's loader would wire them. */
function registerExtension(): Map<string, Handler> {
    const handlers = new Map<string, Handler>();
    const pi = {
        on(event: string, handler: Handler) {
            handlers.set(event, handler);
            return () => handlers.delete(event);
        },
        registerCommand() {
            // The widget tests never drive /schedule.
        },
    };
    scheduleExtension(pi as never);
    return handlers;
}

function fakeCtx(calls: WidgetCall[]) {
    return {
        hasUI: true,
        ui: {
            setWidget(key: string, content: unknown) {
                calls.push({ key, content });
            },
        },
    };
}

/** Render a widget component the way the TUI would, to read its lines back. */
function renderWidget(content: unknown): string {
    const component = (content as (tui: unknown, theme: unknown) => { render(width: number): string[] })(
        {},
        {},
    );
    return component.render(200).join("\n");
}

test("a run that starts while the session is idle appears without any event", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "schedule-widget-"));
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const previousGuard = process.env.PI_SCHEDULE_RUN_DIR;
    process.env.PI_CODING_AGENT_DIR = join(scratch, "agent");
    // The extension no-ops inside a scheduled child; this test is the parent.
    delete process.env.PI_SCHEDULE_RUN_DIR;

    const calls: WidgetCall[] = [];
    const ctx = fakeCtx(calls);
    let handlers: Map<string, Handler> | undefined;
    let sessionStarted = false;
    try {
        mkdirSync(tasksDir(), { recursive: true });
        const task = addTask(
            {
                name: "nightly-docs",
                cron: "0 3 * * *",
                cwd: scratch,
                prompt: "summarize the week",
            },
            { nextId: () => "aabbccdd" },
        );

        handlers = registerExtension();
        const sessionStart = handlers.get("session_start");
        assert.ok(sessionStart, "session_start must be registered");
        sessionStarted = true;
        sessionStart({}, ctx);

        // assert.equal rather than assert.deepEqual against []: the latter
        // narrows `calls` to never[] and poisons the reads below.
        assert.equal(calls.length, 0, "nothing is running yet, so no widget is published");

        // A cron-dispatched child claims a run. A fresh "starting" record is
        // active for staleStartMs(), so no child process is needed.
        claimRun(task.id, "20260101-000000", { cwd: scratch });

        // No event is fired from here on: the poller is the only thing that can
        // notice the run, which is exactly the behaviour under test.
        const deadline = Date.now() + 4_000;
        while (Date.now() < deadline && calls.length === 0) await sleep(50);

        assert.equal(calls.length, 1, "the idle session must publish the new run on its own");
        assert.equal(calls[0]?.key, WIDGET_KEY);
        assert.equal(typeof calls[0]?.content, "function", "an active run publishes a component");
        assert.match(
            renderWidget(calls[0]?.content),
            /nightly-docs/,
            "the widget names the running task",
        );

        const sessionShutdown = handlers.get("session_shutdown");
        assert.ok(sessionShutdown, "session_shutdown must be registered");
        sessionShutdown({}, ctx);
        sessionStarted = false;

        assert.equal(calls.at(-1)?.content, undefined, "shutdown clears the widget");

        const settled = calls.length;
        await sleep(1_500);
        assert.equal(calls.length, settled, "shutdown stops the poller");
    } finally {
        if (sessionStarted) handlers?.get("session_shutdown")?.({}, ctx);
        if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
        if (previousGuard !== undefined) process.env.PI_SCHEDULE_RUN_DIR = previousGuard;
        rmSync(scratch, { recursive: true, force: true });
    }
});
