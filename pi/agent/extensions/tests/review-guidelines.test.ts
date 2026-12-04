// Project guidelines are appended to the review prompt, so a guidelines file
// that exists but cannot be read must not be reported as "this project has
// none": the review would silently ignore the project's rules. These tests
// drive the loader and the prompt builder directly; going through /review would
// pull in git target resolution, the session/tree state and the loop-fixing
// flags to assert one string.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
    buildFullReviewPrompt,
    loadProjectReviewGuidelines,
} from "../review.ts";
import type { ReviewTarget } from "../lib/review-target.ts";

const GUIDELINES = "Prefer explicit error handling.\nNever trust user input.";

async function withProject(
    build: (root: string, guidelinesPath: string) => void,
    body: (root: string, guidelinesPath: string) => Promise<void>,
): Promise<void> {
    const root = mkdtempSync(join(tmpdir(), "review-guidelines-"));
    const guidelinesPath = join(root, "REVIEW_GUIDELINES.md");
    try {
        mkdirSync(join(root, ".pi"));
        build(root, guidelinesPath);
        // `await`, not `return`: a bare return runs the finally below before
        // the body settles, deleting the fixture out from under it.
        await body(root, guidelinesPath);
    } finally {
        // Restore read permission first: on POSIX unlink needs write access to
        // the directory, not the file, but the mode would otherwise stay 000
        // for anything that inspects the temp tree (and Windows cares).
        try {
            chmodSync(guidelinesPath, 0o644);
        } catch {
            // The file may legitimately not exist for some cases.
        }
        rmSync(root, { recursive: true, force: true });
    }
}

/** A folder target never shells out, so the fake pi can refuse to exec. */
function fakePi(): ExtensionAPI {
    return {
        exec: async () => {
            throw new Error("no command may run for a folder review");
        },
    } as unknown as ExtensionAPI;
}

const folderTarget: ReviewTarget = { type: "folder", paths: ["src"] };

test("a readable guidelines file is returned trimmed", async () => {
    await withProject(
        (_root, guidelinesPath) => writeFileSync(guidelinesPath, `\n${GUIDELINES}\n\n`),
        async (root) => {
            const result = await loadProjectReviewGuidelines(root);
            assert.equal(result.kind, "text");
            assert.equal(
                result.kind === "text" ? result.text : null,
                GUIDELINES,
            );
        },
    );
});

test("an unreadable guidelines file is reported, not ignored", async () => {
    await withProject(
        (_root, guidelinesPath) => {
            writeFileSync(guidelinesPath, GUIDELINES);
            chmodSync(guidelinesPath, 0o000);
        },
        async (root, guidelinesPath) => {
            const result = await loadProjectReviewGuidelines(root);
            assert.equal(result.kind, "unreadable");
            if (result.kind !== "unreadable") return;
            assert.match(result.warning, /EACCES/);
            assert.ok(
                result.warning.includes(guidelinesPath),
                `warning should name the file: ${result.warning}`,
            );
        },
    );
});

test("a project without a guidelines file stays quiet", async () => {
    await withProject(
        () => {},
        async (root) => {
            const result = await loadProjectReviewGuidelines(root);
            assert.equal(result.kind, "none");
        },
    );
});

test("a whitespace-only file counts as no guidelines", async () => {
    await withProject(
        (_root, guidelinesPath) => writeFileSync(guidelinesPath, " \n\t\n"),
        async (root) => {
            const result = await loadProjectReviewGuidelines(root);
            assert.equal(result.kind, "none");
        },
    );
});

test("the walk still finds guidelines in an ancestor", async () => {
    await withProject(
        (root, guidelinesPath) => {
            writeFileSync(guidelinesPath, GUIDELINES);
            mkdirSync(join(root, "nested", "deeper"), { recursive: true });
        },
        async (root) => {
            const result = await loadProjectReviewGuidelines(
                join(root, "nested", "deeper"),
            );
            assert.equal(result.kind, "text");
            assert.equal(
                result.kind === "text" ? result.text : null,
                GUIDELINES,
            );
        },
    );
});

test("the prompt builder warns the model when guidelines are unreadable", async () => {
    await withProject(
        (_root, guidelinesPath) => {
            writeFileSync(guidelinesPath, GUIDELINES);
            chmodSync(guidelinesPath, 0o000);
        },
        async (root, guidelinesPath) => {
            const { prompt, guidelinesWarning } =
                await buildFullReviewPrompt(fakePi(), root, folderTarget);

            assert.ok(guidelinesWarning, "expected a guidelines warning");
            assert.match(guidelinesWarning, /EACCES/);
            assert.ok(
                prompt.includes(guidelinesWarning),
                "the model must see the same warning the human does",
            );
            assert.ok(
                prompt.includes(guidelinesPath),
                "the prompt should name the unreadable file",
            );
        },
    );
});

test("the prompt builder appends readable guidelines without warning", async () => {
    await withProject(
        (_root, guidelinesPath) => writeFileSync(guidelinesPath, GUIDELINES),
        async (root) => {
            const { prompt, guidelinesWarning } =
                await buildFullReviewPrompt(fakePi(), root, folderTarget);

            assert.equal(guidelinesWarning, undefined);
            assert.ok(prompt.includes(GUIDELINES));
        },
    );
});
