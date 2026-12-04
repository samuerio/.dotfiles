// Patch-path placement tests for the `edit` tool. A hunk whose only content is
// `+` rows is a pure insert; when it also carried an `@@ anchor`, the anchor was
// located purely as a validity check and the insert was hardcoded to the end of
// the file, so an "insert after this line" patch silently appended instead. Two
// anchored inserts in one file additionally came out reversed, because both used
// the same splice index. The tool is driven end to end over real files so the
// assertions cover the content a user would actually get back.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

type EditTool = {
    execute: (
        toolCallId: string,
        params: { text: string },
        signal: undefined,
        onUpdate: undefined,
        ctx: { cwd: string },
    ) => Promise<unknown>;
};

/** Register the extension against a fake host and return the captured tool. */
async function loadEditTool(): Promise<EditTool> {
    const captured: Array<{ name: string }> = [];
    const { default: unifiedEditExtension } = await import("../unified-edit.ts");
    unifiedEditExtension({
        registerTool(tool: { name: string }) {
            captured.push(tool);
        },
    } as never);
    const tool = captured.find((entry) => entry.name === "edit");
    assert.ok(tool, "the extension must register the edit tool");
    return tool as unknown as EditTool;
}

/**
 * Run one patch against a fixture file and return the content afterwards.
 * Fixtures live in their own temp dir so a failed case cannot leak state into
 * the next one.
 */
async function applyPatch(initial: string, patch: string): Promise<string> {
    const tool = await loadEditTool();
    const root = mkdtempSync(join(tmpdir(), "unified-edit-"));
    try {
        const filePath = join(root, "target.ts");
        writeFileSync(filePath, initial);
        await tool.execute("call-1", { text: patch }, undefined, undefined, {
            cwd: root,
        });
        return readFileSync(filePath, "utf8");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}

const patch = (body: string): string =>
    `*** Begin Patch\n*** Update File: target.ts\n${body}\n*** End Patch`;

test("an anchored insert lands directly after the anchor", async () => {
    const initial =
        "line one\nexport function bar() {\n  return 1;\n}\nconst tail = true;\n";
    const result = await applyPatch(
        initial,
        patch("@@ export function bar() {\n+  // inserted after the anchor"),
    );

    assert.equal(
        result,
        "line one\nexport function bar() {\n  // inserted after the anchor\n  return 1;\n}\nconst tail = true;\n",
    );
});

test("two anchored inserts keep their positions and order", async () => {
    const result = await applyPatch(
        "aaa\nbbb\nccc\nddd\n",
        patch("@@ bbb\n+A\n@@ ccc\n+B"),
    );

    assert.equal(result, "aaa\nbbb\nA\nccc\nB\nddd\n");
});

test("an anchor on the last line still appends", async () => {
    const result = await applyPatch("aaa\nbbb\n", patch("@@ bbb\n+X"));

    assert.equal(result, "aaa\nbbb\nX\n");
});

test("an anchored hunk with context and - rows is unchanged", async () => {
    const result = await applyPatch(
        "one\ntwo\nthree\nfour\nfive\n",
        patch("@@ two\n three\n-four\n+FOUR"),
    );

    assert.equal(result, "one\ntwo\nthree\nFOUR\nfive\n");
});

test("a first chunk without an anchor still appends to the file", async () => {
    const result = await applyPatch("aaa\nbbb\n", patch("+APPENDED"));

    assert.equal(result, "aaa\nbbb\nAPPENDED\n");
});

test("a missing anchor throws and leaves the file untouched", async () => {
    const initial = "aaa\n";
    const tool = await loadEditTool();
    const root = mkdtempSync(join(tmpdir(), "unified-edit-"));
    try {
        const filePath = join(root, "target.ts");
        writeFileSync(filePath, initial);
        await assert.rejects(
            tool.execute("call-1", { text: patch("@@ nope\n+X") }, undefined, undefined, {
                cwd: root,
            }),
            /Failed to find context 'nope'/,
        );
        assert.equal(readFileSync(filePath, "utf8"), initial);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
