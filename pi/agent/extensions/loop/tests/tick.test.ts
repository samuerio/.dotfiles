// Tick-ordering regression tests: drive the real extension with a fake pi
// runtime and observe fire cadence, one-shot inject-then-delete ordering,
// the retry-after-failed-injection path, and the failed-removal path.
import assert from "node:assert/strict";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Harness = {
    root: string;
    ctx: any;
    handlers: Map<string, Function>;
    tools: Map<string, any>;
    fires: string[];
    notices: string[];
    idle: { value: boolean };
    failFirstSends: { remaining: number };
    cleanup: () => void;
};

async function startHarness(sessionId: string): Promise<Harness> {
    const root = mkdtempSync(join(tmpdir(), "loop-tick-"));
    mkdirSync(join(root, ".pi"), { recursive: true });
    const handlers = new Map<string, Function>();
    const tools = new Map<string, any>();
    const fires: string[] = [];
    const notices: string[] = [];
    const idle = { value: true };
    const failFirstSends = { remaining: 0 };

    const pi: any = {
        on(event: string, handler: Function) {
            handlers.set(event, handler);
        },
        registerTool(tool: any) {
            tools.set(tool.name, tool);
        },
        registerEntryRenderer() {},
        registerCommand() {},
        sendMessage(message: any, options: any) {
            if (failFirstSends.remaining > 0) {
                failFirstSends.remaining--;
                throw new Error("simulated send failure");
            }
            fires.push(`${message.content}|${JSON.stringify(options)}`);
        },
        appendEntry() {},
        exec: async () => ({ code: 1, stdout: "", stderr: "" }),
        sendUserMessage() {},
    };
    const ctx: any = {
        mode: "tui",
        isIdle: () => idle.value,
        cwd: root,
        sessionManager: { getSessionId: () => sessionId },
        ui: {
            notify: (message: string) => {
                notices.push(message);
            },
        },
    };

    const mod = await import("../index.ts");
    mod.__testReset({ repoRoot: root, sessionId });
    mod.default(pi);
    await handlers.get("session_start")!({ type: "session_start" }, ctx);

    return {
        root,
        ctx,
        handlers,
        tools,
        fires,
        notices,
        idle,
        failFirstSends,
        cleanup: () => {
            handlers.get("session_shutdown")!({ type: "session_shutdown" }, ctx);
            rmSync(root, { recursive: true, force: true });
            mod.__testReset();
        },
    };
}

test("recurring session task fires once, not once per turn", async () => {
    const h = await startHarness("tick-s1");
    try {
        const { __testAddSessionTask } = await import("../index.ts");
        __testAddSessionTask({
            id: "aabbccdd",
            cron: "* * * * *",
            prompt: "tick probe",
            createdAt: Date.now() - 120_000,
            recurring: true,
        });

        await sleep(3500); // first fire on an idle session
        assert.equal(h.fires.length, 1, `expected exactly 1 fire, got ${h.fires.length}`);

        // Simulate a turn: busy 2s, then settle + idle again.
        h.idle.value = false;
        await sleep(2000);
        h.idle.value = true;
        h.handlers.get("agent_settled")!({ type: "agent_settled", aborted: false }, h);
        await sleep(3000);

        assert.equal(h.fires.length, 1, "must not re-fire after the turn settles");
    } finally {
        h.cleanup();
    }
});

test("durable one-shot: injected first, then removed from disk", async () => {
    const h = await startHarness("tick-s2");
    try {
        // Due on the current minute. The session just started, so the
        // missed-task surface has already run — this exercises the tick path.
        const now = new Date();
        const cron = `${now.getMinutes()} * * * *`;
        const file = join(h.root, ".pi", "loop-tasks.json");
        writeFileSync(
            file,
            `${JSON.stringify({
                version: 2,
                tasks: [{ id: "bbccddee", cron, prompt: "one-shot probe", createdAt: Date.now() - 90_000 }],
            })}\n`,
        );

        await sleep(3000);

        assert.equal(h.fires.length, 1, `expected exactly 1 fire, got ${h.fires.length}`);
        assert.ok(h.fires[0].includes("one-shot probe"));
        assert.ok(
            JSON.parse(h.fires[0].split("|")[1]).triggerTurn === true,
            "fire must trigger a turn",
        );
        const after = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { tasks: [] };
        assert.equal(after.tasks.length, 0, "fired one-shot must be deleted from disk");
    } finally {
        h.cleanup();
    }
});

