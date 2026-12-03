import type {
	ExtensionAPI,
	ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { fuzzyFilter, type AutocompleteItem } from "@earendil-works/pi-tui";

// ─── Mode definitions ────────────────────────────────────────────

interface HandoffMode {
	value: string; // flag spelling, e.g. "--fork"; parsed by exact match only
	label: string; // completion list title (the flag itself)
	description: string; // one-line completion hint
	directive: string; // instruction appended after the task text
}

const MODES: HandoffMode[] = [
	{
		value: "--fork",
		label: "--fork",
		description: "Fork subagent, inherits this whole conversation",
		directive:
			"hand the work above to one fork subagent and do it now, no wait; end your turn right after the spawn",
	},
	{
		value: "--fresh",
		label: "--fresh",
		description: "Fresh subagent, independent root with no inherited context",
		directive:
			"hand the work above to one fresh subagent and do it now, no wait; end your turn right after the spawn",
	},
	{
		value: "--worktree",
		label: "--worktree",
		description: "Worktree task, isolated git worktree, fire and forget",
		directive:
			"hand the work above to one worktree task to do it now; end your turn right after the dispatch returns",
	},
];

const DEFAULT_MODE = MODES.find((m) => m.value === "--fork")!;
const MODE_FLAGS = MODES.map((m) => m.value).join(" | ");

// ─── Prompt construction ─────────────────────────────────────────

// An empty task means "the work above" is the conversation itself;
// the directive goes out alone with no leading "; ".
function buildPrompt(mode: HandoffMode, task: string): string {
	return [task.trim(), mode.directive].filter(Boolean).join("; ");
}

// ─── Argument parsing ────────────────────────────────────────────

/**
 * Grammar: /handoff-subagent [--fork|--fresh|--worktree] [task text].
 * Strict: the FIRST token must equal a flag string exactly (case-sensitive,
 * no abbreviations; "--fo", "-fork", "--Fork" are all task text). A flag in
 * any other position stays task text. No flag defaults to --fork with the
 * whole argument text as the task, so print/JSON mode needs no special
 * case and no menu exists.
 */
export function parseHandoffArgs(
	args: string,
): { mode: HandoffMode; task: string } {
	const trimmed = args.trim();
	const first = trimmed.split(/\s+/)[0] ?? "";
	const mode = MODES.find((m) => m.value === first);
	if (!mode) return { mode: DEFAULT_MODE, task: trimmed };
	return { mode, task: trimmed.slice(first.length).trim() };
}

// ─── Extension registration ──────────────────────────────────────

export default function (pi: ExtensionAPI) {
	pi.registerCommand("handoff-subagent", {
		description: `Handoff to a subagent, fire-and-forget: [${MODE_FLAGS}] [task]; empty task = the work above; --fork default; ends my turn after the spawn`,
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const toCompletion = (mode: HandoffMode) => ({
				value: mode.value,
				label: mode.label,
				description: mode.description,
			});
			if (!prefix) return MODES.map(toCompletion);
			const matches = fuzzyFilter(MODES, prefix, (mode) => mode.value);
			return matches.length ? matches.map(toCompletion) : null;
		},
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const { mode, task } = parseHandoffArgs(args);
			// pi executes extension commands immediately even while streaming,
			// but sendUserMessage without deliverAs throws then (prompt silently
			// dropped); compaction throws even earlier. waitForIdle covers both.
			await ctx.waitForIdle();
			pi.sendUserMessage(buildPrompt(mode, task));
		},
	});
}
