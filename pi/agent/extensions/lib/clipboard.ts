import type { ExecOptions, ExecResult } from "@earendil-works/pi-coding-agent";

/**
 * Minimal structural host for copyToClipboard: any object with a pi.exec
 * compatible method (in practice the pi API object itself). Keeps this lib
 * decoupled from the full ExtensionAPI registration surface while sparing
 * callers an exec wrapper (a detached `pi.exec` binding could lose `this`).
 */
export interface ClipboardHost {
	exec(command: string, args: string[], options?: ExecOptions): Promise<ExecResult>;
}

/**
 * Copy text to the system clipboard. Tries `xclip -selection clipboard`
 * then `pbcopy`; returns false when neither tool is available or both fail.
 *
 * The text travels as a separate argv element (`$1`) that a constant bash
 * script pipes into the reader, so no quoting layer stands between the string
 * and the clipboard: every byte except NUL survives untouched. Keep that
 * mechanism; embedding the text in the script string re-exposes it to shell
 * parsing.
 */
export async function copyToClipboard(pi: ClipboardHost, text: string): Promise<boolean> {
	// [binary probed with `which`, command that reads the text on stdin]
	for (const [bin, command] of [
		["xclip", "xclip -selection clipboard"],
		["pbcopy", "pbcopy"],
	] as const) {
		const check = await pi.exec("which", [bin]);
		if (check.code !== 0) continue;
		// pi.exec spawns with stdin ignored and no shell, so this bash exists
		// only to connect an argv word to the reader's stdin. The text must
		// stay in argv: splicing it into the script let bash expand $(...) and
		// backticks found in the copied content, and JSON quoting turned real
		// newlines into a literal \n.
		const result = await pi.exec("bash", ["-c", `printf %s "$1" | ${command}`, "bash", text]);
		if (result.code === 0) return true;
	}
	return false;
}
