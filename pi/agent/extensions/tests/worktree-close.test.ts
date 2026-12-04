// worktree-task close tests.
//
// Two faces of one failure. The shell's `clean --json` report drives the close
// text, and an unreadable report used to read as "no leftovers": `parseJson`
// returned null for every bad payload and the report substituted 0. The
// leftover count is the interesting fact (a child task's uncommitted work), so
// it must be reported as unknown instead of zero.
//
// The root cause is json_escape in worktree.sh: it escaped only `\` and `"`,
// so any C0 byte in a name made the emitted JSON illegal. Both faces are
// covered here: the escaping against the shipped script, and the close text
// through the real /worktree-tasks command.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const WORKTREE_SH = join(TESTS_DIR, "..", "worktree-task", "worktree.sh");
const ALIAS = "close-probe";

type ExecResult = {
    stdout: string;
    stderr: string;
    code: number;
    killed: boolean;
    truncated: boolean;
};

type Notice = { message: string; level: string };

const ok = (stdout: string): ExecResult => ({
    stdout,
    stderr: "",
    code: 0,
    killed: false,
    truncated: false,
});

const failed = (code = 1): ExecResult => ({
    stdout: "",
    stderr: "",
    code,
    killed: false,
    truncated: false,
});

/** Mirrors worktree.sh's `sha256(branch) | cut -c1-16` worktree key. */
const taskUuid = (alias: string): string =>
    createHash("sha256").update(alias, "utf8").digest("hex").slice(0, 16);

/**
 * Run the real close flow for one `clean --json` payload and return the notices
 * the user sees. Everything else the close touches (git probes, tmux sessions,
 * the task registry) is faked at the `pi.exec` seam; the worktree directory and
 * the `.git` file are real, because closeTask stats them.
 */
