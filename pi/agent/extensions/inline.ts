import {
    type UserMessage,
} from "@earendil-works/pi-ai/compat";
import type {
    ExtensionAPI,
    ExtensionCommandContext,
    ExtensionContext,
    SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { BorderedLoader } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
    extractText,
    resolveWorkerModel,
    workerComplete,
} from "./lib/worker.ts";

type ExtensionUI = ExtensionCommandContext["ui"];

// Absolute path of this extension's own source file. Its PI!:/PI?: occurrences
// live only inside prompt/description strings (self-referential noise), never
// real markers, so the scan excludes the file (see selfExcludeGlobs).
const SELF_PATH = fileURLToPath(import.meta.url);

// Sentinel the extractor returns when the scan holds no genuine markers; it
// carries no <pi-task>, so it falls through the same path as an empty result.
const NO_GENUINE_MARKERS = "NO_GENUINE_MARKERS";

const SYSTEM_PROMPT = `Identify genuine PI!: and PI?: task comments in rg -A6 -n -H output.

Markers are always written above the code they request changes to, so only the lines after the match carry meaning; read the file itself when you need more surrounding code. The input contains rg after-context blocks. A block is the matched line plus the lines printed after it by '-A6', i.e. up to 6 lines after the match, delimited from neighboring blocks by a '--' separator line. Treat a block as the whole span of after-context for its marker, including the '--' separator and any blank line the '-A6' spanning includes.

A genuine marker must:
- Start the text of a code comment.
- Be immediately followed by a change request, slash command, or question.

For each genuine marker, output exactly:

<pi-task file="RELATIVE_PATH" line="MATCH_LINE">
RAW_RG_BLOCK
</pi-task>

Rules:
- Preserve the complete rg block exactly, including path and line prefixes, the '-A6' after-context lines, and the '--' separator line. Do not strip the context lines down to only the matched line.
- Use the matched line's path and scan-time line number.
- Emit one element per marker, in rg order; do not group by file.
- Do not add a type attribute, Markdown, summaries, commentary, or other fields.
- Do not XML-escape or otherwise rewrite the block.

If no genuine markers remain, output exactly:
${NO_GENUINE_MARKERS}`;

const FRAMING_HEADER = `The following PI!: and PI?: markers are tasks from one file. Complete every <pi-task> in order.

For PI!: tasks, complete the work the marker requests; modify files as needed to do so.
For PI?: tasks, do what the marker asks; do not modify the marker's own file except to remove that marker's entire comment block afterwards.

A <pi-hint> inside a task is addressed to you; it is never file content.

After completing each task, remove its entire marker comment block. For /* ... */ comments or consecutive // comment lines, remove the whole block rather than only the marker line.

Only remove the markers listed below; leave markers from other files untouched.`;

// Added to action tasks only, inside the <pi-task> so it sits next to the
// request it qualifies. Measured: the same sentence in the framing header is
// read as background, and the model guesses at vague markers instead.
const PI_ACTION_HINT =
    "<pi-hint>If this request is unclear, ask me instead of guessing.</pi-hint>";

const INLINE_STATE_KEY = "inline-state";

interface InlineTask {
    line: number;
    content: string; // raw rg output block (with path:line: / path-line- prefixes) inside the <pi-task>
    file: string;
    // "question" for PI?: markers, "action" for PI!. Detected from the matched
    // line only: after-context may quote markers that are not this task's.
    kind?: "action" | "question";
}

interface InlineGroup {
    file: string;
    tasks: InlineTask[];
}

interface InlineBatchState {
    groups: InlineGroup[];
    nextIndex: number;
}

// --- State management ---

let inlineState: InlineBatchState | null = null;

function persistState(pi: ExtensionAPI, state: InlineBatchState): void {
    pi.appendEntry(INLINE_STATE_KEY, state);
}

function loadStateFromBranch(branch: SessionEntry[]): InlineBatchState | null {
    for (let i = branch.length - 1; i >= 0; i--) {
        const entry = branch[i];
        if (
            entry.type === "custom" &&
            entry.customType === INLINE_STATE_KEY &&
            entry.data
        ) {
            const s = entry.data as InlineBatchState;
            if (
                s &&
                Array.isArray(s.groups) &&
                typeof s.nextIndex === "number"
            ) {
                return s;
            }
        }
    }
    return null;
}

function reconstructState(ctx: ExtensionContext): void {
    const branch = ctx.sessionManager.getBranch();
    inlineState = loadStateFromBranch(branch);
}