test("durable one-shot with failed injection stays on disk and retries", async () => {
    // Needs ~5s inside the current minute; skip if we're too close to the
    // boundary (a retry past the minute would correctly schedule tomorrow).
    if (Date.now() % 60_000 > 54_000) return;
    const h = await startHarness("tick-s3");
    try {
        const now = new Date();
        const cron = `${now.getMinutes()} * * * *`;
        const file = join(h.root, ".pi", "loop-tasks.json");
        writeFileSync(
            file,
            `${JSON.stringify({
                version: 2,
                tasks: [{ id: "cceeff00", cron, prompt: "retry probe", createdAt: Date.now() - 90_000 }],
            })}\n`,
        );
        h.failFirstSends.remaining = 1;

        await sleep(4000);

        assert.equal(h.fires.length, 1, "the retry must deliver exactly one injection");
        assert.ok(h.fires[0].includes("retry probe"));
        const after = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { tasks: [] };
        assert.equal(after.tasks.length, 0, "delivered one-shot is deleted after the retry");
    } finally {
        h.cleanup();
    }
});

/**
 * Run the body with .pi read-only: the task file stays readable, but
 * atomicWriteFile cannot create its temp file, so the removal attempted after
 * a successful injection fails with EACCES. That is what a leftover task sees
 * when the delete lands on a full disk, a read-only checkout or a broken
 * mount, and the leftover then stays on disk across every later tick.
 */
async function withFailingRemoval(
    sessionId: string,
    task: Record<string, unknown>,
    run: (h: Harness, file: string) => Promise<void>,
): Promise<void> {
    const h = await startHarness(sessionId);
    const piDir = join(h.root, ".pi");
    const file = join(piDir, "loop-tasks.json");
    try {
        writeFileSync(file, `${JSON.stringify({ version: 2, tasks: [task] })}\n`);
        chmodSync(piDir, 0o555);
        await run(h, file);
    } finally {
        // Unlinking inside a read-only directory fails, so restore first.
        chmodSync(piDir, 0o755);
        h.cleanup();
    }
}

/** Busy turn, then settle while idle: the next tick re-evaluates the task. */
async function driveSettleCycle(h: Harness): Promise<void> {
    h.idle.value = false;
    await sleep(2000);
    h.idle.value = true;
    h.handlers.get("agent_settled")!({ type: "agent_settled", aborted: false }, h);
    await sleep(3000);
}

const skipAsRoot =
    typeof process.getuid === "function" && process.getuid() === 0
        ? "root ignores mode bits, so a read-only task file cannot be faked"
        : false;

test(
    "durable one-shot whose removal fails fires once, not once per cycle",
    { skip: skipAsRoot },
    async () => {
        // Every-minute cron with a createdAt 90s in the past is due regardless
        // of where we are in the current minute, so no boundary skip is needed.
        await withFailingRemoval(
            "tick-s4",
            {
                id: "ddeeff11",
                cron: "* * * * *",
                prompt: "undelatable probe",
                createdAt: Date.now() - 90_000,
            },
            async (h, file) => {
                await sleep(3000);

                assert.equal(h.fires.length, 1, `expected exactly 1 fire, got ${h.fires.length}`);
                assert.ok(h.fires[0].includes("undelatable probe"));
                assert.ok(
                    h.notices.some((notice) => notice.includes("could not be removed")),
                    "a failed removal must be surfaced, not only logged",
                );
                assert.equal(
                    JSON.parse(readFileSync(file, "utf8")).tasks.length,
                    1,
                    "the undelatable task stays on disk",
                );

                await driveSettleCycle(h);
                assert.equal(
                    h.fires.length,
                    1,
                    "a leftover that cannot be deleted must not re-fire this session",
                );
            },
        );
    },
);

test(
    "aged recurring task whose removal fails also stops re-firing",
    { skip: skipAsRoot },
    async () => {
        await withFailingRemoval(
            "tick-s5",
            {
                id: "eeff0011",
                cron: "* * * * *",
                prompt: "aged probe",
                createdAt: Date.now() - 8 * 24 * 60 * 60 * 1000,
                recurring: true,
            },
            async (h) => {
                await sleep(3000);

                assert.equal(h.fires.length, 1, `expected exactly 1 fire, got ${h.fires.length}`);
                assert.ok(h.fires[0].includes("aged probe"));

                await driveSettleCycle(h);
                assert.equal(
                    h.fires.length,
                    1,
                    "an aged recurring leftover must not re-fire either",
                );
            },
        );
    },
);

