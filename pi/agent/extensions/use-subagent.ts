import type {
	ExtensionAPI,
	ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { fuzzyFilter, type AutocompleteItem } from "@earendil-works/pi-tui";

// ─── Mode definitions (directives migrated verbatim from
// prompts/fork-subagent.md, prompts/use-subagent.md, prompts/fanout.md and the ad-hoc
// "use subagents as need, no wait" phrasing) ──────────────────────────

interface DispatchMode {
	value: string; // flag spelling, e.g. "--fork"; parsed by exact match only
	label: string; // completion list title
	description: string; // one-line completion hint
	directive: string; // instruction appended after the task text
}

const MODES: DispatchMode[] = [
	{
		value: "--fork",
		label: "--fork",
		description: "Fork subagent, inherits this whole conversation",
		directive: "use fork subagent, no wait.",
	},
	{
		value: "--fresh",
		label: "--fresh",
		description: "Fresh subagent, independent root with no inherited context",
		directive: "use fresh subagent, no wait.",
	},
	{
		value: "--auto",
		label: "--auto",
		description: "Subagents as needed, model decides count and type",
		directive: "use subagents as need, no wait.",
	},
	{
		value: "--max",
		label: "--max",
		description: "As many fresh subagents as you need, maximum parallelism",
		directive:
			"use as many fresh subagents (no wait) and tokens as you need.",
	},
];

const DEFAULT_MODE = MODES.find((m) => m.value === "--fresh")!;
const MODE_FLAGS = MODES.map((m) => m.value).join(" | ");

// ─── Prompt construction ─────────────────────────────────────────

// Mirrors the retired prompt templates' shape: "$ARGUMENTS; use fresh
// subagent, no wait." An empty task keeps the directive alone; the model
// then treats the conversation itself as the work.
function buildPrompt(mode: DispatchMode, task: string): string {
	return [task.trim(), mode.directive].filter(Boolean).join("; ");
}

// ─── Argument parsing ────────────────────────────────────────────

/**
 * Grammar: /use-subagent [--fork|--fresh|--auto|--max] [task text].
 * Strict: the FIRST token must equal a flag string exactly (case-sensitive,
 * no abbreviations). A flag in any other position stays task text, so the
 * rest of the line is the task verbatim. No flag defaults to --fresh with
 * the whole argument text as the task, so print/JSON mode needs no special
 * case and no menu exists.
 */
export function parseDispatchArgs(
	args: string,
): { mode: DispatchMode; task: string } {
	const trimmed = args.trim();
	const first = trimmed.split(/\s+/)[0] ?? "";
	const mode = MODES.find((m) => m.value === first);
	if (!mode) return { mode: DEFAULT_MODE, task: trimmed };
	return { mode, task: trimmed.slice(first.length).trim() };
}

// ─── Extension registration ──────────────────────────────────────

export default function (pi: ExtensionAPI) {
	pi.registerCommand("use-subagent", {
		description: `Delegate: [${MODE_FLAGS}] [task text]; --fresh when no flag`,
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const toCompletion = (m: DispatchMode) => ({
				value: m.value,
				label: m.label,
				description: m.description,
			});
			if (!prefix) return MODES.map(toCompletion);
			const matches = fuzzyFilter(MODES, prefix, (mode) => mode.value);
			return matches.length ? matches.map(toCompletion) : null;
		},
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const { mode, task } = parseDispatchArgs(args);
			// pi executes extension commands immediately even while streaming,
			// but sendUserMessage without deliverAs throws then (prompt silently
			// dropped); compaction throws even earlier. waitForIdle covers both.
			await ctx.waitForIdle();
			pi.sendUserMessage(buildPrompt(mode, task));
		},
	});
}