function getCurrentState(ctx: ExtensionContext): InlineBatchState | null {
    if (inlineState === null) {
        reconstructState(ctx);
    }
    return inlineState;
}

function setState(
    newState: InlineBatchState | null,
    pi: ExtensionAPI,
    ui: ExtensionUI,
): void {
    inlineState = newState;
    if (newState) {
        persistState(pi, newState);
    }
    updateInlineStatus(ui);
}

function updateInlineStatus(ui: ExtensionUI): void {
    const s = inlineState;
    // Show status whenever there is a batch with remaining groups.
    // nextIndex = number of groups already handed off (can be 0 right after
    // batch creation). This means (0/N) is possible and acceptable.
    const hasRemaining =
        !!s && s.groups.length > 0 && s.nextIndex < s.groups.length;

    if (!hasRemaining) {
        ui.setStatus("inline", undefined);
        return;
    }
    const label = ui.theme.fg("accent", "inline");
    ui.setStatus("inline", `${label} (${s.nextIndex}/${s.groups.length})`);
}

function parsePiTasks(text: string): InlineTask[] {
    const tasks: InlineTask[] = [];
    // Support both with and without type attribute for robustness during transition
    const regex =
        /<pi-task\s+(?:type="[^"]+"\s+)?file="([^"]+)"\s+line="(\d+)"\s*>([\s\S]*?)<\/pi-task>/g;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
        const file = match[1];
        const line = parseInt(match[2], 10);
        const rawContent = match[3].trim();
        if (file && !isNaN(line) && rawContent) {
            tasks.push({
                line,
                content: rawContent,
                file,
                kind: markerKind(rawContent),
            });
        }
    }
    return tasks;
}

// The matched line is a block's first line, prefixed by rg as path:line:TEXT.
function markerKind(rawContent: string): "action" | "question" {
    const matched = (rawContent.split("\n")[0] ?? "").replace(/^.*?:\d+:/, "");
    return matched.includes("PI?:") ? "question" : "action";
}

// Batches persisted before `kind` existed carry no field; treat those as action
// tasks so the hint still reaches them.
function isActionTask(task: InlineTask): boolean {
    return task.kind !== "question";
}

function groupTasks(tasks: InlineTask[]): InlineGroup[] {
    const byFile = new Map<string, InlineTask[]>();
    for (const t of tasks) {
        const group = byFile.get(t.file);
        if (group) {
            group.push(t);
        } else {
            byFile.set(t.file, [t]);
        }
    }
    // Map iteration keeps the first-appearance order of the files.
    return [...byFile].map(([file, fileTasks]) => ({ file, tasks: fileTasks }));
}

function resolveScanPath(inputPath: string, cwd: string): string {
    if (inputPath === "~") return homedir();
    const expanded = inputPath.startsWith("~/")
        ? join(homedir(), inputPath.slice(2))
        : inputPath;
    return resolve(cwd, expanded);
}

type ScanPathResult =
    | { ok: true; paths: string[]; display: string[] }
    | { ok: false; error: string };

function resolveScanPaths(raw: string[], cwd: string): ScanPathResult {
    const paths: string[] = [];
    const display: string[] = [];
    for (const token of raw) {
        const abs = resolveScanPath(token, cwd);
        if (!existsSync(abs)) {
            return { ok: false, error: `Path not found: ${token}` };
        }
        paths.push(abs);
        display.push(token);
    }
    return { ok: true, paths, display };
}

function formatGroupContent(group: InlineGroup): string {
    const tasksText = group.tasks
        .map(
            (t) =>
                `<pi-task file="${group.file}" line="${t.line}">\n${t.content}\n${
                    isActionTask(t) ? `${PI_ACTION_HINT}\n` : ""
                }</pi-task>`,
        )
        .join("\n\n");
    return `${FRAMING_HEADER}\n\n${tasksText}`;
}

// rg globs telling the scan to skip this extension's own source (SELF_PATH).
// Excluding at scan time is cheaper and more reliable than filtering rg output
// after the fact.
function selfExcludeGlobs(cwd: string): string[] {
    const globs: string[] = [];
    const basename = SELF_PATH.split("/").pop();
    if (basename) globs.push(`!${basename}`);
    const rel = relative(cwd, SELF_PATH);
    if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
        globs.push(`!${rel}`);
    }
    return globs;
}

