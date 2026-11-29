import {
	DynamicBorder,
	type ExtensionAPI,
	type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import {
	Container,
	fuzzyFilter,
	SelectList,
	Text,
	type AutocompleteItem,
	type SelectItem,
} from "@earendil-works/pi-tui";

// ─── Mode definitions ────────────────────────────────────────────

interface HandoffMode {
	value: string; // flag spelling, e.g. "--fork"; parsed by exact match only
	label: string; // menu list title
	description: string; // one-line menu/completion hint
	directive: string; // instruction appended after the task text
}

const MODES: HandoffMode[] = [
	{
		value: "--fork",
		label: "Fork subagent",
		description: "Inherits this whole conversation",
		directive:
			"hand the work above to one fork subagent to implement it now, no wait; end your turn right after the spawn",
	},
	{
		value: "--fresh",
		label: "Fresh subagent",
		description: "Independent root, no inherited context",
		directive:
			"hand the work above to one fresh subagent to implement it now, no wait; end your turn right after the spawn",
	},
	{
		value: "--worktree",
		label: "Worktree task",
		description: "Isolated git worktree, fire and forget",
		directive:
			"hand the work above to one worktree task to implement it now; end your turn right after the dispatch returns",
	},
];

const MODE_FLAGS = MODES.map((m) => m.value).join(" | ");

// ─── Prompt construction ─────────────────────────────────────────

// An empty task means "the work above" is the conversation itself;
// the directive goes out alone with no leading "; ".
function buildPrompt(mode: HandoffMode, task: string): string {
	return [task.trim(), mode.directive].filter(Boolean).join("; ");
}

// ─── Argument parsing ────────────────────────────────────────────

/**
 * Grammar: /handoff-for-impl [--fork|--fresh|--worktree] [task text].
 * Strict: the FIRST token must equal a flag string exactly (case-sensitive,
 * no abbreviations; "--fo", "-fork", "--Fork" are all task text). A flag in
 * any other position stays task text. Anything else falls back to the menu,
 * keeping the whole argument text as the task.
 */
function parseHandoffArgs(
	args: string,
): { mode: HandoffMode | undefined; task: string } {
	const trimmed = args.trim();
	const first = trimmed.split(/\s+/)[0] ?? "";
	const mode = MODES.find((m) => m.value === first);
	if (!mode) return { mode: undefined, task: trimmed };
	return { mode, task: trimmed.slice(first.length).trim() };
}

// ─── Mode selector (files.ts-style bordered SelectList) ─────────

/**
 * Generic bordered SelectList. SelectList keeps the caller's item objects by
 * reference and hands the selected one back, so `done(item as T)` restores
 * the original typed item.
 */
function showModeMenu<T extends SelectItem>(
	ctx: ExtensionCommandContext,
	title: string,
	items: T[],
): Promise<T | null> {
	return ctx.ui.custom<T | null>((tui, theme, _kb, done) => {
		const container = new Container();
		container.addChild(new DynamicBorder((str) => theme.fg("accent", str)));
		container.addChild(new Text(theme.fg("accent", theme.bold(title))));

		const selectList = new SelectList(items, items.length, {
			selectedPrefix: (text) => theme.fg("accent", text),
			selectedText: (text) => theme.fg("accent", text),
			description: (text) => theme.fg("muted", text),
			scrollInfo: (text) => theme.fg("dim", text),
			noMatch: (text) => theme.fg("warning", text),
		});
		selectList.onSelect = (item) => done(item as T);
		selectList.onCancel = () => done(null);

		container.addChild(selectList);
		container.addChild(
			new Text(theme.fg("dim", "Press enter to confirm or esc to cancel")),
		);
		container.addChild(new DynamicBorder((str) => theme.fg("accent", str)));

		return {
			render(width: number) {
				return container.render(width);
			},
			invalidate() {
				container.invalidate();
			},
			handleInput(data: string) {
				selectList.handleInput(data);
				tui.requestRender();
			},
		};
	});
}

// ─── Extension registration ──────────────────────────────────────

export default function (pi: ExtensionAPI) {
	pi.registerCommand("handoff-for-impl", {
		description: `Hand off implementation work: [${MODE_FLAGS}] [task text]; menu when no mode flag`,
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const toCompletion = (mode: HandoffMode) => ({
				value: mode.value,
				label: mode.label,
				description: mode.description,
			});
			if (!prefix) return MODES.map(toCompletion);
			const matches = fuzzyFilter(
				MODES,
				prefix,
				(mode) => `${mode.value} ${mode.label}`,
			);
			return matches.length ? matches.map(toCompletion) : null;
		},
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const { mode, task } = parseHandoffArgs(args);
			const deliver = async (prompt: string) => {
				// pi executes extension commands immediately even while streaming,
				// but sendUserMessage without deliverAs throws then (prompt silently
				// dropped); compaction throws even earlier. waitForIdle covers both.
				await ctx.waitForIdle();
				pi.sendUserMessage(prompt);
			};

			if (mode) {
				await deliver(buildPrompt(mode, task));
				return;
			}

			if (!ctx.hasUI) {
				ctx.ui.notify(
					`Choose a mode explicitly in print/JSON mode: /handoff-for-impl ${MODE_FLAGS} [task]`,
					"error",
				);
				return;
			}
			const picked = await showModeMenu(ctx, "Hand off how?", MODES);
			if (!picked) {
				ctx.ui.notify("Handoff cancelled.", "info");
				return;
			}
			await deliver(buildPrompt(picked, task));
		},
	});
}
