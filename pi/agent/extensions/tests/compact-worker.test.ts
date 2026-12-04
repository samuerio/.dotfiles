// Warn-once latch tests: the latch must be scoped to the session, not to the
// process. pi reuses the evaluated extension module across /new, /resume and
// /fork, so anything held at module scope survives a session switch and the
// warning disappears after the first session that hit a failure. The closure
// factory is exercised directly; no TUI components are built, so no theme
// initialisation is involved.
import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createWarnOnce } from "../compact-worker.ts";

const PREFIX = "worker compaction unavailable: ";

/** Notices arrive as "<level>:<text>" so a test can assert both parts. */
function fakeCtx(sessionId: string, seen: string[]): ExtensionContext {
    return {
        sessionManager: { getSessionId: () => sessionId },
        ui: {
            notify: (text: string, level?: string) => {
                seen.push(`${level}:${text}`);
            },
        },
    } as unknown as ExtensionContext;
}

test("the same message in one session is warned once", () => {
    const seen: string[] = [];
    const warn = createWarnOnce();
    const ctx = fakeCtx("session-a", seen);

    warn(ctx, "no apiKey or headers resolved");
    warn(ctx, "no apiKey or headers resolved");

    assert.deepEqual(seen, [`warning:${PREFIX}no apiKey or headers resolved`]);
});

test("distinct messages in one session latch separately", () => {
    const seen: string[] = [];
    const warn = createWarnOnce();
    const ctx = fakeCtx("session-a", seen);

    warn(ctx, "config-class failure");
    warn(ctx, "auth-class failure");

    assert.deepEqual(seen, [
        `warning:${PREFIX}config-class failure`,
        `warning:${PREFIX}auth-class failure`,
    ]);
});

test("the same message in a new session is warned again", () => {
    const seen: string[] = [];
    const warn = createWarnOnce();

    warn(fakeCtx("session-a", seen), "no subagent model routing in modes.json");
    warn(fakeCtx("session-b", seen), "no subagent model routing in modes.json");

    assert.deepEqual(seen, [
        `warning:${PREFIX}no subagent model routing in modes.json`,
        `warning:${PREFIX}no subagent model routing in modes.json`,
    ]);
});

test("returning to an earlier session warns again", () => {
    const seen: string[] = [];
    const warn = createWarnOnce();

    warn(fakeCtx("session-a", seen), "unknown model x/y");
    warn(fakeCtx("session-b", seen), "unknown model x/y");
    warn(fakeCtx("session-a", seen), "unknown model x/y");

    // The latch holds only the current session, never a history of sessions:
    // a return trip is a fresh session, so it warns a third time. Keeping a
    // per-session map instead would answer 2, but it grows without bound in a
    // long-lived process for no benefit the one-comparison reset does not give.
    assert.equal(seen.length, 3);
});