async function runClose(cleanStdout: string): Promise<Notice[]> {
    initTheme();

    const root = mkdtempSync(join(tmpdir(), "wt-close-"));
    try {
        const worktreePath = join(root, ".worktree", taskUuid(ALIAS));
        mkdirSync(worktreePath, { recursive: true });
        // A registered worktree's .git is a file; closeTask requires that.
        writeFileSync(join(worktreePath, ".git"), "gitdir: /nowhere\n");
        // The task registry is readdir-based, so one directory is one task.
        mkdirSync(join(root, ".pi", "worktree-tasks", "tasks", ALIAS), {
            recursive: true,
        });

        const exec = async (
            command: string,
            args: string[],
        ): Promise<ExecResult> => {
            if (command === "bash") {
                if (args[1] === "root-path") return ok(`${root}\n`);
                if (args[1] === "clean") return ok(cleanStdout);
                throw new Error(`unexpected script command: ${args[1]}`);
            }
            if (command === "tmux") {
                // No sessions on our socket: sessionExists stays false.
                return failed();
            }
            if (command === "git") {
                if (args.includes("rev-parse")) return ok(`${worktreePath}\n`);
                if (args.includes("status")) return ok("");
                throw new Error(`unexpected git invocation: ${args.join(" ")}`);
            }
            throw new Error(`unexpected command: ${command}`);
        };

        const { default: worktreeTaskExtension } = await import(
            "../worktree-task.ts"
        );
        const commands = new Map<string, { handler: Function }>();
        const pi = {
            exec,
            registerCommand(name: string, definition: { handler: Function }) {
                commands.set(name, definition);
            },
            registerTool() {},
            registerFlag() {},
            registerFlagValue() {},
            on() {},
            registerShortcut() {},
        };
        worktreeTaskExtension(pi as never);

        const handler = commands.get("worktree-tasks")?.handler;
        assert.ok(handler, "the extension must register /worktree-tasks");

        const notices: Notice[] = [];
        let selections = 0;
        const actionValues: unknown[] = [];

        const ctx = {
            mode: "tui",
            cwd: root,
            hasUI: true,
            ui: {
                notify(message: string, level: string) {
                    notices.push({ message, level });
                },
                // Task list: the one task, then esc to leave the loop after the
                // action has run.
                async select() {
                    selections += 1;
                    return selections === 1 ? `${ALIAS} (no session)` : null;
                },
                /**
                 * Action menu. The factory builds a real SelectList; render once
                 * to prove the entry point the test relies on is there, then walk
                 * down to "close" and confirm. `done` settles the promise, then
                 * the component is disposed the way pi's non-overlay custom view
                 * does it.
                 */
                custom(factory: Function) {
                    return new Promise((resolve) => {
                        const theme = {
                            fg: (_color: string, text: string) => text,
                            bold: (text: string) => text,
                        };
                        let component: any;
                        const done = (value: unknown) => {
                            actionValues.push(value);
                            resolve(value);
                        };
                        component = factory(
                            { requestRender() {} },
                            theme,
                            {},
                            done,
                        );
                        const rendered = component
                            .render(120)
                            .join("\n");
                        for (const label of [
                            "Status (state / attach)",
                            "Open in VS Code",
                            "Close (remove worktree + kill session)",
                        ]) {
                            assert.ok(
                                rendered.includes(label),
                                `action menu must offer "${label}": ${rendered}`,
                            );
                        }
                        // status, vscode, close: two steps down then enter.
                        for (let i = 0; i < 2; i += 1) {
                            component.handleInput("\u001b[B");
                        }
                        component.handleInput("\r");
                    });
                },
                async confirm() {
                    return false;
                },
                setWidget() {},
                getEditorText: () => "",
                setEditorText() {},
            },
        };

        await handler("", ctx);

        assert.deepEqual(
            actionValues,
            ["close"],
            "the test must be exercising the close action",
        );
        return notices;
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}

const joined = (notices: Notice[]): string =>
    notices.map((notice) => notice.message).join("\n---\n");

test("a readable report names the leftovers", async () => {
    const notices = await runClose(
        `${JSON.stringify({
            success: true,
            worktreePath: "/nowhere",
            leftoverCount: 2,
            leftovers: ["a.txt", "b.txt"],
        })}\n`,
    );

    const text = joined(notices);
    assert.ok(text.includes("2 leftover file(s)"), `count lost: ${text}`);
    assert.ok(text.includes("a.txt") && text.includes("b.txt"), `paths lost: ${text}`);
    assert.equal(
        text.includes("could not be read"),
        false,
        `a readable report must not warn: ${text}`,
    );
});

test("a zero count stays quiet", async () => {
    const notices = await runClose(
        `${JSON.stringify({
            success: true,
            worktreePath: "/nowhere",
            leftoverCount: 0,
            leftovers: [],
        })}\n`,
    );

    const text = joined(notices);
    assert.equal(text.includes("leftover"), false, `nothing to report: ${text}`);
    assert.equal(text.includes("could not be read"), false, `no warning: ${text}`);
});

test("an empty report reads as unknown, not as zero leftovers", async () => {
    const notices = await runClose("");

    const text = joined(notices);
    assert.ok(
        text.includes("cleanup report could not be read"),
        `an unreadable report must say so: ${text}`,
    );
    assert.equal(
        /0 leftover/.test(text),
        false,
        `unknown must not read as zero: ${text}`,
    );
});

test("a malformed report reads as unknown, not as zero leftovers", async () => {
    // The pre-fix shape of the shell's own output: a raw newline inside a JSON
    // string, which is exactly what json_escape used to emit for `a\nb`.
    const notices = await runClose(
        '{"success":true,"worktreePath":"/nowhere","leftoverCount":1,"leftovers":["a\nb"]}\n',
    );

    const text = joined(notices);
    assert.ok(
        text.includes("cleanup report could not be read"),
        `a malformed report must say so: ${text}`,
    );
    assert.equal(
        /0 leftover/.test(text),
        false,
        `unknown must not read as zero: ${text}`,
    );
});

/** json_escape as shipped, so this test cannot drift into testing a copy. */
function shippedJsonEscape(): string {
    const source = readFileSync(WORKTREE_SH, "utf8");
    const match = /json_escape\(\) \{[\s\S]*?\n\}/.exec(source);
    assert.ok(match, "worktree.sh must still define json_escape");
    return match[0];
}

test("json_escape keeps C0 bytes JSON-legal and lossless", () => {
    const fn = shippedJsonEscape();
    const cases = [
        "a\nb",
        "a\rb",
        "a\tb",
        "a\\b",
        'q"q',
        "",
        "line\nend\tx\ry",
        "back\\slash\nand\"quote\"",
    ];

    for (const value of cases) {
        const escaped = execFileSync(
            "bash",
            ["-c", `${fn}\nprintf '%s' "$(json_escape "$1")"`, "bash", value],
            { encoding: "utf8" },
        );
        // Exactly how the script wraps the value into its JSON document.
        assert.equal(
            JSON.parse(`"${escaped}"`),
            value,
            `round trip failed for ${JSON.stringify(value)}: got ${JSON.stringify(escaped)}`,
        );
    }
});

test("clean --json emits parseable JSON for a repo path with a newline", () => {
    const base = mkdtempSync(join(tmpdir(), "wt-esc-"));
    // The worktree path is derived from the repo root, so a newline there
    // reaches json_escape exactly like a leftover file name does.
    const repo = join(base, "repo-newline\nhere");
    try {
        mkdirSync(repo, { recursive: true });
        execFileSync("git", ["init", "--quiet", repo], { encoding: "utf8" });

        const stdout = execFileSync(
            "bash",
            [WORKTREE_SH, "clean", ALIAS, "--force", "--json"],
            { cwd: repo, encoding: "utf8" },
        );

        const report = JSON.parse(stdout);
        assert.equal(report.success, true);
        assert.equal(
            report.worktreePath,
            join(repo, ".worktree", taskUuid(ALIAS)),
            "the path must survive escaping byte for byte",
        );
        assert.equal(report.leftoverCount, 0);
        assert.deepEqual(report.leftovers, []);
    } finally {
        rmSync(base, { recursive: true, force: true });
    }
});
