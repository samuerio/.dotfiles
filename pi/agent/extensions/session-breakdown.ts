/**
 * /session-breakdown
 *
 * Interactive TUI that analyzes ~/.pi/agent/sessions (recursively, *.jsonl) and shows
 * today plus the last 7/30/90 days of:
 * - sessions/day
 * - messages/day
 * - tokens/day (if available)
 * - cost/day (if available)
 * - model breakdown (sessions/messages/tokens + cost)
 *
 * Usage is attributed per message (each entry carries its own timestamp), so a
 * session that spans midnight contributes to both days instead of landing
 * entirely on the day it started.
 *
 * Forked subagent sessions copy their parent's entries verbatim, usage included,
 * so messages are deduplicated by entry id across the whole scan.
 *
 * Graph:
 * - GitHub-contributions-style calendar (weeks x weekdays)
 * - Hue: weighted mix of popular model colors (weighted by the selected metric)
 * - Brightness: selected metric per day (log-scaled)
 * - Today has no calendar to plot, so it gets an hour-of-day chart instead
 */

import type {
    ExtensionAPI,
    ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { BorderedLoader } from "@earendil-works/pi-coding-agent";
import {
    Key,
    matchesKey,
    type Component,
    type TUI,
    truncateToWidth,
    visibleWidth,
} from "@earendil-works/pi-tui";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { createReadStream, type Dirent } from "node:fs";
import readline from "node:readline";

type ModelKey = string; // `${provider}/${model}`
type CwdKey = string; // normalized cwd path
type DowKey = string; // "Mon", "Tue", etc.
type TodKey = string; // "after-midnight", "morning", "afternoon", "evening", "night"
type BreakdownView = "model" | "cwd" | "dow" | "tod";
type MeasurementMode = "sessions" | "messages" | "tokens";

const BREAKDOWN_VIEWS: readonly BreakdownView[] = ["model", "cwd", "dow", "tod"];
const MEASUREMENT_MODES: readonly MeasurementMode[] = [
    "sessions",
    "messages",
    "tokens",
];

const DOW_NAMES: DowKey[] = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

const TOD_BUCKETS: { key: TodKey; label: string; from: number; to: number }[] =
    [
        {
            key: "after-midnight",
            label: "After midnight (0–5)",
            from: 0,
            to: 5,
        },
        { key: "morning", label: "Morning (6–11)", from: 6, to: 11 },
        { key: "afternoon", label: "Afternoon (12–16)", from: 12, to: 16 },
        { key: "evening", label: "Evening (17–21)", from: 17, to: 21 },
        { key: "night", label: "Night (22–23)", from: 22, to: 23 },
    ];

const TOD_LABEL_WIDTH = 22; // widest bucket label is 20 columns

function todBucketForHour(hour: number): TodKey {
    for (const b of TOD_BUCKETS) {
        if (hour >= b.from && hour <= b.to) return b.key;
    }
    return "after-midnight";
}

function todBucketLabel(key: TodKey): string {
    return TOD_BUCKETS.find((b) => b.key === key)?.label ?? key;
}

interface ParsedSession {
    filePath: string;
    startedAt: Date;
    dayKeyLocal: string; // YYYY-MM-DD (local)
    cwd: CwdKey | null;
    dow: DowKey;
    tod: TodKey;
    modelsUsed: Set<ModelKey>;
    messages: number;
    tokens: number;
    totalCost: number;
    costByModel: Map<ModelKey, number>;
    messagesByModel: Map<ModelKey, number>;
    tokensByModel: Map<ModelKey, number>;
    /**
     * Messages and tokens per local hour, keyed by the local day the message
     * itself was written on. Hours are day-native, so merging a session into a
     * range never moves usage between days: a start-day bucket only holds
     * start-day messages, and a spill day owns its own hours.
     */
    hoursByDay: Map<string, HourBuckets>;
    /**
     * Usage from messages that do not fall on the session's start day, keyed by
     * local day ("YYYY-MM-DD"). Cross-midnight sessions are attributed to the
     * days their messages were actually written.
     */
    spillByDay: Map<string, DaySpill>;
}

interface HourBuckets {
    messages: number[]; // 24 slots, index = local hour
    tokens: number[]; // 24 slots, index = local hour
}

interface DaySpill {
    messages: number;
    tokens: number;
    cost: number;
    dow: DowKey; // from the message date itself, never re-derived from the key
    messagesByModel: Map<ModelKey, number>;
    tokensByModel: Map<ModelKey, number>;
    costByModel: Map<ModelKey, number>;
    byTod: Map<TodKey, { messages: number; tokens: number; cost: number }>;
}

interface DayAgg {
    date: Date; // local midnight
    dayKeyLocal: string;
    sessions: number;
    carried: number; // sessions that spilled messages into this day
    messages: number;
    tokens: number;
    totalCost: number;
    byHour: HourBuckets; // the same messages and tokens, split by local hour
    costByModel: Map<ModelKey, number>;
    sessionsByModel: Map<ModelKey, number>;
    messagesByModel: Map<ModelKey, number>;
    tokensByModel: Map<ModelKey, number>;
    sessionsByCwd: Map<CwdKey, number>;
    messagesByCwd: Map<CwdKey, number>;
    tokensByCwd: Map<CwdKey, number>;
    costByCwd: Map<CwdKey, number>;
    sessionsByTod: Map<TodKey, number>;
    messagesByTod: Map<TodKey, number>;
    tokensByTod: Map<TodKey, number>;
    costByTod: Map<TodKey, number>;
}

interface RangeAgg {
    days: DayAgg[];
    dayByKey: Map<string, DayAgg>;
    sessions: number;
    totalMessages: number;
    totalTokens: number;
    totalCost: number;
    modelCost: Map<ModelKey, number>;
    modelSessions: Map<ModelKey, number>; // number of sessions where model was used
    modelMessages: Map<ModelKey, number>;
    modelTokens: Map<ModelKey, number>;
    cwdCost: Map<CwdKey, number>;
    cwdSessions: Map<CwdKey, number>;
    cwdMessages: Map<CwdKey, number>;
    cwdTokens: Map<CwdKey, number>;
    dowCost: Map<DowKey, number>;
    dowSessions: Map<DowKey, number>;
    dowMessages: Map<DowKey, number>;
    dowTokens: Map<DowKey, number>;
    todCost: Map<TodKey, number>;
    todSessions: Map<TodKey, number>;
    todMessages: Map<TodKey, number>;
    todTokens: Map<TodKey, number>;
}

interface RGB {
    r: number;
    g: number;
    b: number;
}

interface BreakdownData {
    generatedAt: Date;
    ranges: Map<number, RangeAgg>;
    palette: {
        modelColors: Map<ModelKey, RGB>;
        otherColor: RGB;
        orderedModels: ModelKey[];
    };
    cwdPalette: {
        cwdColors: Map<CwdKey, RGB>;
        otherColor: RGB;
        orderedCwds: CwdKey[];
    };
    dowPalette: {
        dowColors: Map<DowKey, RGB>;
        orderedDows: DowKey[];
    };
    todPalette: {
        todColors: Map<TodKey, RGB>;
        orderedTods: TodKey[];
    };
}

const SESSION_ROOT = path.join(os.homedir(), ".pi", "agent", "sessions");
const RANGE_DAYS = [1, 7, 30, 90] as const;
// Wider cells for shorter ranges: a 7d graph has far fewer week columns.
const CELL_WIDTH_BY_RANGE: Record<number, number> = { 7: 4, 30: 3, 90: 2 };

type BreakdownProgressPhase = "scan" | "parse" | "finalize";

interface BreakdownProgressState {
    phase: BreakdownProgressPhase;
    foundFiles: number;
    parsedFiles: number;
    totalFiles: number;
    currentFile?: string;
}

function setBorderedLoaderMessage(loader: BorderedLoader, message: string) {
    // BorderedLoader wraps a (Cancellable)Loader which supports setMessage(),
    // but it doesn't expose it publicly. Access the inner loader for progress updates.
    const inner = (loader as any)["loader"]; // eslint-disable-line @typescript-eslint/no-explicit-any
    if (inner && typeof inner.setMessage === "function") {
        inner.setMessage(message);
    }
}

// Dark-ish background and empty cell color (close to GitHub dark)
const DEFAULT_BG: RGB = { r: 13, g: 17, b: 23 };
const EMPTY_CELL_BG: RGB = { r: 22, g: 27, b: 34 };
// Color used for everything outside the top-N palette.
const OTHER_COLOR: RGB = { r: 160, g: 160, b: 160 };

// Default palette (assigned to top models)
const PALETTE: RGB[] = [
    { r: 64, g: 196, b: 99 }, // green
    { r: 47, g: 129, b: 247 }, // blue
    { r: 163, g: 113, b: 247 }, // purple
    { r: 255, g: 159, b: 10 }, // orange
    { r: 244, g: 67, b: 54 }, // red
];

function clamp01(x: number): number {
    return Math.max(0, Math.min(1, x));
}

function lerp(a: number, b: number, t: number): number {
    return a + (b - a) * t;
}

function mixRgb(a: RGB, b: RGB, t: number): RGB {
    return {
        r: Math.round(lerp(a.r, b.r, t)),
        g: Math.round(lerp(a.g, b.g, t)),
        b: Math.round(lerp(a.b, b.b, t)),
    };
}

function weightedMix(colors: Array<{ color: RGB; weight: number }>): RGB {
    let total = 0;
    let r = 0;
    let g = 0;
    let b = 0;
    for (const c of colors) {
        if (!Number.isFinite(c.weight) || c.weight <= 0) continue;
        total += c.weight;
        r += c.color.r * c.weight;
        g += c.color.g * c.weight;
        b += c.color.b * c.weight;
    }
    if (total <= 0) return EMPTY_CELL_BG;
    return {
        r: Math.round(r / total),
        g: Math.round(g / total),
        b: Math.round(b / total),
    };
}

function ansiFg(rgb: RGB, text: string): string {
    return `\x1b[38;2;${rgb.r};${rgb.g};${rgb.b}m${text}\x1b[0m`;
}

function dim(text: string): string {
    return `\x1b[2m${text}\x1b[0m`;
}

function bold(text: string): string {
    return `\x1b[1m${text}\x1b[0m`;
}

function formatCount(n: number): string {
    if (!Number.isFinite(n) || n === 0) return "0";
    if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`;
    return n.toLocaleString("en-US");
}

function formatUsd(cost: number): string {
    if (!Number.isFinite(cost)) return "$0.00";
    if (cost >= 1) return `$${cost.toFixed(2)}`;
    if (cost >= 0.1) return `$${cost.toFixed(3)}`;
    return `$${cost.toFixed(4)}`;
}

/**
 * Abbreviate a path for display. Strategy:
 * - Replace home dir with ~
 * - If still too long, keep first segment + last N segments with … in between
 * Examples:
 *   /Users/mitsuhiko/Development/agent-stuff  →  ~/Development/agent-stuff
 *   /Users/mitsuhiko/Development/minijinja/minijinja-go  →  ~/…/minijinja/minijinja-go
 */
function abbreviatePath(p: string, maxWidth = 40): string {
    const home = os.homedir();
    let display = p;
    if (display.startsWith(home)) {
        display = "~" + display.slice(home.length);
    }
    if (display.length <= maxWidth) return display;

    const parts = display.split("/").filter(Boolean);
    // Always keep the first part (~ or root indicator) and try to keep as many trailing parts as possible
    if (parts.length <= 2) return display;

    const prefix = parts[0]; // typically "~"
    // Try keeping last N parts, increasing until it fits
    for (let keep = parts.length - 1; keep >= 1; keep--) {
        const tail = parts.slice(parts.length - keep);
        const candidate = prefix + "/…/" + tail.join("/");
        if (candidate.length <= maxWidth || keep === 1) return candidate;
    }
    return display;
}

function padRight(s: string, n: number): string {
    const delta = n - s.length;
    return delta > 0 ? s + " ".repeat(delta) : s;
}

function padLeft(s: string, n: number): string {
    const delta = n - s.length;
    return delta > 0 ? " ".repeat(delta) + s : s;
}

function bump<K>(counts: Map<K, number>, key: K, by: number): void {
    counts.set(key, (counts.get(key) ?? 0) + by);
}

/** Add every entry of `from` onto each target map, scaled by `sign`. */
function bumpInto<K>(
    from: Map<K, number>,
    targets: Array<Map<K, number>>,
    sign = 1,
): void {
    for (const [key, value] of from) {
        for (const target of targets) bump(target, key, value * sign);
    }
}

function toLocalDayKey(d: Date): string {
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd}`;
}

function emptyHourBuckets(): HourBuckets {
    return { messages: new Array(24).fill(0), tokens: new Array(24).fill(0) };
}

/** Add one day's hour buckets onto another. Missing buckets are skipped. */
function mergeHourBuckets(
    into: HourBuckets,
    from: HourBuckets | undefined,
): void {
    if (!from) return;
    for (let hour = 0; hour < 24; hour++) {
        const messages = from.messages[hour] ?? 0;
        const tokens = from.tokens[hour] ?? 0;
        if (messages > 0) into.messages[hour] += messages;
        if (tokens > 0) into.tokens[hour] += tokens;
    }
}

function localMidnight(d: Date): Date {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
}

function addDaysLocal(d: Date, days: number): Date {
    const x = new Date(d);
    x.setDate(x.getDate() + days);
    return x;
}

function countDaysInclusiveLocal(start: Date, end: Date): number {
    // Avoid ms-based day math because DST transitions can make a “day” 23/25h in local time.
    let n = 0;
    for (let d = new Date(start); d <= end; d = addDaysLocal(d, 1)) n++;
    return n;
}

function mondayIndex(date: Date): number {
    // Mon=0 .. Sun=6
    return (date.getDay() + 6) % 7;
}

function modelKeyFromParts(
    provider?: unknown,
    model?: unknown,
): ModelKey | null {
    const p = typeof provider === "string" ? provider.trim() : "";
    const m = typeof model === "string" ? model.trim() : "";
    if (!p && !m) return null;
    if (!p) return m;
    if (!m) return p;
    return `${p}/${m}`;
}

function normalizedLowerString(value: unknown): string {
    return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function isFauxModelReference(parts: {
    api?: unknown;
    provider?: unknown;
    model?: unknown;
    modelId?: unknown;
}): boolean {
    // pi-ai's test/mock provider is registered as api "faux:<random>" with provider "faux"
    // and default model ids like "faux-1".  It can emit token estimates, but those are
    // synthetic and should not affect real session usage breakdowns.
    const api = normalizedLowerString(parts.api);
    if (api === "faux" || api.startsWith("faux:")) return true;
    if (normalizedLowerString(parts.provider) === "faux") return true;

    const model = normalizedLowerString(parts.model ?? parts.modelId);
    return model === "faux" || model.startsWith("faux-");
}

function parseSessionStartFromFilename(name: string): Date | null {
    // Example: 2026-02-02T21-52-28-774Z_<uuid>.jsonl
    const m = name.match(
        /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z_/,
    );
    if (!m) return null;
    const iso = `${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`;
    const d = new Date(iso);
    return Number.isFinite(d.getTime()) ? d : null;
}

function extractProviderModelAndUsage(obj: any): {
    api?: any;
    provider?: any;
    model?: any;
    modelId?: any;
    usage?: any;
} {
    // Session format varies across versions.
    // - Newer: { provider, model, usage } on the message wrapper
    // - Older: { message: { provider, model, usage } }
    const msg = obj?.message;
    return {
        api: obj?.api ?? msg?.api,
        provider: obj?.provider ?? msg?.provider,
        model: obj?.model ?? msg?.model,
        modelId: obj?.modelId ?? msg?.modelId,
        usage: obj?.usage ?? msg?.usage,
    };
}

function readFiniteNumber(value: unknown): number {
    if (typeof value === "number") return Number.isFinite(value) ? value : 0;
    if (typeof value === "string") {
        const n = Number(value);
        return Number.isFinite(n) ? n : 0;
    }
    return 0;
}

function extractCostTotal(usage: any): number {
    if (!usage) return 0;
    const c = usage?.cost;
    if (typeof c === "object" && c !== null) return readFiniteNumber(c.total);
    return readFiniteNumber(c);
}

function extractTokensTotal(usage: any): number {
    // Usage format varies across providers and pi versions.
    // We try a few common shapes:
    // - { totalTokens }
    // - { total_tokens }
    // - { promptTokens, completionTokens }
    // - { prompt_tokens, completion_tokens }
    // - { input_tokens, output_tokens }
    // - { inputTokens, outputTokens }
    // - { tokens: number | { total } }
    if (!usage) return 0;

    // direct totals
    const direct =
        readFiniteNumber(usage?.totalTokens) ||
        readFiniteNumber(usage?.total_tokens) ||
        readFiniteNumber(usage?.tokens) ||
        readFiniteNumber(usage?.tokenCount) ||
        readFiniteNumber(usage?.token_count);
    if (direct > 0) return direct;

    // nested tokens object
    const nested =
        readFiniteNumber(usage?.tokens?.total) ||
        readFiniteNumber(usage?.tokens?.totalTokens) ||
        readFiniteNumber(usage?.tokens?.total_tokens);
    if (nested > 0) return nested;

    // sum of parts
    const a =
        readFiniteNumber(usage?.promptTokens) ||
        readFiniteNumber(usage?.prompt_tokens) ||
        readFiniteNumber(usage?.inputTokens) ||
        readFiniteNumber(usage?.input_tokens);
    const b =
        readFiniteNumber(usage?.completionTokens) ||
        readFiniteNumber(usage?.completion_tokens) ||
        readFiniteNumber(usage?.outputTokens) ||
        readFiniteNumber(usage?.output_tokens);
    const sum = a + b;
    return sum > 0 ? sum : 0;
}

/** mtime in ms, or null when the file cannot be stat'ed. */
async function fileMtime(filePath: string): Promise<number | null> {
    try {
        return (await fs.stat(filePath)).mtimeMs;
    } catch {
        return null;
    }
}

async function walkSessionFiles(
    root: string,
    startCutoffLocal: Date,
    signal?: AbortSignal,
    onFound?: (found: number) => void,
    activityCutoff?: Date,
): Promise<string[]> {
    const out: string[] = [];
    const stack: string[] = [root];
    const record = (p: string) => {
        out.push(p);
        if (onFound && out.length % 10 === 0) onFound(out.length);
    };
    while (stack.length) {
        if (signal?.aborted) break;
        const dir = stack.pop()!;
        let entries: Dirent[] = [];
        try {
            entries = await fs.readdir(dir, { withFileTypes: true });
        } catch {
            continue;
        }

        for (const ent of entries) {
            if (signal?.aborted) break;
            const p = path.join(dir, ent.name);
            if (ent.isDirectory()) {
                stack.push(p);
                continue;
            }
            if (!ent.isFile() || !ent.name.endsWith(".jsonl")) continue;

            // Prefer filename timestamp, else fall back to mtime.
            const startedAt = parseSessionStartFromFilename(ent.name);
            if (startedAt) {
                if (localMidnight(startedAt) >= startCutoffLocal) {
                    record(p);
                    continue;
                }
                // A session started before the window can still hold messages
                // inside it; mtime tells us whether it stayed active.
                if (!activityCutoff) continue;
                const mtime = await fileMtime(p);
                if (mtime !== null && mtime >= activityCutoff.getTime()) {
                    record(p);
                }
                continue;
            }

            // mtime is the only signal available here, so it has to satisfy
            // whichever cutoff is the stricter one for this call.
            const cutoff = activityCutoff ?? startCutoffLocal;
            const mtime = await fileMtime(p);
            if (mtime !== null && localMidnight(new Date(mtime)) >= cutoff) {
                record(p);
            }
        }
    }
    onFound?.(out.length);
    return out;
}

async function parseSessionFile(
    filePath: string,
    signal?: AbortSignal,
    seenMessageIds?: Set<string>,
): Promise<ParsedSession | null> {
    const fileName = path.basename(filePath);
    let startedAt = parseSessionStartFromFilename(fileName);
    let currentModel: ModelKey | null = null;
    let currentModelIsFaux = false;
    let cwd: CwdKey | null = null;

    const modelsUsed = new Set<ModelKey>();
    let messages = 0;
    let tokens = 0;
    let totalCost = 0;
    const costByModel = new Map<ModelKey, number>();
    const messagesByModel = new Map<ModelKey, number>();
    const tokensByModel = new Map<ModelKey, number>();

    // The start day comes from the filename timestamp; the y/m/d parts are kept
    // around so the per-message check is three integer compares.
    const startDayKey = startedAt ? toLocalDayKey(startedAt) : null;
    const startYear = startedAt?.getFullYear();
    const startMonth = startedAt?.getMonth();
    const startDate = startedAt?.getDate();
    const spillByDay = new Map<string, DaySpill>();
    const hoursByDay = new Map<string, HourBuckets>();

    // Hours are recorded per message day, never per session start day, so the
    // range merge is a plain union: no residual arithmetic, and a spill day
    // keeps the hours its messages actually happened in.
    const recordHour = (dayKey: string, hour: number, tok: number): void => {
        let buckets = hoursByDay.get(dayKey);
        if (!buckets) {
            buckets = emptyHourBuckets();
            hoursByDay.set(dayKey, buckets);
        }
        buckets.messages[hour] += 1;
        if (tok > 0) buckets.tokens[hour] += tok;
    };

    const recordSpill = (
        msgDate: Date,
        model: ModelKey,
        tok: number,
        cost: number,
    ): void => {
        const dayKey = toLocalDayKey(msgDate);
        let spill = spillByDay.get(dayKey);
        if (!spill) {
            spill = {
                messages: 0,
                tokens: 0,
                cost: 0,
                dow: DOW_NAMES[mondayIndex(msgDate)]!,
                messagesByModel: new Map(),
                tokensByModel: new Map(),
                costByModel: new Map(),
                byTod: new Map(),
            };
            spillByDay.set(dayKey, spill);
        }

        spill.messages += 1;
        bump(spill.messagesByModel, model, 1);
        if (tok > 0) {
            spill.tokens += tok;
            bump(spill.tokensByModel, model, tok);
        }
        if (cost > 0) {
            spill.cost += cost;
            bump(spill.costByModel, model, cost);
        }

        const bucket = todBucketForHour(msgDate.getHours());
        let todEntry = spill.byTod.get(bucket);
        if (!todEntry) {
            todEntry = { messages: 0, tokens: 0, cost: 0 };
            spill.byTod.set(bucket, todEntry);
        }
        todEntry.messages += 1;
        if (tok > 0) todEntry.tokens += tok;
        if (cost > 0) todEntry.cost += cost;
    };

    const stream = createReadStream(filePath, { encoding: "utf8" });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

    try {
        for await (const line of rl) {
            if (signal?.aborted) {
                rl.close();
                stream.destroy();
                return null;
            }
            if (!line) continue;
            let obj: any;
            try {
                obj = JSON.parse(line);
            } catch {
                continue;
            }

            if (obj?.type === "session") {
                if (!startedAt && typeof obj?.timestamp === "string") {
                    const d = new Date(obj.timestamp);
                    if (Number.isFinite(d.getTime())) startedAt = d;
                }
                if (typeof obj?.cwd === "string" && obj.cwd.trim()) {
                    cwd = obj.cwd.trim();
                }
                continue;
            }

            if (obj?.type === "model_change") {
                if (
                    isFauxModelReference({
                        api: obj.api,
                        provider: obj.provider,
                        modelId: obj.modelId,
                    })
                ) {
                    currentModel = null;
                    currentModelIsFaux = true;
                    continue;
                }

                const mk = modelKeyFromParts(obj.provider, obj.modelId);
                currentModel = mk;
                currentModelIsFaux = false;
                if (mk) {
                    modelsUsed.add(mk);
                }
                continue;
            }

            if (obj?.type !== "message") continue;

            const { api, provider, model, modelId, usage } =
                extractProviderModelAndUsage(obj);
            const explicitMk =
                modelKeyFromParts(provider, model) ??
                modelKeyFromParts(provider, modelId);
            if (isFauxModelReference({ api, provider, model, modelId })) {
                currentModel = null;
                currentModelIsFaux = true;
                continue;
            }
            if (!explicitMk && currentModelIsFaux) continue;

            const mk = explicitMk ?? currentModel ?? "unknown";
            if (explicitMk) {
                currentModel = explicitMk;
                currentModelIsFaux = false;
            }

            // Forks copy parent entries verbatim (`SessionManager.forkFrom`
            // re-serializes every entry, keeping its id, timestamp and usage),
            // so one message id can appear in several files. Count each id
            // once, whichever copy is parsed first.
            //
            // The id is only 8 hex digits (`generateId()` slices a uuid), so
            // unrelated sessions can collide. Measured on ~100k messages: one
            // collision, and its two messages both had zero usage. Widening the
            // key to payload equality would instead miss copies whose usage
            // differs, which is the failure this de-duplication exists to stop.
            const messageId = typeof obj?.id === "string" ? obj.id : null;
            if (messageId !== null && seenMessageIds !== undefined) {
                if (seenMessageIds.has(messageId)) continue;
                seenMessageIds.add(messageId);
            }

            modelsUsed.add(mk);

            messages += 1;
            bump(messagesByModel, mk, 1);

            const tok = extractTokensTotal(usage);
            if (tok > 0) {
                tokens += tok;
                bump(tokensByModel, mk, tok);
            }

            const cost = extractCostTotal(usage);
            if (cost > 0) {
                totalCost += cost;
                bump(costByModel, mk, cost);
            }

            // Attribute usage to the day and hour the message was written. The
            // common case (same day as the session start) costs three integer
            // compares and no day-key formatting.
            const raw = obj?.timestamp;
            const parsed = typeof raw === "string" ? new Date(raw) : null;
            if (parsed && Number.isFinite(parsed.getTime())) {
                const offStartDay =
                    startDayKey === null ||
                    parsed.getFullYear() !== startYear ||
                    parsed.getMonth() !== startMonth ||
                    parsed.getDate() !== startDate;
                // Without a start day every message keys by its own date, which
                // is also what a spill message does.
                const dayKey = offStartDay
                    ? toLocalDayKey(parsed)
                    : startDayKey;
                recordHour(dayKey, parsed.getHours(), tok);
                if (offStartDay && startDayKey !== null) {
                    recordSpill(parsed, mk, tok, cost);
                }
            }
        }
    } finally {
        rl.close();
        stream.destroy();
    }

    if (!startedAt) return null;
    // Messages carry every token and cost, so a message-less session is only
    // worth keeping when it recorded a model change.
    if (messages === 0 && modelsUsed.size === 0) return null;
    const dayKeyLocal = toLocalDayKey(startedAt);
    const dow = DOW_NAMES[mondayIndex(startedAt)];
    const tod = todBucketForHour(startedAt.getHours());
    return {
        filePath,
        startedAt,
        dayKeyLocal,
        cwd,
        dow,
        tod,
        modelsUsed,
        messages,
        tokens,
        totalCost,
        costByModel,
        messagesByModel,
        tokensByModel,
        hoursByDay,
        spillByDay,
    };
}

function buildRangeAgg(days: number, now: Date): RangeAgg {
    const end = localMidnight(now);
    const start = addDaysLocal(end, -(days - 1));
    const outDays: DayAgg[] = [];
    const dayByKey = new Map<string, DayAgg>();

    for (let i = 0; i < days; i++) {
        const d = addDaysLocal(start, i);
        const dayKeyLocal = toLocalDayKey(d);
        const day: DayAgg = {
            date: d,
            dayKeyLocal,
            sessions: 0,
            carried: 0,
            messages: 0,
            tokens: 0,
            totalCost: 0,
            byHour: emptyHourBuckets(),
            costByModel: new Map(),
            sessionsByModel: new Map(),
            messagesByModel: new Map(),
            tokensByModel: new Map(),
            sessionsByCwd: new Map(),
            messagesByCwd: new Map(),
            tokensByCwd: new Map(),
            costByCwd: new Map(),
            sessionsByTod: new Map(),
            messagesByTod: new Map(),
            tokensByTod: new Map(),
            costByTod: new Map(),
        };
        outDays.push(day);
        dayByKey.set(dayKeyLocal, day);
    }

    return {
        days: outDays,
        dayByKey,
        sessions: 0,
        totalMessages: 0,
        totalTokens: 0,
        totalCost: 0,
        modelCost: new Map(),
        modelSessions: new Map(),
        modelMessages: new Map(),
        modelTokens: new Map(),
        cwdCost: new Map(),
        cwdSessions: new Map(),
        cwdMessages: new Map(),
        cwdTokens: new Map(),
        dowCost: new Map(),
        dowSessions: new Map(),
        dowMessages: new Map(),
        dowTokens: new Map(),
        todCost: new Map(),
        todSessions: new Map(),
        todMessages: new Map(),
        todTokens: new Map(),
    };
}

function addSessionToRange(
    range: RangeAgg,
    session: ParsedSession,
    includeStart: boolean,
): void {
    // Spill days are not always after the start day: branched or re-saved
    // sessions can carry messages with earlier timestamps. The start-day share
    // therefore sheds every spilled message, and only the part inside this
    // range comes back on its own days. Subtracting just the in-range part
    // would push out-of-range messages onto the start day and inflate it.
    let spillMessages = 0;
    let spillTokens = 0;
    let spillCost = 0;
    const spillInRange: Array<[string, DaySpill]> = [];
    for (const [dayKey, spill] of session.spillByDay) {
        spillMessages += spill.messages;
        spillTokens += spill.tokens;
        spillCost += spill.cost;
        if (range.dayByKey.has(dayKey)) spillInRange.push([dayKey, spill]);
    }

    if (includeStart) {
        const day = range.dayByKey.get(session.dayKeyLocal)!;
        const startMessages = session.messages - spillMessages;
        const startTokens = session.tokens - spillTokens;
        const startCost = session.totalCost - spillCost;

        range.sessions += 1;
        day.sessions += 1;
        range.totalMessages += startMessages;
        range.totalTokens += startTokens;
        range.totalCost += startCost;
        day.messages += startMessages;
        day.tokens += startTokens;
        day.totalCost += startCost;
        // Hour buckets are already day-native, so the start day contributes its
        // own hours and nothing has to be shed from them.
        mergeHourBuckets(day.byHour, session.hoursByDay.get(session.dayKeyLocal));

        // Sessions-per-model counts presence, not messages.
        for (const model of session.modelsUsed) {
            bump(day.sessionsByModel, model, 1);
            bump(range.modelSessions, model, 1);
        }

        // Per-model values also shed the part that moved to spill days.
        const startMessagesByModel = new Map(session.messagesByModel);
        const startTokensByModel = new Map(session.tokensByModel);
        const startCostByModel = new Map(session.costByModel);
        for (const spill of session.spillByDay.values()) {
            bumpInto(spill.messagesByModel, [startMessagesByModel], -1);
            bumpInto(spill.tokensByModel, [startTokensByModel], -1);
            bumpInto(spill.costByModel, [startCostByModel], -1);
        }

        bumpInto(startMessagesByModel, [
            day.messagesByModel,
            range.modelMessages,
        ]);
        bumpInto(startTokensByModel, [day.tokensByModel, range.modelTokens]);
        bumpInto(startCostByModel, [day.costByModel, range.modelCost]);

        const cwd = session.cwd;
        if (cwd) {
            bump(day.sessionsByCwd, cwd, 1);
            bump(range.cwdSessions, cwd, 1);
            bump(day.messagesByCwd, cwd, startMessages);
            bump(range.cwdMessages, cwd, startMessages);
            bump(day.tokensByCwd, cwd, startTokens);
            bump(range.cwdTokens, cwd, startTokens);
            bump(day.costByCwd, cwd, startCost);
            bump(range.cwdCost, cwd, startCost);
        }

        // Day-of-week is range-only: every day already belongs to exactly one weekday.
        const dow = session.dow;
        bump(range.dowSessions, dow, 1);
        bump(range.dowMessages, dow, startMessages);
        bump(range.dowTokens, dow, startTokens);
        bump(range.dowCost, dow, startCost);

        const tod = session.tod;
        bump(day.sessionsByTod, tod, 1);
        bump(day.messagesByTod, tod, startMessages);
        bump(day.tokensByTod, tod, startTokens);
        bump(day.costByTod, tod, startCost);
        bump(range.todSessions, tod, 1);
        bump(range.todMessages, tod, startMessages);
        bump(range.todTokens, tod, startTokens);
        bump(range.todCost, tod, startCost);
    }

    // Spill contributes values only: no presence counter may move here, or the
    // sessions tables would divide by a total they no longer match.
    for (const [dayKey, spill] of spillInRange) {
        const day = range.dayByKey.get(dayKey)!;
        day.carried += 1;
        range.totalMessages += spill.messages;
        range.totalTokens += spill.tokens;
        range.totalCost += spill.cost;
        day.messages += spill.messages;
        day.tokens += spill.tokens;
        day.totalCost += spill.cost;
        mergeHourBuckets(day.byHour, session.hoursByDay.get(dayKey));

        bumpInto(spill.messagesByModel, [
            day.messagesByModel,
            range.modelMessages,
        ]);
        bumpInto(spill.tokensByModel, [day.tokensByModel, range.modelTokens]);
        bumpInto(spill.costByModel, [day.costByModel, range.modelCost]);

        const cwd = session.cwd;
        if (cwd) {
            bump(day.messagesByCwd, cwd, spill.messages);
            bump(range.cwdMessages, cwd, spill.messages);
            bump(day.tokensByCwd, cwd, spill.tokens);
            bump(range.cwdTokens, cwd, spill.tokens);
            bump(day.costByCwd, cwd, spill.cost);
            bump(range.cwdCost, cwd, spill.cost);
        }

        for (const [tod, entry] of spill.byTod) {
            bump(day.messagesByTod, tod, entry.messages);
            bump(day.tokensByTod, tod, entry.tokens);
            bump(day.costByTod, tod, entry.cost);
            bump(range.todMessages, tod, entry.messages);
            bump(range.todTokens, tod, entry.tokens);
            bump(range.todCost, tod, entry.cost);
        }

        bump(range.dowMessages, spill.dow, spill.messages);
        bump(range.dowTokens, spill.dow, spill.tokens);
        bump(range.dowCost, spill.dow, spill.cost);
    }
}

function sortMapByValueDesc<K extends string>(
    m: Map<K, number>,
): Array<{ key: K; value: number }> {
    return [...m.entries()]
        .map(([key, value]) => ({ key, value }))
        .sort((a, b) => b.value - a.value);
}

function pickByKind<T>(
    kind: MeasurementMode,
    values: { sessions: T; messages: T; tokens: T },
): T {
    if (kind === "tokens") return values.tokens;
    if (kind === "messages") return values.messages;
    return values.sessions;
}

type KindMaps<K extends string> = {
    sessions: Map<K, number>;
    messages: Map<K, number>;
    tokens: Map<K, number>;
};

/**
 * The per-group map plus range total that the active metric resolves to. `kind`
 * is the already-resolved metric from graphMetricForRange.
 */
function metricSlice<K extends string>(
    kind: MeasurementMode,
    maps: KindMaps<K>,
    range: RangeAgg,
): { values: Map<K, number>; total: number } {
    return {
        values: maps[kind],
        total: pickByKind(kind, {
            sessions: range.sessions,
            messages: range.totalMessages,
            tokens: range.totalTokens,
        }),
    };
}

function cycle<T>(items: readonly T[], current: T, step: number): T {
    const index = Math.max(0, items.indexOf(current));
    return items[(index + items.length + step) % items.length] ?? items[0]!;
}

/** Prefer cost when any cost exists, else tokens, else messages, else sessions. */
function popularityMap<K extends string>(
    cost: Map<K, number>,
    byKind: KindMaps<K>,
    range: RangeAgg,
): Map<K, number> {
    const costSum = [...cost.values()].reduce((a, b) => a + b, 0);
    if (costSum > 0) return cost;
    if (range.totalTokens > 0) return byKind.tokens;
    if (range.totalMessages > 0) return byKind.messages;
    return byKind.sessions;
}

function topPalette<K extends string>(
    popularity: Map<K, number>,
    topN: number,
): { colors: Map<K, RGB>; ordered: K[] } {
    const ordered = sortMapByValueDesc(popularity)
        .slice(0, topN)
        .map((entry) => entry.key);
    const colors = new Map<K, RGB>();
    ordered.forEach((key, i) => colors.set(key, PALETTE[i % PALETTE.length]));
    return { colors, ordered };
}

function chooseModelPalette(
    range30: RangeAgg,
    topN = 4,
): BreakdownData["palette"] {
    const popularity = popularityMap(
        range30.modelCost,
        {
            sessions: range30.modelSessions,
            messages: range30.modelMessages,
            tokens: range30.modelTokens,
        },
        range30,
    );
    const { colors, ordered } = topPalette(popularity, topN);
    return {
        modelColors: colors,
        otherColor: OTHER_COLOR,
        orderedModels: ordered,
    };
}

function chooseCwdPalette(
    range30: RangeAgg,
    topN = 4,
): BreakdownData["cwdPalette"] {
    const popularity = popularityMap(
        range30.cwdCost,
        {
            sessions: range30.cwdSessions,
            messages: range30.cwdMessages,
            tokens: range30.cwdTokens,
        },
        range30,
    );
    const { colors, ordered } = topPalette(popularity, topN);
    return {
        cwdColors: colors,
        otherColor: OTHER_COLOR,
        orderedCwds: ordered,
    };
}

// Fixed palette for day-of-week: weekdays get cool tones, weekend gets warm
const DOW_PALETTE: RGB[] = [
    { r: 47, g: 129, b: 247 }, // Mon – blue
    { r: 64, g: 196, b: 99 }, // Tue – green
    { r: 163, g: 113, b: 247 }, // Wed – purple
    { r: 47, g: 175, b: 200 }, // Thu – teal
    { r: 100, g: 200, b: 150 }, // Fri – mint
    { r: 255, g: 159, b: 10 }, // Sat – orange
    { r: 244, g: 67, b: 54 }, // Sun – red
];

function buildDowPalette(): {
    dowColors: Map<DowKey, RGB>;
    orderedDows: DowKey[];
} {
    const dowColors = new Map<DowKey, RGB>();
    for (let i = 0; i < DOW_NAMES.length; i++) {
        dowColors.set(DOW_NAMES[i], DOW_PALETTE[i]);
    }
    return { dowColors, orderedDows: [...DOW_NAMES] };
}

// Fixed palette for time-of-day buckets
const TOD_PALETTE: Map<TodKey, RGB> = new Map([
    ["after-midnight", { r: 100, g: 60, b: 180 }], // deep purple
    ["morning", { r: 255, g: 200, b: 50 }], // golden yellow
    ["afternoon", { r: 64, g: 196, b: 99 }], // green
    ["evening", { r: 47, g: 129, b: 247 }], // blue
    ["night", { r: 60, g: 40, b: 140 }], // dark indigo
]);

function buildTodPalette(): {
    todColors: Map<TodKey, RGB>;
    orderedTods: TodKey[];
} {
    const todColors = new Map<TodKey, RGB>();
    const orderedTods: TodKey[] = [];
    for (const b of TOD_BUCKETS) {
        const c = TOD_PALETTE.get(b.key);
        if (c) todColors.set(b.key, c);
        orderedTods.push(b.key);
    }
    return { todColors, orderedTods };
}

function dayBreakdownMaps(day: DayAgg, view: BreakdownView): KindMaps<string> {
    switch (view) {
        case "tod":
            return {
                sessions: day.sessionsByTod,
                messages: day.messagesByTod,
                tokens: day.tokensByTod,
            };
        case "cwd":
            return {
                sessions: day.sessionsByCwd,
                messages: day.messagesByCwd,
                tokens: day.tokensByCwd,
            };
        default:
            return {
                sessions: day.sessionsByModel,
                messages: day.messagesByModel,
                tokens: day.tokensByModel,
            };
    }
}

/** Pick the per-day map to mix colors from, falling back when a metric is empty. */
function dayMixMap(
    day: DayAgg,
    view: BreakdownView,
    mode: MeasurementMode,
): Map<string, number> {
    const maps = dayBreakdownMaps(day, view);
    if (mode === "tokens" && day.tokens > 0) return maps.tokens;
    if (mode !== "sessions" && day.messages > 0) return maps.messages;
    return maps.sessions;
}

function dayMixedColor(
    day: DayAgg,
    colorMap: Map<string, RGB>,
    otherColor: RGB,
    mode: MeasurementMode,
    view: BreakdownView = "model",
): RGB {
    // For dow, each day IS a single dow, so use the dow color directly.
    if (view === "dow") {
        return colorMap.get(DOW_NAMES[mondayIndex(day.date)]) ?? otherColor;
    }

    const parts: Array<{ color: RGB; weight: number }> = [];
    let otherWeight = 0;
    for (const [key, weight] of dayMixMap(day, view, mode)) {
        const color = colorMap.get(key);
        if (color) parts.push({ color, weight });
        else otherWeight += weight;
    }
    if (otherWeight > 0) parts.push({ color: otherColor, weight: otherWeight });
    return weightedMix(parts);
}

function graphMetricForRange(
    range: RangeAgg,
    mode: MeasurementMode,
): { kind: MeasurementMode; denom: number } {
    if (mode === "tokens") {
        const max = Math.max(0, ...range.days.map((d) => d.tokens));
        if (max > 0) return { kind: "tokens", denom: Math.log1p(max) };
    }
    // Fall back when the requested metric has no data in this range.
    if (mode !== "sessions") {
        const max = Math.max(0, ...range.days.map((d) => d.messages));
        if (max > 0) return { kind: "messages", denom: Math.log1p(max) };
    }
    const max = Math.max(0, ...range.days.map((d) => d.sessions));
    return { kind: "sessions", denom: Math.log1p(max) };
}

/**
 * The calendar grid always starts on a Monday and holds whole weeks, so the
 * rendered cell count is a superset of the range's own days.
 */
function gridBoundsForRange(range: RangeAgg): {
    gridStart: Date;
    weeks: number;
} {
    const days = range.days;
    const start = days[0].date;
    const end = days[days.length - 1].date;
    const gridStart = addDaysLocal(start, -mondayIndex(start));
    const gridEnd = addDaysLocal(end, 6 - mondayIndex(end));
    return {
        gridStart,
        weeks: Math.ceil(countDaysInclusiveLocal(gridStart, gridEnd) / 7),
    };
}

function renderGraphLines(
    range: RangeAgg,
    colorMap: Map<string, RGB>,
    otherColor: RGB,
    mode: MeasurementMode,
    options?: { cellWidth?: number; gap?: number },
    view: BreakdownView = "model",
): string[] {
    const days = range.days;
    const start = days[0].date;
    const end = days[days.length - 1].date;
    const { gridStart, weeks } = gridBoundsForRange(range);

    const cellWidth = Math.max(1, Math.floor(options?.cellWidth ?? 1));
    const gap = Math.max(0, Math.floor(options?.gap ?? 1));
    const block = "█".repeat(cellWidth);
    const gapStr = " ".repeat(gap);

    const { kind, denom } = graphMetricForRange(range, mode);

    // Label only Mon/Wed/Fri like GitHub (saves space)
    const labelByRow = new Map<number, string>([
        [0, "Mon"],
        [2, "Wed"],
        [4, "Fri"],
    ]);

    const lines: string[] = [];
    for (let row = 0; row < 7; row++) {
        const label = labelByRow.get(row);
        let line = label ? padRight(label, 3) + " " : "    ";

        for (let w = 0; w < weeks; w++) {
            const cellDate = addDaysLocal(gridStart, w * 7 + row);
            const inRange = cellDate >= start && cellDate <= end;
            const colGap = w < weeks - 1 ? gapStr : "";
            if (!inRange) {
                line += " ".repeat(cellWidth) + colGap;
                continue;
            }

            const key = toLocalDayKey(cellDate);
            const day = range.dayByKey.get(key);
            const value = day ? day[kind] : 0;

            if (!day || value <= 0) {
                line += ansiFg(EMPTY_CELL_BG, block) + colGap;
                continue;
            }

            const hue = dayMixedColor(day, colorMap, otherColor, mode, view);
            let t = denom > 0 ? Math.log1p(value) / denom : 0;
            t = clamp01(t);
            const minVisible = 0.2;
            const intensity = minVisible + (1 - minVisible) * t;
            const rgb = mixRgb(DEFAULT_BG, hue, intensity);
            line += ansiFg(rgb, block) + colGap;
        }

        lines.push(line);
    }

    return lines;
}

function displayModelName(modelKey: string): string {
    const idx = modelKey.indexOf("/");
    return idx === -1 ? modelKey : modelKey.slice(idx + 1);
}

function renderMetricTable(
    labelHeader: string,
    labelWidth: number,
    kind: MeasurementMode,
    rows: Array<{ label: string; value: number; cost: number }>,
    total: number,
    emptyMessage?: string,
): string[] {
    const valueWidth = kind === "tokens" ? 10 : 8;
    const costWidth = 10;
    const shareWidth = 6;
    const lines: string[] = [
        `${padRight(labelHeader, labelWidth)}  ${padLeft(kind, valueWidth)}  ${padLeft("cost", costWidth)}  ${padLeft("share", shareWidth)}`,
        `${"-".repeat(labelWidth)}  ${"-".repeat(valueWidth)}  ${"-".repeat(costWidth)}  ${"-".repeat(shareWidth)}`,
    ];
    for (const row of rows) {
        const share =
            total > 0 ? `${Math.round((row.value / total) * 100)}%` : "0%";
        lines.push(
            `${padRight(row.label.slice(0, labelWidth), labelWidth)}  ${padLeft(formatCount(row.value), valueWidth)}  ${padLeft(formatUsd(row.cost), costWidth)}  ${padLeft(share, shareWidth)}`,
        );
    }
    if (rows.length === 0 && emptyMessage) lines.push(dim(emptyMessage));
    return lines;
}

function renderModelTable(
    range: RangeAgg,
    mode: MeasurementMode,
    maxRows = 8,
): string[] {
    const kind = graphMetricForRange(range, mode).kind;
    const { values: perModel, total } = metricSlice(
        kind,
        {
            sessions: range.modelSessions,
            messages: range.modelMessages,
            tokens: range.modelTokens,
        },
        range,
    );
    const rows = sortMapByValueDesc(perModel)
        .slice(0, maxRows)
        .map((entry) => ({
            label: entry.key,
            value: entry.value,
            cost: range.modelCost.get(entry.key) ?? 0,
        }));
    const labelWidth = Math.min(
        52,
        Math.max("model".length, ...rows.map((row) => row.label.length)),
    );
    return renderMetricTable(
        "model",
        labelWidth,
        kind,
        rows,
        total,
        "(no model data found)",
    );
}

function renderCwdTable(
    range: RangeAgg,
    mode: MeasurementMode,
    maxRows = 8,
): string[] {
    const kind = graphMetricForRange(range, mode).kind;
    const { values: perCwd, total } = metricSlice(
        kind,
        {
            sessions: range.cwdSessions,
            messages: range.cwdMessages,
            tokens: range.cwdTokens,
        },
        range,
    );
    const rows = sortMapByValueDesc(perCwd)
        .slice(0, maxRows)
        .map((entry) => ({
            label: abbreviatePath(entry.key, 40),
            value: entry.value,
            cost: range.cwdCost.get(entry.key) ?? 0,
        }));
    const labelWidth = Math.min(
        42,
        Math.max("directory".length, ...rows.map((row) => row.label.length)),
    );
    return renderMetricTable(
        "directory",
        labelWidth,
        kind,
        rows,
        total,
        "(no directory data found)",
    );
}

interface DowMetric {
    kind: MeasurementMode;
    perDow: Map<DowKey, number>;
    total: number;
}

function dowMetricForRange(range: RangeAgg, mode: MeasurementMode): DowMetric {
    const kind = graphMetricForRange(range, mode).kind;
    const { values: perDow, total } = metricSlice(
        kind,
        {
            sessions: range.dowSessions,
            messages: range.dowMessages,
            tokens: range.dowTokens,
        },
        range,
    );
    return { kind, perDow, total };
}

function renderDowDistributionLines(
    range: RangeAgg,
    mode: MeasurementMode,
    dowColors: Map<DowKey, RGB>,
    width: number,
): string[] {
    const { kind, perDow, total } = dowMetricForRange(range, mode);
    const dayWidth = 3;
    const pctWidth = 4; // "100%"
    const valueWidth = kind === "tokens" ? 10 : 8;
    const showValue =
        width >= dayWidth + 1 + 10 + 1 + pctWidth + 1 + valueWidth;
    const fixedWidth =
        dayWidth + 1 + 1 + pctWidth + (showValue ? 1 + valueWidth : 0);
    const barWidth = Math.max(1, width - fixedWidth);

    const lines: string[] = [];
    for (const dow of DOW_NAMES) {
        const value = perDow.get(dow) ?? 0;
        const share = total > 0 ? value / total : 0;
        let filled = share > 0 ? Math.round(share * barWidth) : 0;
        if (share > 0) filled = Math.max(1, filled);
        filled = Math.min(barWidth, filled);
        const empty = Math.max(0, barWidth - filled);

        const color = dowColors.get(dow) ?? OTHER_COLOR;
        const filledBar = filled > 0 ? ansiFg(color, "█".repeat(filled)) : "";
        const emptyBar =
            empty > 0 ? ansiFg(EMPTY_CELL_BG, "█".repeat(empty)) : "";
        const pct = padLeft(`${Math.round(share * 100)}%`, pctWidth);

        let line = `${padRight(dow, dayWidth)} ${filledBar}${emptyBar} ${pct}`;
        if (showValue) line += ` ${padLeft(formatCount(value), valueWidth)}`;
        lines.push(line);
    }

    return lines;
}

// The hour chart occupies the same 7 rows as the calendar grid so switching
// ranges never changes the frame height.
const HOUR_CHART_ROWS = 6;
const HOUR_TICKS: readonly number[] = [0, 3, 6, 9, 12, 15, 18, 21];

interface HourMetric {
    kind: "messages" | "tokens";
    values: number[];
}

/**
 * A message carries a count and a token total, never "a session", so sessions
 * cannot be sampled per hour. The chart falls back to messages in that mode and
 * the caller labels it with the effective metric.
 */
function hourMetricForDay(
    day: DayAgg | undefined,
    mode: MeasurementMode,
): HourMetric {
    const buckets = day?.byHour ?? emptyHourBuckets();
    if (mode === "tokens") {
        const max = Math.max(0, ...buckets.tokens);
        if (max > 0) {
            return { kind: "tokens", values: buckets.tokens };
        }
    }
    return { kind: "messages", values: buckets.messages };
}

function renderHourLines(
    range: RangeAgg,
    mode: MeasurementMode,
    width: number,
): string[] {
    const metric = hourMetricForDay(range.days[0], mode);
    const gap = 1;
    // Column pitch includes the gap, so 24 columns fit whatever the width is.
    const colWidth = Math.max(
        1,
        Math.min(2, Math.floor((width + gap) / 24) - gap),
    );
    const chartWidth = 24 * colWidth + 23 * gap;

    // Linear, not log: six rows cannot carry a log scale, and log spacing
    // renders any three busy hours as three identical full bars.
    const peak = Math.max(0, ...metric.values);
    const heights = metric.values.map((value) => {
        if (value <= 0) return 0;
        const t = peak > 0 ? clamp01(value / peak) : 0;
        return Math.min(
            HOUR_CHART_ROWS,
            Math.max(1, Math.ceil(t * HOUR_CHART_ROWS)),
        );
    });

    const cell = "█".repeat(colWidth);
    const lines: string[] = [];
    for (let row = 0; row < HOUR_CHART_ROWS; row++) {
        const needed = HOUR_CHART_ROWS - row;
        let line = "";
        for (let hour = 0; hour < 24; hour++) {
            const filled = (heights[hour] ?? 0) >= needed;
            const color = filled
                ? (TOD_PALETTE.get(todBucketForHour(hour)) ?? OTHER_COLOR)
                : EMPTY_CELL_BG;
            line += ansiFg(color, cell);
            if (hour < 23) line += " ".repeat(gap);
        }
        lines.push(line);
    }

    const ticks: string[] = new Array(chartWidth).fill(" ");
    for (const hour of HOUR_TICKS) {
        const label = String(hour).padStart(2, "0");
        const start = hour * (colWidth + gap);
        for (let i = 0; i < label.length; i++) {
            if (start + i < ticks.length) ticks[start + i] = label[i]!;
        }
    }
    // Plain, like the calendar grid's Mon/Wed/Fri row labels: `dim` is the nav
    // hint's token, and an axis rendered in it reads as chrome, not as data.
    lines.push(ticks.join("").replace(/\s+$/, ""));
    return lines;
}

function renderDowTable(range: RangeAgg, mode: MeasurementMode): string[] {
    const { kind, perDow, total } = dowMetricForRange(range, mode);
    // Always show in Mon–Sun order.
    const rows = DOW_NAMES.map((dow) => ({
        label: dow,
        value: perDow.get(dow) ?? 0,
        cost: range.dowCost.get(dow) ?? 0,
    }));
    return renderMetricTable("day", 5, kind, rows, total);
}

function renderTodTable(range: RangeAgg, mode: MeasurementMode): string[] {
    const kind = graphMetricForRange(range, mode).kind;
    const { values: perTod, total } = metricSlice(
        kind,
        {
            sessions: range.todSessions,
            messages: range.todMessages,
            tokens: range.todTokens,
        },
        range,
    );
    // Always show in chronological order.
    const rows = TOD_BUCKETS.map((bucket) => ({
        label: bucket.label,
        value: perTod.get(bucket.key) ?? 0,
        cost: range.todCost.get(bucket.key) ?? 0,
    }));
    return renderMetricTable("time of day", TOD_LABEL_WIDTH, kind, rows, total);
}

function rangeSummary(
    range: RangeAgg,
    days: number,
    mode: MeasurementMode,
    carried = 0,
): string {
    const avg = range.sessions > 0 ? range.totalCost / range.sessions : 0;
    const costPart =
        range.totalCost > 0
            ? `${formatUsd(range.totalCost)} · avg ${formatUsd(avg)}/session`
            : `$0.0000`;
    // One label and one shape for every range; a single day is "Today" and may
    // add how many of its sessions started earlier and spilled into it.
    const label = days === 1 ? "Today" : `Last ${days} days`;
    const carriedPart =
        carried > 0 ? ` (+${formatCount(carried)} carried)` : "";
    const sessionsPart = `${formatCount(range.sessions)} sessions${carriedPart}`;

    if (mode === "tokens") {
        return `${label}: ${sessionsPart} · ${formatCount(range.totalTokens)} tokens · ${costPart}`;
    }
    if (mode === "messages") {
        return `${label}: ${sessionsPart} · ${formatCount(range.totalMessages)} messages · ${costPart}`;
    }
    return `${label}: ${sessionsPart} · ${costPart}`;
}

async function computeBreakdown(
    signal?: AbortSignal,
    onProgress?: (update: Partial<BreakdownProgressState>) => void,
): Promise<BreakdownData> {
    const now = new Date();
    const ranges = new Map<number, RangeAgg>();
    for (const d of RANGE_DAYS) ranges.set(d, buildRangeAgg(d, now));
    const start90 = ranges.get(90)!.days[0].date;

    onProgress?.({
        phase: "scan",
        foundFiles: 0,
        parsedFiles: 0,
        totalFiles: 0,
        currentFile: undefined,
    });

    const candidates = await walkSessionFiles(
        SESSION_ROOT,
        start90,
        signal,
        (found) => {
            onProgress?.({ phase: "scan", foundFiles: found });
        },
        // Sessions started before the window can still be written to inside it,
        // so mtime gets the same cutoff as a second chance.
        start90,
    );

    // Parents sort before their forks: filenames start with the session start
    // timestamp, and a child parsed first would swallow the copies and leave
    // the parent as an empty session.
    candidates.sort((a, b) => path.basename(a).localeCompare(path.basename(b)));

    const totalFiles = candidates.length;
    onProgress?.({
        phase: "parse",
        foundFiles: totalFiles,
        totalFiles,
        parsedFiles: 0,
        currentFile: totalFiles > 0 ? path.basename(candidates[0]!) : undefined,
    });

    let parsedFiles = 0;
    const seenMessageIds = new Set<string>();
    for (const filePath of candidates) {
        if (signal?.aborted) break;
        parsedFiles += 1;
        onProgress?.({
            phase: "parse",
            parsedFiles,
            totalFiles,
            currentFile: path.basename(filePath),
        });

        const session = await parseSessionFile(
            filePath,
            signal,
            seenMessageIds,
        );
        if (!session) continue;

        const sessionDay = localMidnight(session.startedAt);
        for (const d of RANGE_DAYS) {
            const range = ranges.get(d)!;
            const start = range.days[0].date;
            const end = range.days[range.days.length - 1].date;
            const startsIn = sessionDay >= start && sessionDay <= end;
            const spillsIn = [...session.spillByDay.keys()].some((dayKey) =>
                range.dayByKey.has(dayKey),
            );
            if (!startsIn && !spillsIn) continue;
            addSessionToRange(range, session, startsIn);
        }
    }

    onProgress?.({ phase: "finalize", currentFile: undefined });

    const palette = chooseModelPalette(ranges.get(30)!, 4);
    const cwdPalette = chooseCwdPalette(ranges.get(30)!, 4);
    const dowPalette = buildDowPalette();
    const todPalette = buildTodPalette();
    return {
        generatedAt: now,
        ranges,
        palette,
        cwdPalette,
        dowPalette,
        todPalette,
    };
}

interface ViewStyle {
    colorMap: Map<string, RGB>;
    orderedKeys: string[];
    otherColor: RGB | null; // null: the view has no "other" bucket
    legendTitle: string;
}

function viewStyle(view: BreakdownView, data: BreakdownData): ViewStyle {
    switch (view) {
        case "model":
            return {
                colorMap: data.palette.modelColors,
                orderedKeys: data.palette.orderedModels,
                otherColor: data.palette.otherColor,
                legendTitle: "Top models (30d palette):",
            };
        case "cwd":
            return {
                colorMap: data.cwdPalette.cwdColors,
                orderedKeys: data.cwdPalette.orderedCwds,
                otherColor: data.cwdPalette.otherColor,
                legendTitle: "Top directories (30d palette):",
            };
        case "dow":
            return {
                colorMap: data.dowPalette.dowColors,
                orderedKeys: data.dowPalette.orderedDows,
                otherColor: null,
                legendTitle: "Day of week:",
            };
        default:
            return {
                colorMap: data.todPalette.todColors,
                orderedKeys: data.todPalette.orderedTods,
                otherColor: null,
                legendTitle: "Time of day:",
            };
    }
}

function legendLabelFor(view: BreakdownView, key: string): string {
    if (view === "model") return displayModelName(key);
    if (view === "cwd") return abbreviatePath(key, 30);
    if (view === "tod") return todBucketLabel(key);
    return key; // dow keys are already display-ready
}

function renderTableForView(
    view: BreakdownView,
    range: RangeAgg,
    kind: MeasurementMode,
): string[] {
    switch (view) {
        case "model":
            return renderModelTable(range, kind, 8);
        case "cwd":
            return renderCwdTable(range, kind, 8);
        case "dow":
            return renderDowTable(range, kind);
        default:
            return renderTodTable(range, kind);
    }
}

class BreakdownComponent implements Component {
    private data: BreakdownData;
    private tui: TUI;
    private onDone: () => void;
    private rangeIndex = 1; // default 7d
    private measurement: MeasurementMode = "sessions";
    private view: BreakdownView = "model";
    private cachedWidth?: number;
    private cachedLines?: string[];

    constructor(data: BreakdownData, tui: TUI, onDone: () => void) {
        this.data = data;
        this.tui = tui;
        this.onDone = onDone;
    }

    invalidate(): void {
        this.cachedWidth = undefined;
        this.cachedLines = undefined;
    }

    private setRangeIndex(index: number): void {
        this.rangeIndex = (index + RANGE_DAYS.length) % RANGE_DAYS.length;
        // A single day has no weekday distribution to show.
        if (RANGE_DAYS[this.rangeIndex] === 1 && this.view === "dow") {
            this.view = "model";
        }
        this.invalidate();
        this.tui.requestRender();
    }

    handleInput(data: string): void {
        const key = data.toLowerCase();

        if (
            matchesKey(data, Key.escape) ||
            matchesKey(data, Key.ctrl("c")) ||
            key === "q"
        ) {
            this.onDone();
            return;
        }

        if (
            matchesKey(data, Key.tab) ||
            matchesKey(data, Key.shift("tab")) ||
            key === "t"
        ) {
            const step = matchesKey(data, Key.shift("tab")) ? -1 : 1;
            this.measurement = cycle(MEASUREMENT_MODES, this.measurement, step);
            this.invalidate();
            this.tui.requestRender();
            return;
        }

        if (matchesKey(data, Key.left) || key === "h") {
            this.setRangeIndex(this.rangeIndex - 1);
            return;
        }
        if (matchesKey(data, Key.right) || key === "l") {
            this.setRangeIndex(this.rangeIndex + 1);
            return;
        }

        const digitIndex = ["1", "2", "3", "4"].indexOf(data);
        if (digitIndex >= 0) {
            this.setRangeIndex(digitIndex);
            return;
        }

        if (
            matchesKey(data, Key.up) ||
            matchesKey(data, Key.down) ||
            key === "j" ||
            key === "k"
        ) {
            const step = matchesKey(data, Key.up) || key === "k" ? -1 : 1;
            // The dow view is meaningless for a single day, so skip it there.
            const views =
                RANGE_DAYS[this.rangeIndex] === 1
                    ? BREAKDOWN_VIEWS.filter((v) => v !== "dow")
                    : BREAKDOWN_VIEWS;
            this.view = cycle(views, this.view, step);
            this.invalidate();
            this.tui.requestRender();
        }
    }

    render(width: number): string[] {
        if (this.cachedWidth === width && this.cachedLines)
            return this.cachedLines;

        const selectedDays = RANGE_DAYS[this.rangeIndex];
        const range = this.data.ranges.get(selectedDays)!;
        const metric = graphMetricForRange(range, this.measurement);

        const chip = (selected: boolean, label: string): string =>
            selected ? bold(`[${label}]`) : dim(` ${label} `);
        const isSingleDay = selectedDays === 1;
        const rangeChips = RANGE_DAYS.map((days, i) =>
            chip(this.rangeIndex === i, `${days}d`),
        ).join("");
        const header =
            `${bold("Session breakdown")}  ` +
            `${rangeChips}  ` +
            `${chip(this.measurement === "sessions", "sess")}${chip(this.measurement === "messages", "msg")}${chip(this.measurement === "tokens", "tok")}  ` +
            `${chip(this.view === "model", "model")}${chip(this.view === "cwd", "cwd")}${chip(this.view === "dow", "dow")}${chip(this.view === "tod", "tod")}`;

        const style = viewStyle(this.view, this.data);
        const legendItems = style.orderedKeys.flatMap((key) => {
            const color = style.colorMap.get(key);
            return color
                ? [`${ansiFg(color, "█")} ${legendLabelFor(this.view, key)}`]
                : [];
        });
        if (style.otherColor) {
            legendItems.push(`${ansiFg(style.otherColor, "█")} other`);
        }

        const graphDescriptor =
            this.view === "dow"
                ? `share of ${metric.kind} by weekday`
                : `${metric.kind}/day`;
        // A single day has no calendar, so its chart samples messages and tokens
        // per hour. Sessions have no per-hour meaning; when the chart therefore
        // plots something other than the selected metric, say so here.
        const hourKind = isSingleDay
            ? hourMetricForDay(range.days[0], this.measurement).kind
            : null;
        const singleDayNote =
            hourKind !== null && hourKind !== metric.kind
                ? dim(`   (${hourKind === "tokens" ? "tok" : "msg"}/h)`)
                : "";
        const summary = isSingleDay
            ? rangeSummary(
                  range,
                  selectedDays,
                  metric.kind,
                  range.days[0]?.carried ?? 0,
              ) + singleDayNote
            : rangeSummary(range, selectedDays, metric.kind) +
              dim(`   (graph: ${graphDescriptor})`);

        let graphLines: string[] = [];
        if (isSingleDay) {
            graphLines = renderHourLines(range, this.measurement, width);
        } else {
            if (this.view === "dow") {
                graphLines = renderDowDistributionLines(
                    range,
                    this.measurement,
                    this.data.dowPalette.dowColors,
                    width,
                );
            } else {
                const maxScale = CELL_WIDTH_BY_RANGE[selectedDays] ?? 2;
                const weeks = gridBoundsForRange(range).weeks;
                const leftMargin = 4; // "Mon " (or 4 spaces)
                const gap = 1;
                const graphArea = Math.max(1, width - leftMargin);
                // Each week column uses: cellWidth + gap. Last column also gets gap (fine; we truncate anyway).
                const idealCellWidth =
                    Math.floor((graphArea + gap) / Math.max(1, weeks)) - gap;
                const cellWidth = Math.min(
                    maxScale,
                    Math.max(1, idealCellWidth),
                );

                graphLines = renderGraphLines(
                    range,
                    style.colorMap,
                    style.otherColor ?? OTHER_COLOR,
                    this.measurement,
                    { cellWidth, gap },
                    this.view,
                );
            }
        }
        const tableLines = renderTableForView(this.view, range, metric.kind);

        const lines: string[] = [];
        const pushBlock = (block: string[]): void => {
            for (const line of block) lines.push(truncateToWidth(line, width));
        };

        pushBlock([
            header,
            dim("←/→ range · ↑/↓ view · tab metric · q to close"),
        ]);
        lines.push("");
        pushBlock([summary]);
        lines.push("");

        if (isSingleDay || this.view === "dow") {
            // No legend: the hour chart is colored by time-of-day bucket and the
            // weekday bars by weekday, neither of which is the active view.
            pushBlock(graphLines);
        } else {
            // Render legend on the RIGHT of the graph if there is space.
            const graphWidth = Math.max(
                0,
                ...graphLines.map((l) => visibleWidth(l)),
            );
            const sep = 2;
            const legendWidth = width - graphWidth - sep;
            const showSideLegend = legendWidth >= 22;

            if (showSideLegend) {
                const legendBlock = [dim(style.legendTitle), ...legendItems];
                // Fit into 7 rows (same as graph). If too many, show a final "+N more" line.
                const maxLegendRows = graphLines.length;
                let legendLines = legendBlock.slice(0, maxLegendRows);
                if (legendBlock.length > maxLegendRows) {
                    const remaining = legendBlock.length - (maxLegendRows - 1);
                    legendLines = [
                        ...legendBlock.slice(0, maxLegendRows - 1),
                        dim(`+${remaining} more`),
                    ];
                }

                const padRightAnsi = (s: string, target: number): string => {
                    const w = visibleWidth(s);
                    return w >= target ? s : s + " ".repeat(target - w);
                };

                for (let i = 0; i < graphLines.length; i++) {
                    const left = padRightAnsi(graphLines[i] ?? "", graphWidth);
                    const right = truncateToWidth(
                        legendLines[i] ?? "",
                        Math.max(0, legendWidth),
                    );
                    lines.push(
                        truncateToWidth(left + " ".repeat(sep) + right, width),
                    );
                }
            } else {
                // Fallback: graph only, with the legend stacked below it.
                pushBlock(graphLines);
                lines.push("");
                // Compact legend below, left-aligned.
                pushBlock([dim(style.legendTitle), ...legendItems]);
            }
        }

        lines.push("");
        pushBlock(tableLines);

        this.cachedWidth = width;
        this.cachedLines = lines.map((line) =>
            visibleWidth(line) > width ? truncateToWidth(line, width) : line,
        );
        return this.cachedLines;
    }
}

export default function sessionBreakdownExtension(pi: ExtensionAPI) {
    pi.registerCommand("session-breakdown", {
        description:
            "Interactive breakdown of today and the last 7/30/90 days of ~/.pi session usage, opening on 7d (sessions/messages/tokens + cost by model)",
        handler: async (_args, ctx: ExtensionContext) => {
            if (!ctx.hasUI) {
                // Non-interactive fallback: just notify.
                const data = await computeBreakdown(undefined);
                const range = data.ranges.get(7)!;
                pi.sendMessage(
                    {
                        customType: "session-breakdown",
                        content: `Session breakdown (non-interactive)\n${rangeSummary(range, 7, "sessions")}`,
                        display: true,
                    },
                    { triggerTurn: false },
                );
                return;
            }

            let aborted = false;
            const data = await ctx.ui.custom<BreakdownData | null>(
                (tui, theme, _kb, done) => {
                    const baseMessage = "Analyzing sessions (last 90 days)…";
                    const loader = new BorderedLoader(tui, theme, baseMessage);

                    const startedAt = Date.now();
                    const progress: BreakdownProgressState = {
                        phase: "scan",
                        foundFiles: 0,
                        parsedFiles: 0,
                        totalFiles: 0,
                        currentFile: undefined,
                    };

                    const renderMessage = (): string => {
                        const elapsed = (
                            (Date.now() - startedAt) /
                            1000
                        ).toFixed(1);
                        if (progress.phase === "scan") {
                            return `${baseMessage}  scanning (${formatCount(progress.foundFiles)} files) · ${elapsed}s`;
                        }
                        if (progress.phase === "parse") {
                            return `${baseMessage}  parsing (${formatCount(progress.parsedFiles)}/${formatCount(progress.totalFiles)}) · ${elapsed}s`;
                        }
                        return `${baseMessage}  finalizing · ${elapsed}s`;
                    };

                    let intervalId: NodeJS.Timeout | null = null;
                    const stopTicker = () => {
                        if (intervalId) {
                            clearInterval(intervalId);
                            intervalId = null;
                        }
                    };

                    // Update every 0.5s so long-running scans show some visible progress.
                    setBorderedLoaderMessage(loader, renderMessage());
                    intervalId = setInterval(() => {
                        setBorderedLoaderMessage(loader, renderMessage());
                    }, 500);

                    loader.onAbort = () => {
                        aborted = true;
                        stopTicker();
                        done(null);
                    };

                    computeBreakdown(loader.signal, (update) =>
                        Object.assign(progress, update),
                    )
                        .then((d) => {
                            stopTicker();
                            if (!aborted) done(d);
                        })
                        .catch((err) => {
                            stopTicker();
                            console.error(
                                "session-breakdown: failed to analyze sessions",
                                err,
                            );
                            if (!aborted) done(null);
                        });

                    return loader;
                },
            );

            if (!data) {
                ctx.ui.notify(
                    aborted ? "Cancelled" : "Failed to analyze sessions",
                    aborted ? "info" : "error",
                );
                return;
            }

            await ctx.ui.custom<void>((tui, _theme, _kb, done) => {
                return new BreakdownComponent(data, tui, done);
            });
        },
    });
}
