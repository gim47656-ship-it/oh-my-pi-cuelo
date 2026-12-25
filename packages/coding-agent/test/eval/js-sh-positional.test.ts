import { describe, expect, it } from "bun:test";
import { loadPrelude, preludeHelper } from "../helpers/prelude-sandbox";

type Sh = (command: string, ...rest: unknown[]) => Promise<string>;

function shellArgs(): { sh: Sh; sent: Record<string, unknown>[] } {
	const sent: Record<string, unknown>[] = [];
	const sandbox = loadPrelude(async (name, args) => {
		expect(name).toBe("__shell__");
		sent.push(args);
		return { output: "", exitCode: 0, timedOut: false };
	});
	return { sh: preludeHelper<Sh>(sandbox, "sh"), sent };
}

// CUELO contract documented in eval.md: JS sh(command, cwd?, timeout?) and sh(command, { cwd?, timeout? }).
describe("JS sh() positional options", () => {
	it.each([
		["cwd only", ["/work"], { cwd: "/work" }],
		["cwd then timeout", ["/work", 5], { cwd: "/work", timeout: 5 }],
		["timeout with cwd omitted", [undefined, 5], { timeout: 5 }],
		["options object", [{ cwd: "/work", timeout: 5 }], { cwd: "/work", timeout: 5 }],
	] as const)("maps %s onto the shell call", async (_label, rest, expected) => {
		const { sh, sent } = shellArgs();
		await sh("pwd", ...rest);
		expect(sent).toEqual([{ command: "pwd", ...expected }]);
	});

	it("binds a lone second positional argument to cwd, not timeout", async () => {
		const { sh, sent } = shellArgs();
		await sh("pwd", 5);
		expect(sent).toEqual([{ command: "pwd", cwd: 5 }]);
	});
});