export default function (pi: ExtensionAPI) {
    // Reconstruct state on session load / tree navigation
    pi.on("session_start", async (_event, ctx) => {
        reconstructState(ctx);
        if (ctx.hasUI) updateInlineStatus(ctx.ui);
    });
    pi.on("session_tree", async (_event, ctx) => {
        reconstructState(ctx);
        if (ctx.hasUI) updateInlineStatus(ctx.ui);
    });

    pi.on("session_shutdown", async (_event, ctx) => {
        if (ctx.hasUI) {
            ctx.ui.setStatus("inline", undefined);
        }
    });

    const handler = async (args: string, ctx: ExtensionCommandContext) => {
        const fail = (message: string): void => {
            ctx.ui.notify(message, "error");
        };

        const trimmedArgs = (args || "").trim();
        const tokens = trimmedArgs.split(/\s+/).filter(Boolean);
        const flags = tokens.filter((t) => t.startsWith("-"));
        const positionals = tokens.filter((t) => !t.startsWith("-"));

        if (!ctx.hasUI) {
            throw new Error("/inline is only supported in TUI mode");
        }

        // Handle control commands first
        if (flags.includes("-l") || flags.includes("--list")) {
            const state = getCurrentState(ctx);
            if (
                !state ||
                !state.groups.length ||
                state.nextIndex >= state.groups.length
            ) {
                ctx.ui.notify("当前没有 inline 分组计划", "info");
                return;
            }
            const lines: string[] = [];
            lines.push(`inline 分组计划（共 ${state.groups.length} 组）：`);
            state.groups.forEach((g, i) => {
                const isNext = i === state.nextIndex;
                const prefix = isNext ? "→ [下一个] " : "[后续] ";
                lines.push(`${prefix}${g.file} (${g.tasks.length} markers)`);
                g.tasks.slice(0, 3).forEach((t) => {
                    const firstLine = t.content.split("\n")[0] || "";
                    lines.push(`  - ${t.line}: ${firstLine.slice(0, 60)}`);
                });
                if (g.tasks.length > 3) lines.push("  ...");
            });
            ctx.ui.notify(lines.join("\n"), "info");
            return;
        }

        if (flags.includes("-r") || flags.includes("--reset")) {
            setState({ groups: [], nextIndex: 0 }, pi, ctx.ui);
            ctx.ui.notify("inline batch 已重置", "info");
            return;
        }

        // plain /inline : smart continue or regenerate
        const state = getCurrentState(ctx);
        updateInlineStatus(ctx.ui);

        // Positional paths => force fresh scan over the given scope
        let scanScope: ScanPathResult | null = null;
        if (positionals.length > 0) {
            scanScope = resolveScanPaths(positionals, ctx.cwd);
            if (!scanScope.ok) {
                return fail(scanScope.error);
            }
        }
        const hasScanPaths = scanScope !== null;

        // Resolve model/auth (needed for describe in regenerate case)
        const resolved = resolveWorkerModel(ctx.cwd, ctx.modelRegistry);
        if (!resolved.ok) {
            return fail(resolved.error);
        }
        const model = resolved.model;
        const workerSpec = resolved.spec;
        const sessionId = ctx.sessionManager.getSessionId();

        const describe = async (
            scan: string,
            signal?: AbortSignal,
        ): Promise<string | null> => {
            const userMessage: UserMessage = {
                role: "user",
                content: [{ type: "text", text: scan }],
                timestamp: Date.now(),
            };
            // One-shot worker call through the shared helper (mechanism notes
            // live on workerComplete in lib/worker.ts).
            const response = await workerComplete(
                model,
                ctx.modelRegistry,
                sessionId,
                { systemPrompt: SYSTEM_PROMPT, messages: [userMessage] },
                { signal },
            );
            if (response.stopReason === "aborted") return null;
            // complete resolves (never throws) on request failures:
            // surface the provider's errorMessage instead of folding the
            // failed response into an "empty result" below.
            if (response.stopReason === "error") {
                throw new Error(
                    `inline describe failed: ${response.errorMessage ?? response.stopReason}`,
                );
            }
            const text = extractText(response).trim();
            if (!text) throw new Error("Empty inline result");
            return text;
        };

        // 1. Check if we can continue from existing state (no scan path given)
        if (!hasScanPaths && state && state.nextIndex < state.groups.length) {
            const group = state.groups[state.nextIndex];
            const content = formatGroupContent(group);

            ctx.ui.notify(
                `inline: 处理文件组 (${state.nextIndex + 1}/${state.groups.length}) - ${group.file} (${group.tasks.length} markers)`,
                "info",
            );
            pi.sendMessage(
                { customType: "inline", content, display: true },
                { triggerTurn: true },
            );

            // advance
            const newState: InlineBatchState = {
                ...state,
                nextIndex: state.nextIndex + 1,
            };
            setState(newState, pi, ctx.ui);
            return;
        }

        // 2. No remaining or no state (or explicit scan path) -> fresh scan + new plan
        // After-context only: PI!:/PI?: markers always sit above the code they
        // ask about, so pre-context lines are pure token waste.
        const rgArgs = ["PI!:|PI\\?:", "-A", "6", "-n", "-H"];
        // Explicit paths bypass .gitignore so ignored dirs (e.g. .pi) can be targeted.
        if (scanScope) rgArgs.push("--no-ignore", ...scanScope.paths);
        // Exclude this extension's own source at scan time: its PI!:/PI?:
        // matches live only inside prompt/description strings (self-referential
        // noise). Filtering here saves describe tokens and removes any risk of
        // the model treating them as tasks that edit the extension itself.
        for (const g of selfExcludeGlobs(ctx.cwd)) {
            rgArgs.push("--glob", g);
        }
        const rg = await pi.exec("rg", rgArgs, { cwd: ctx.cwd });
        if (rg.code !== 0 && rg.code !== 1) {
            return fail(`rg failed (code ${rg.code}): ${rg.stderr.trim()}`);
        }
        const scanOutput = rg.stdout.trim();
        if (!scanOutput) {
            ctx.ui.notify("No PI!:/PI?: markers found", "info");
            setState({ groups: [], nextIndex: 0 }, pi, ctx.ui);
            return;
        }

        // A worker failure used to resolve the same null an Esc produces, so the
        // caller could not tell them apart and reported "Cancelled" right below
        // the describe error. The failure rides out through done: once the
        // component mounts, nothing else can settle this promise.
        const described = await ctx.ui.custom<string | { error: string } | null>(
            (tui, theme, _kb, done) => {
                const loader = new BorderedLoader(
                    tui,
                    theme,
                    "Scanning and describing inline markers...",
                );
                loader.onAbort = () => done(null);
                describe(scanOutput, loader.signal)
                    .then(done)
                    .catch((err) =>
                        done({ error: err instanceof Error ? err.message : String(err) }),
                    );
                return loader;
            },
        );

        if (described === null) {
            ctx.ui.notify("Cancelled", "info");
            return;
        }

        if (typeof described === "object") {
            ctx.ui.notify(`Inline failed: ${described.error}`, "error");
            return;
        }

        const formatted = described;

        if (!formatted) {
            ctx.ui.notify("Empty inline result", "error");
            return;
        }

        // Both the NO_GENUINE_MARKERS sentinel and an output with no parseable
        // <pi-task> land here: nothing genuine was found in the scan.
        const tasks = parsePiTasks(formatted);
        if (tasks.length === 0) {
            ctx.ui.notify("No genuine markers (all matches are docs)", "info");
            setState({ groups: [], nextIndex: 0 }, pi, ctx.ui);
            return;
        }

        const newGroups = groupTasks(tasks);
        const newState: InlineBatchState = { groups: newGroups, nextIndex: 0 };
        setState(newState, pi, ctx.ui);

        // TUI: notify and send first group
        const scopeLabel = scanScope
            ? `（范围 ${scanScope.display.join(" ")}）`
            : "";
        ctx.ui.notify(
            `inline: 开始新批次${scopeLabel}，共 ${newGroups.length} 个文件组`,
            "info",
        );
        const firstGroup = newGroups[0];
        ctx.ui.notify(
            `inline: 处理文件组 (1/${newGroups.length}) - ${firstGroup.file} (${firstGroup.tasks.length} markers)`,
            "info",
        );

        const content = formatGroupContent(firstGroup);
        pi.sendMessage(
            { customType: "inline", content, display: true },
            { triggerTurn: true },
        );

        // advance
        newState.nextIndex = 1;
        setState(newState, pi, ctx.ui);
    };

    pi.registerCommand("inline", {
        description:
            "Process inline PI!:/PI?: markers one file group at a time. Optional positional paths scope a fresh scan; -l/--list, -r/--reset control the batch.",
        handler,
    });
}
