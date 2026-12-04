// /split-fork pane detection: `split-window -P -F '#{pane_id}'` makes tmux
// print the pane it just created, so the new pane is never inferred. The old
// implementation listed panes before and after and took the set difference,
// which mis-targeted the pane running pi whenever the baseline listing was
// empty, and could pick the wrong pane when the window changed between the two
// listings. The fake executor below therefore rejects any other tmux call
// instead of tolerating it: the argv shape is the contract with tmux here, and
// a regression that reintroduces the listings must fail rather than pass.
import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type ExecResult = {
    stdout: string;
    stderr: string;
    code: number;
    killed: boolean;
    truncated: boolean;
};

const ok = (stdout: string): ExecResult => ({
    stdout,
    stderr: "",
    code: 0,
    killed: false,
    truncated: false,
});

const failed = (stderr = "split failed"): ExecResult => ({
    stdout: "",
    stderr,
    code: 1,
    killed: false,
    truncated: false,
});

/** The printed format is the only reason tmux answers at all. */
function isSplitWithPrintedPaneId(args: string[]): boolean {
    if (args[0] !== "split-window") return false;
    if (!args.includes("-h") || !args.includes("-d") || !args.includes("-P")) {
        return false;
    }
    const formatIndex = args.indexOf("-F");
    if (formatIndex === -1 || args[formatIndex + 1] !== "#{pane_id}") return false;
    return args.includes("-c") && args.includes("-t");
}

type Harness = {
    /** Number of exec calls the extension actually made. */
    calls: () => number;
    pi: ExtensionAPI;
};

function harness(splitResult: ExecResult): Harness {
    let calls = 0;
    return {
        calls: () => calls,
        pi: {
            async exec(_command: string, args: string[]): Promise<ExecResult> {
                calls += 1;
                if (isSplitWithPrintedPaneId(args)) return splitResult;
                throw new Error(`unexpected tmux invocation: ${args.join(" ")}`);
            },
        } as unknown as ExtensionAPI,
    };
}

/** Run the body with TMUX_PANE set to `pane` (or removed), then restore it. */
async function withPane(pane: string | undefined, body: () => Promise<void>): Promise<void> {
    const saved = process.env.TMUX_PANE;
    try {
        if (pane === undefined) delete process.env.TMUX_PANE;
        else process.env.TMUX_PANE = pane;
        await body();
    } finally {
        if (saved === undefined) delete process.env.TMUX_PANE;
        else process.env.TMUX_PANE = saved;
    }
}

test("returns the pane id tmux printed", async () => {
    const { splitTmuxRight } = await import("../tmux-split-fork.ts");
    const h = harness(ok("%7\n"));

    await withPane("%1", async () => {
        assert.equal(await splitTmuxRight(h.pi, "/tmp/project"), "%7");
    });
    assert.equal(h.calls(), 1, "one split-and-print call, no baseline listings");
});

test("a tmux that cannot print the pane id reports failure", async () => {
    const { splitTmuxRight } = await import("../tmux-split-fork.ts");
    const h = harness(failed("unknown flag -F"));

    await withPane("%1", async () => {
        assert.equal(await splitTmuxRight(h.pi, "/tmp/project"), null);
    });
    assert.equal(h.calls(), 1);
});

test("an empty pane id after a successful split reports failure", async () => {
    const { splitTmuxRight } = await import("../tmux-split-fork.ts");
    const h = harness(ok("   \n"));

    await withPane("%1", async () => {
        assert.equal(await splitTmuxRight(h.pi, "/tmp/project"), null);
    });
});

test("outside tmux nothing is executed", async () => {
    const { splitTmuxRight } = await import("../tmux-split-fork.ts");
    const h = harness(ok("%7\n"));

    await withPane(undefined, async () => {
        assert.equal(await splitTmuxRight(h.pi, "/tmp/project"), null);
    });
    assert.equal(h.calls(), 0, "no pane id means no tmux call at all");
});
