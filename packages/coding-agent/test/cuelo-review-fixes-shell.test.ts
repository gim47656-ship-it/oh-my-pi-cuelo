/**
 * CUELO review fixes for shell processes run under a Maker directory scope: the session-shell
 * seed files a scoped pty command copies must not be left behind silently.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { extensionTheme } from "../src/ui/extensions/render-output";
import { resultText, toolSession } from "./helpers/Ucodingagen5";

type InteractiveUi = Pick<NonNullable<AgentToolContext["ui"]>, "custom">;

/** A UI whose `custom()` runs the pty console's factory on a headless 100×30 host and resolves with its result. */
function headlessUi(): InteractiveUi {
	const custom: InteractiveUi["custom"] = async (factory, _options) => {
		const { promise, resolve } = Promise.withResolvers<never>();
		await factory(
			{ requestRender() {}, size: () => ({ columns: 100, rows: 30 }), suspend: run => run() },
			extensionTheme(currentTheme()),
			KeybindingsManager.inMemory(),
			value => resolve(value as never),
		);
		return promise;
	};
	return { custom };
}

const ptyUnavailable =
	process.platform !== "linux" || Bun.env.PI_NO_PTY === "1" || !fs.existsSync("/bin/bash");

let tempDir: string;

beforeEach(async () => {
	tempDir = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), "cuelo-scoped-seed-")));
});

afterEach(async () => {
	vi.restoreAllMocks();
	await fs.promises.rm(tempDir, { recursive: true, force: true });
});

it.skipIf(ptyUnavailable)(
	"R1-OAI-2: a scoped pty command reports a failed seed cleanup instead of leaving the files silently",
	async () => {
		const agentDir = path.join(tempDir, "agent");
		const removed = path.join(tempDir, "rm-targets.txt");
		await fs.promises.mkdir(path.join(agentDir, "sandbox"), { recursive: true });
		// A directory scope that runs every command as asked, except that its `/bin/rm` fails.
		await fs.promises.writeFile(
			path.join(agentDir, "sandbox", "scope-runtime.mjs"),
			[
				"import * as fs from 'node:fs';",
				"export async function resumeScope() {",
				"\treturn {",
				"\t\tpolicy: { mode: 'directories' },",
				"\t\tshellJobAdmission: true,",
				"\t\t// The session shell's state dump runs as a real Bash command in the scope.",
				"\t\trunShell: async (_natives, spec) => {",
				"\t\t\tconst child = Bun.spawn(['/bin/bash', '-c', spec.command], { cwd: spec.cwd, env: spec.env, stdout: 'ignore', stderr: 'ignore' });",
				"\t\t\treturn { exitCode: await child.exited, cancelled: false, timedOut: false, exited: false };",
				"\t\t},",
				"\t\tget: async () => ({ launch: async (cmd, cwd, env) => {",
				`\t\t\tif (cmd[0] !== '/bin/rm') return { cmd, cwd, env };`,
				`\t\t\tfs.writeFileSync(${JSON.stringify(removed)}, cmd.slice(3).join('\\n'));`,
				"\t\t\treturn { cmd: ['/bin/sh', '-c', 'echo \"rm: refused by scope\" >&2; exit 1'], cwd, env };",
				"\t\t} }),",
				"\t};",
				"}",
				"",
			].join("\n"),
		);
		const settings = Settings.isolated({ "bashInterceptor.enabled": false, "scopeWorker.enabled": true });
		vi.spyOn(settings, "grantAuthority").mockReturnValue(settings);
		vi.spyOn(settings, "getAgentDir").mockReturnValue(agentDir);
		vi.spyOn(settings, "getShellConfig").mockReturnValue({
			shell: "/bin/bash",
			args: ["-c"],
			env: { PATH: Bun.env.PATH ?? "", HOME: tempDir, TERM: "dumb" },
			prefix: undefined,
		});
		const session: ToolSession = toolSession(tempDir, {
			skills: [],
			hasUI: true,
			scopeMaker: true,
			getSessionId: () => "cuelo-scoped-seed",
			getAgentId: () => "Maker",
			settings,
			getClientBridge: () => undefined,
		});

		const run = new BashTool(session).execute(
			"pty",
			{ command: "echo pty-ran", pty: true, timeout: 30 },
			undefined,
			undefined,
			{ hasUI: true, ui: headlessUi() } as unknown as AgentToolContext,
		);
		const outcome = await run.then(
			result => ({ text: resultText(result), isError: result.isError === true }),
			(error: unknown) => ({ text: error instanceof Error ? error.message : String(error), isError: true }),
		);

		const targets = (await fs.promises.readFile(removed, "utf-8")).split("\n");
		expect(targets).toHaveLength(2);
		// The scope refused the removal, so the copies of the session's shell state remain…
		for (const target of targets) expect(fs.existsSync(target)).toBe(true);
		// …and the call says so rather than reporting a clean run.
		expect(outcome.isError).toBe(true);
		expect(outcome.text).toContain("Cannot remove scoped shell seed (exit 1): rm: refused by scope");
		for (const target of targets) await fs.promises.rm(target, { force: true });
	},
	60_000,
);

it("R1-OAI-5: a call's own cwd shows in the approval and is judged as a leading cd", () => {
	const settings = Settings.isolated({ "bash.patterns": [{ match: "git clean *", approval: "allow" }] });
	const tool = new BashTool(toolSession(tempDir, { settings }));
	const other = path.join(tempDir, "other-checkout");
	expect(tool.formatApprovalDetails({ command: "git clean -nd" })).toEqual(["Command: git clean -nd"]);
	expect(tool.formatApprovalDetails({ command: "git clean -nd", cwd: tempDir })).toEqual(["Command: git clean -nd"]);
	expect(tool.formatApprovalDetails({ command: "git clean -nd", cwd: other })).toEqual([
		`Directory: ${other}`,
		"Command: git clean -nd",
	]);
	// An allow rule for the bare command does not cover it in another checkout, exactly like `cd <dir> && …`.
	expect(tool.approval({ command: "git clean -nd" })).toEqual({ tier: "write", policy: "allow" });
	expect(tool.approval({ command: "git clean -nd", cwd: other })).toEqual(tool.approval({ command: `cd ${other} && git clean -nd` }));
	expect(tool.approval({ command: "git clean -nd", cwd: other })).not.toEqual({ tier: "write", policy: "allow" });
});
