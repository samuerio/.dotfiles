// git status parse tests: `git status --porcelain=1 -z` reverses the rename and
// copy pair (destination first, original second), so the destination must key
// the status map. Keying the original instead dropped the marker from the
// renamed file and added a phantom entry for the path that no longer exists.
// The browser is driven through /files and the rendered selector is asserted,
// because that text is what the user actually sees.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";

type ExecResult = {
    stdout: string;
    stderr: string;
    code: number;
    killed: boolean;
    truncated: boolean;
};

type Scenario = {
    /** Raw bytes of `git status --porcelain=1 -z`, NUL separators included. */
    status: string;
    /** `git ls-files -z` output. */
    tracked: string;
    /** `git ls-files -z --others --exclude-standard` output. */
    untracked?: string;
    /** Files that must exist on disk for canonicalization to succeed. */
    onDisk: string[];
};

const ok = (stdout: string): ExecResult => ({
    stdout,
    stderr: "",
    code: 0,
    killed: false,
    truncated: false,
});

/**
 * Render the file selector once and return its lines. `custom` is settled with
 * null straight after rendering, which leaves the browser through the
 * "Files cancelled" path, so exactly one selector render is captured.
 */
async function renderSelector(scenario: Scenario): Promise<string[]> {
    // SelectList and Text are built from the theme passed to the factory, but
    // Input() reads the global theme singleton, which throws until this runs.
    initTheme();

    const root = mkdtempSync(join(tmpdir(), "files-status-"));
    try {
        for (const name of scenario.onDisk) {
            writeFileSync(join(root, name), "content\n");
        }

        const pi = {
            async exec(_command: string, args: string[]): Promise<ExecResult> {
                if (args[0] === "rev-parse") return ok(`${root}\n`);
                if (args[0] === "status") return ok(scenario.status);
                if (args[0] === "ls-files" && args.includes("--others")) {
                    return ok(scenario.untracked ?? "");
                }
                if (args[0] === "ls-files") return ok(scenario.tracked);
                throw new Error(`unexpected git invocation: ${args.join(" ")}`);
            },
            registerShortcut() {},
        };

        const { default: filesExtension } = await import("../files.ts");
        const commands = new Map<string, { handler: Function }>();
        const registeredPi = {
            ...pi,
            registerCommand(name: string, definition: { handler: Function }) {
                commands.set(name, definition);
            },
        };
        filesExtension(registeredPi as never);

        const browse = commands.get("files");
        assert.ok(browse, "the extension must register the /files command");

        const lines: string[] = [];
        const ctx = {
            cwd: root,
            hasUI: true,
            sessionManager: { getBranch: () => [] },
            ui: {
                notify() {},
                getEditorText: () => "",
                setEditorText() {},
                async custom(factory: Function) {
                    return new Promise((resolve) => {
                        const theme = {
                            fg: (_color: string, text: string) => text,
                            bold: (text: string) => text,
                        };
                        const component = factory(
                            { requestRender() {} },
                            theme,
                            {},
                            resolve,
                        );
                        lines.push(...component.render(120));
                        resolve(null);
                    });
                },
            },
        };

        await browse.handler("", ctx);
        return lines;
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}

/** Selector labels are `displayPath [status]`, one per rendered line. */
const hasLabel = (lines: string[], label: string): boolean =>
    lines.some((line) => line.includes(label));

test("a renamed file keeps its marker on the destination path", async () => {
    const lines = await renderSelector({
        status: "R  new.txt\0moved.txt\0",
        tracked: "new.txt\0",
        onDisk: ["new.txt"],
    });

    assert.ok(
        hasLabel(lines, "new.txt [R]"),
        `the destination must carry the rename marker: ${JSON.stringify(lines)}`,
    );
    assert.equal(
        hasLabel(lines, "moved.txt"),
        false,
        `the original path must not become an entry: ${JSON.stringify(lines)}`,
    );
});

test("entries after a rename pair still parse", async () => {
    const lines = await renderSelector({
        status: "R  new.txt\0moved.txt\0 M old.txt\0",
        tracked: "new.txt\0old.txt\0",
        onDisk: ["new.txt", "old.txt"],
    });

    assert.ok(hasLabel(lines, "new.txt [R]"), `rename marker lost: ${JSON.stringify(lines)}`);
    assert.ok(
        hasLabel(lines, "old.txt [M]"),
        `the entry after the pair must keep its own status: ${JSON.stringify(lines)}`,
    );
    assert.equal(hasLabel(lines, "moved.txt"), false, "no phantom original path");
});

test("a copied file is keyed on the copy, not the source", async () => {
    const lines = await renderSelector({
        status: "C  copy.txt\0src.txt\0",
        tracked: "copy.txt\0src.txt\0",
        onDisk: ["copy.txt", "src.txt"],
    });

    assert.ok(hasLabel(lines, "copy.txt [C]"), `copy marker lost: ${JSON.stringify(lines)}`);
    // The source stays listed (it is tracked) and carries no marker of its own.
    assert.equal(
        hasLabel(lines, "src.txt [C]"),
        false,
        `the source must not take the copy marker: ${JSON.stringify(lines)}`,
    );
});

test("ordinary status entries are unaffected", async () => {
    const lines = await renderSelector({
        status: " M a.txt\0?? b.txt\0",
        tracked: "a.txt\0",
        untracked: "b.txt\0",
        onDisk: ["a.txt", "b.txt"],
    });

    assert.ok(hasLabel(lines, "a.txt [M]"), `modified marker lost: ${JSON.stringify(lines)}`);
    assert.ok(hasLabel(lines, "b.txt [??]"), `untracked marker lost: ${JSON.stringify(lines)}`);
    assert.equal(lines.length > 0, true, "the selector must render something");
});