/** Poll a predicate so the test does not depend on the tick's exact phase. */
async function waitFor(
    predicate: () => boolean,
    timeoutMs: number,
    stepMs = 100,
): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) return true;
        await sleep(stepMs);
    }
    return predicate();
}

/**
 * loop_delete must attempt the removal even while a write is pending, because
 * the removal queues behind that write (withFileMutationQueue is per path) and
 * re-reads inside its own callback. The old inFlight skip answered "Cancelled"
 * and left the job on disk, so the job came straight back on the next tick.
 *
 * The real window is sub-second, so widen it: registering a sleeper on the same
 * path holds the per-file queue, which parks the tick's batched lastFiredAt
 * write-back (and therefore inFlight) until the sleeper finishes.
 */
test("loop_delete during a pending write really removes the job from disk", async () => {
    const h = await startHarness("tick-s6");
    try {
        const { withFileMutationQueue } = await import("@earendil-works/pi-coding-agent");
        const file = join(h.root, ".pi", "loop-tasks.json");
        const id = "f00dface";
        writeFileSync(
            file,
            `${JSON.stringify({
                version: 2,
                tasks: [
                    {
                        id,
                        cron: "* * * * *",
                        prompt: "delete-during-write probe",
                        createdAt: Date.now() - 90_000,
                        recurring: true,
                    },
                ],
            })}\n`,
        );

        const holdsQueue = withFileMutationQueue(file, () => sleep(4000));
        assert.ok(
            await waitFor(() => h.fires.length > 0, 4000),
            "the task must fire so that its lastFiredAt write-back is pending",
        );

        const loopDelete = h.tools.get("loop_delete");
        assert.ok(loopDelete, "loop_delete must be registered");
        const result = await loopDelete.execute("call-1", { id });
        assert.match(result.content[0].text, /Cancelled job f00dface\./);

        // The sleepers drain, then the parked write-back and the queued
        // removal run in registration order.
        await holdsQueue;
        const gone = await waitFor(() => {
            const after = JSON.parse(readFileSync(file, "utf8"));
            return !after.tasks.some((task: { id: string }) => task.id === id);
        }, 4000);
        assert.ok(
            gone,
            "a job deleted during a pending write must leave the disk, not be silently kept",
        );
    } finally {
        h.cleanup();
    }
});

/**
 * Session-only tasks are advertised as dying when the session exits, but the
 * extension module outlives a session switch (/new, /resume and /fork reuse the
 * evaluated module). A module-level Map without a teardown therefore kept a
 * durable:false job firing into whatever conversation came next.
 */
test("session-only tasks do not survive a session switch", async () => {
    const h = await startHarness("tick-s7");
    try {
        // Control group: a durable job lives on disk and must survive the
        // switch, so the test fails if the teardown ever clears too much.
        writeFileSync(
            join(h.root, ".pi", "loop-tasks.json"),
            `${JSON.stringify({
                version: 2,
                tasks: [
                    {
                        id: "0a0b0c0d",
                        cron: "0 3 * * *",
                        prompt: "durable control",
                        createdAt: Date.now(),
                        recurring: true,
                    },
                ],
            })}\n`,
        );
        const { __testAddSessionTask } = await import("../index.ts");
        __testAddSessionTask({
            id: "11223344",
            cron: "0 3 * * *",
            prompt: "session survivor probe",
            createdAt: Date.now(),
            recurring: true,
        });

        const listJobs = async (): Promise<Array<{ id: string; durable: boolean }>> => {
            const loopList = h.tools.get("loop_list");
            assert.ok(loopList, "loop_list must be registered");
            const result = await loopList.execute("call-list", {});
            return result.details.jobs as Array<{ id: string; durable: boolean }>;
        };

        assert.ok(
            (await listJobs()).some((job) => job.id === "11223344" && job.durable === false),
            "the session-only job must be listed before the switch",
        );

        // Same module instance, new session: exactly what /new does.
        h.handlers.get("session_shutdown")!({ type: "session_shutdown" }, h.ctx);
        await h.handlers.get("session_start")!({ type: "session_start" }, h.ctx);

        const jobs = await listJobs();
        assert.ok(
            !jobs.some((job) => job.id === "11223344"),
            "a session-only job must die with the session that created it",
        );
        assert.ok(
            jobs.some((job) => job.id === "0a0b0c0d" && job.durable === true),
            "durable jobs must survive the switch",
        );
    } finally {
        h.cleanup();
    }
});
