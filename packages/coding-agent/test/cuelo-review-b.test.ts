import { afterEach, expect, it, spyOn, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { getEditStore } from "@oh-my-pi/pi-coding-agent/edit/store";
import * as mcpClient from "@oh-my-pi/pi-coding-agent/mcp/client";
import { disposeLocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { Api, completeSimple, Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registeredRootOwnerId } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { PROVIDER_REFUSAL_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/provider-refusal";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { LearnTool } from "@oh-my-pi/pi-coding-agent/tools/learn";
import { askImageQuestion, type ResolvedImageQuestionModel } from "@oh-my-pi/pi-coding-agent/utils/image-question";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { useSessionHarness } from "./helpers/agent-session-9";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { assistantMessage } from "./helpers/ucodingagen14";

const harness = useSessionHarness();
const deadline = <T>(promise: Promise<T>) => withTimeout(promise, 2_000, "fixture did not settle");

afterEach(() => vi.restoreAllMocks());

it("restores a timed-out MCP server to the deferred pool without an automatic retry", async () => {
	using dir = TempDir.createSync("cuelo-mcp-retry-");
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (request.method !== "POST") return new Response(null, { status: 405 });
			const { id, method } = await request.json() as { id?: number | string; method: string };
			if (id === undefined) return new Response(null, { status: 202 });
			const result = method === "initialize"
				? { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "deferred", version: "1" } }
				: { tools: [{ name: "probe", description: "Fixture", inputSchema: { type: "object" } }] };
			return Response.json({ jsonrpc: "2.0", id, result });
		},
	});
	const manager = new MCPManager(dir.path());
	try {
		await Bun.write(dir.join(".mcp.json"), JSON.stringify({ mcpServers: { deferred: { type: "http", url: `${server.url}mcp` } } }));
		manager.setDeferConnect(true);
		await manager.discoverAndConnect({ enableProjectConfig: true, allowedServers: ["deferred"] });
		expect((await manager.getDeferredServers()).map(entry => entry.name)).toEqual(["deferred"]);
		const connect = spyOn(mcpClient, "connectToServer").mockRejectedValueOnce(new mcpClient.MCPConnectionTimeoutError("deferred", 1));
		const first = await manager.connectDeferred(["deferred"]);
		expect(first.errors.get("deferred")).toContain("timed out");
		expect(connect).toHaveBeenCalledTimes(1);
		expect(manager.getConnectionStatus("deferred")).toBe("disconnected");
		expect(manager.isSelectionConnected("deferred")).toBe(false);
		expect((await manager.getDeferredServers()).map(entry => entry.name)).toEqual(["deferred"]);
		const second = await manager.connectDeferred(["deferred"], new AbortController().signal);
		expect(second.errors.size).toBe(0);
		expect(second.connectedServers).toEqual(["deferred"]);
		expect(manager.getTools().map(tool => tool.name)).toContain("mcp__deferred_probe");
		expect(await manager.getDeferredServers()).toEqual([]);
	} finally {
		await manager.disconnectAll();
		await disposeLocalMcpHost();
		server.stop(true);
	}
});

function toolSession(dir: TempDir, settings = Settings.isolated()): ToolSession {
	return { cwd: dir.path(), hasUI: false, getSessionFile: () => null, getSessionSpawns: () => "*", settings };
}

it("opens a seen-line batch with the persisted register needed by its named paste", async () => {
	using dir = TempDir.createSync("cuelo-edit-register-");
	const session = toolSession(dir);
	const tool = new EditTool(session, "hashline");
	const store = getEditStore(session);
	const run = (input: string) => tool.execute("edit", { input });
	const source = "header\ncaptured line\nlast line\n";
	const from = dir.join("from.txt");
	await Bun.write(from, source);
	const fromTag = store.recordSnapshot(from, source);
	expect((await run(`[from.txt#${fromTag}]\nCUT 2.=2 @saved`)).isError).not.toBe(true);

	const initial = Array.from({ length: 30 }, (_, index) => `row ${index + 1}`).join("\n") + "\n";
	const a = dir.join("a.txt");
	const b = dir.join("b.txt");
	await Bun.write(a, initial);
	await Bun.write(b, initial);
	const aTag = store.recordSnapshot(a, initial, [1]);
	expect(store.seenLines(a, aTag)).toEqual([1]);
	const bTag = store.recordSnapshot(b, initial, [1]);
	const input = `[a.txt#${aTag}]\nPUT 20.=20:\n+updated\n[b.txt#${bTag}]\nPUT 20.=20 @saved`;
	const rejected = await run(input);
	const text = rejected.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
	expect(text).toStartWith("[refused by edit-unseen-lines]");
	expect(text).toContain("a.txt의 20번 줄");
	expect(text).toContain("b.txt의 20번 줄");
	expect(text).not.toContain("register has that name");
	expect(await Bun.file(a).text()).toBe(initial);
	expect(await Bun.file(b).text()).toBe(initial);
	expect((await run(input)).isError).not.toBe(true);
	expect(await Bun.file(a).text()).toBe(initial.replace("row 20\n", "updated\n"));
	expect(await Bun.file(b).text()).toBe(initial.replace("row 20\n", "captured line\n"));
});

it("restores an explicitly selected MCP name before its tool is discovered", async () => {
	await using kit = new LeanSessionKit("cuelo-session-selection-");
	const cwd = kit.dir.path();
	const deferred = "mcp__deferred_probe";
	const denied = "mcp__deferred_denied";
	const agentDir = getAgentDir();
	setAgentDir(kit.dir.join("agent"));
	let session: Awaited<ReturnType<LeanSessionKit["start"]>>;
	try {
		session = await kit.start({ toolNames: ["read"], sessionManager: SessionManager.create(cwd, kit.dir.join("sessions")) });
		session.initializeCueloToolSelection(["read"], new Set(["read"]), new Set(["read", deferred]));
		const target = SessionManager.create(cwd, kit.dir.join("sessions"));
		try {
			target.appendMessage({ role: "user", content: "target conversation", timestamp: Date.now() });
			await target.setCueloToolSelection(["read", deferred, denied]);
			await target.rewriteEntries();
			expect(target.getCueloToolSelection()).toEqual(["read", deferred, denied]);
		} finally {
			await target.close();
		}
		expect(await session.switchSession(target.getSessionFile()!)).toBe(true);
		expect(session.sessionManager.getCueloToolSelection()).toEqual(["read", deferred, denied]);
	} finally {
		setAgentDir(agentDir);
	}
	expect(session.explicitToolSelection).toEqual(new Set(["read", deferred]));
	expect(session.getActiveToolNames()).not.toContain(deferred);
	await session.refreshMCPTools([deferred, denied].map(name => ({
		name,
		label: name,
		description: "Fixture tool",
		parameters: type({}),
		mcpServerName: "deferred",
		execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
	})));
	expect(session.getActiveToolNames()).toContain(deferred);
	expect(session.getActiveToolNames()).not.toContain(denied);
});

it("recognizes a fresh user-invoked skill after a refusal, but not an agent injection", async () => {
	const { session } = harness.create();
	await session.prompt("Before the refusal");
	session.sessionManager.appendCustomEntry(PROVIDER_REFUSAL_CUSTOM_TYPE);
	const skill = { customType: SKILL_PROMPT_MESSAGE_TYPE, content: "Read the documentation.", display: false };
	session.sessionManager.appendMessage({ role: "custom", ...skill, attribution: "agent", timestamp: Date.now() });
	await expect(session.resume()).rejects.toThrow("Provider safety refusal");
	await session.promptCustomMessage({ ...skill, attribution: "user" });
	expect(session.sessionManager.getBranch()).toContainEqual(expect.objectContaining({
		type: "custom_message", ...skill, attribution: "user",
	}));
	await session.resume();
	await deadline(session.waitForIdle());
});

it("waits for a running parent-steer observer and drains it even when finalization rejects", async () => {
	const requested = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<void>();
	const finishing = Promise.withResolvers<void>();
	const releaseFinish = Promise.withResolvers<void>();
	const { session } = harness.create({ mock: { responses: [async () => {
		requested.resolve();
		await answer.promise;
		return { content: ["Started"] };
	}, { content: ["Answered"] }] } });
	const registry = AgentRegistry.global();
	registry.register({ id: "BReviewChild", displayName: "review fixture", kind: "sub", parentId: "BReviewParent", session });
	try {
		const run = session.prompt("Start work");
		await deadline(requested.promise);
		const observer = vi.fn((_records, bracket) => {
			expect(bracket).toEqual({ runningTurn: true });
			return async () => {
				finishing.resolve();
				await releaseFinish.promise;
				throw new Error("fixture observer rejected");
			};
		});
		session.setIrcWakeTurnObserver(observer);
		expect(await session.deliverIrcMessage({ id: "b1", from: "BReviewParent", to: "BReviewChild", body: "Check status", ts: Date.now() })).toBe("injected");
		let observed = false;
		const waiting = session.waitForTurnObservations().then(() => { observed = true; });
		answer.resolve();
		await deadline(finishing.promise);
		expect(observed).toBe(false);
		releaseFinish.resolve();
		await deadline(waiting);
		await deadline(run);
		await deadline(session.waitForIdle());
		expect(observer).toHaveBeenCalledTimes(1);
	} finally {
		answer.resolve();
		releaseFinish.resolve();
		AgentRegistry.resetGlobalForTests();
	}
});

it("waits for a parent-steer observer opened by the continuation that consumes a stranded steer", async () => {
	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const { session, mock } = harness.create({
		mock: { responses: [{ content: ["Started"] }, { content: ["Answered"] }] },
	});
	AgentRegistry.global().register({
		id: "BReviewChild",
		displayName: "review fixture",
		kind: "sub",
		parentId: "BReviewParent",
		session,
	});
	let delivery: ReturnType<typeof session.deliverIrcMessage> | undefined;
	const unsubscribe = session.agent.subscribe(event => {
		if (event.type !== "agent_end" || delivery !== undefined) return;
		// The core has passed its last queue poll, but the session is still in flight.
		session.setIrcWakeTurnObserver((_records, bracket) => {
			if (bracket?.runningTurn) return undefined;
			started.resolve();
			return () => finish.promise;
		});
		delivery = session.deliverIrcMessage({
			id: "b2", from: "BReviewParent", to: "BReviewChild", body: "Check status", ts: Date.now(),
		});
	});
	try {
		await session.prompt("Start work");
		expect(await delivery).toBe("injected");
		await deadline(started.promise);
		let observed = false;
		const waiting = session.waitForTurnObservations().then(() => { observed = true; });
		await Promise.resolve();
		expect(observed).toBe(false);
		finish.resolve();
		await deadline(waiting);
		await deadline(session.waitForIdle());
		expect(mock.calls).toHaveLength(2);
	} finally {
		unsubscribe();
		finish.resolve();
		AgentRegistry.resetGlobalForTests();
	}
});

it("validates local evidence before storing it, including in a workspace without git", async () => {
	using dir = TempDir.createSync("cuelo-learn-evidence-");
	const settings = Settings.isolated({ "memory.backend": "local" });
	spyOn(settings, "getAgentDir").mockReturnValue(dir.join("agent"));
	const tool = new LearnTool(toolSession(dir, settings));
	const evidence = (path: string) => tool.execute("learn", { kind: "evidence", memory: "Fixture lesson", citations: [{ path }] });
	await expect(evidence("absent.md")).rejects.toThrow("does not exist under the project root");
	await expect(tool.execute("learn", { kind: "evidence", memory: "Fixture lesson" })).rejects.toThrow("needs at least one citation");
	await Bun.write(dir.join("checked.md"), "# Local evidence\n");
	expect((await evidence("checked.md")).content).toEqual([{ type: "text", text: "Lesson stored." }]);
});

it("cites local evidence when git discovery stops at a filesystem boundary", async () => {
	using dir = TempDir.createSync("cuelo-learn-mount-");
	const settings = Settings.isolated({ "memory.backend": "local" });
	spyOn(settings, "getAgentDir").mockReturnValue(dir.join("agent"));
	await Bun.write(dir.join("checked.md"), "# Local evidence\n");
	// Below a mount point with no repository, Git names the boundary instead of "any of the parent directories".
	const spawnSync = Bun.spawnSync;
	const spawn = spyOn(Bun, "spawnSync").mockImplementation(((cmd: string[], options: unknown) =>
		cmd.includes("check-ignore")
			? ({ exitCode: 128, stdout: Buffer.alloc(0), stderr: Buffer.from("fatal: not a git repository (or any parent up to mount point /)\nStopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).\n") } as ReturnType<typeof Bun.spawnSync>)
			: spawnSync(cmd, options as Parameters<typeof Bun.spawnSync>[1])) as typeof Bun.spawnSync);
	try {
		const result = await new LearnTool(toolSession(dir, settings)).execute("learn", {
			kind: "evidence", memory: "Fixture lesson", citations: [{ path: "checked.md" }],
		});
		expect(result.content).toEqual([{ type: "text", text: "Lesson stored." }]);
		expect(spawn.mock.calls.some(([cmd]) => (cmd as string[]).includes("check-ignore"))).toBe(true);
	} finally {
		spawn.mockRestore();
	}
});

it("refuses a citation if git cannot determine whether it is ignored", async () => {
	using dir = TempDir.createSync("cuelo-learn-ignore-");
	const settings = Settings.isolated({ "memory.backend": "local" });
	spyOn(settings, "getAgentDir").mockReturnValue(dir.join("agent"));
	await Bun.write(dir.join("checked.md"), "# Local evidence\n");
	await Bun.write(dir.join(".git"), "invalid repository metadata\n");
	await expect(new LearnTool(toolSession(dir, settings)).execute("learn", {
		kind: "evidence", memory: "Fixture lesson", citations: [{ path: "checked.md" }],
	})).rejects.toThrow("could not be checked against git ignore rules");
});

it("refuses a citation when the worktree's .git link points at a missing gitdir", async () => {
	using dir = TempDir.createSync("cuelo-learn-broken-link-");
	const settings = Settings.isolated({ "memory.backend": "local" });
	spyOn(settings, "getAgentDir").mockReturnValue(dir.join("agent"));
	await Bun.write(dir.join("checked.md"), "# Local evidence\n");
	// Git answers `fatal: not a git repository: <path>` here, never having read any ignore rules.
	await Bun.write(dir.join(".git"), `gitdir: ${dir.join("missing-gitdir")}\n`);
	await expect(new LearnTool(toolSession(dir, settings)).execute("learn", {
		kind: "evidence", memory: "Fixture lesson", citations: [{ path: "checked.md" }],
	})).rejects.toThrow("could not be checked against git ignore rules");
});

it("keeps a deferred server disconnected during selection out of the pool after an abort", async () => {
	using dir = TempDir.createSync("cuelo-mcp-abort-");
	const manager = new MCPManager(dir.path());
	const server = (name: string) => ({ type: "http", url: `http://127.0.0.1:9/${name}` });
	try {
		await Bun.write(dir.join(".mcp.json"), JSON.stringify({ mcpServers: { first: server("first"), second: server("second") } }));
		manager.setDeferConnect(true);
		await manager.discoverAndConnect({ enableProjectConfig: true, allowedServers: ["first", "second"] });
		spyOn(mcpClient, "connectToServer").mockImplementation(() => new Promise(() => {}));
		const abort = new AbortController();
		const selection = manager.connectDeferred(["first", "second"], abort.signal);
		await manager.disconnectServer("first");
		abort.abort();
		await deadline(selection);
		expect((await manager.getDeferredServers()).map(entry => entry.name)).toEqual(["second"]);
	} finally {
		await manager.disconnectAll();
		await disposeLocalMcpHost();
	}
});

it("does not hand restored agents to an unrelated session that later registers as Main", () => {
	const register = (mainFile: string) => {
		const registry = new AgentRegistry();
		registry.register({
			id: "Child", displayName: "Child", kind: "sub", status: "parked", session: null,
			parentId: registeredRootOwnerId(registry, "/sessions/a.jsonl"), sessionFile: "/sessions/a/Child.jsonl",
		});
		registry.register({ id: "Main", displayName: "Main", kind: "main", session: null, sessionFile: mainFile });
		return registry.rootOf("Child");
	};
	expect(register("/sessions/b.jsonl")).toBe("Child");
	expect(register("/sessions/a.jsonl")).toBe("Main");
});

it.skipIf(process.platform === "win32")("resolves citations in a project whose directory name ends in a space", async () => {
	using dir = TempDir.createSync("cuelo-learn-space-");
	const settings = Settings.isolated({ "memory.backend": "local" });
	spyOn(settings, "getAgentDir").mockReturnValue(dir.join("agent"));
	const project = `${dir.join("project")} `;
	await Bun.write(`${project}/kept.md`, "# Own evidence\n");
	await Bun.write(dir.join("project/notes.md"), "## Sibling\n");
	for (const root of [project, dir.join("project")]) expect(Bun.spawnSync(["git", "init", "-q", root]).exitCode).toBe(0);
	const learn = new LearnTool({ ...toolSession(dir, settings), cwd: project });
	const cite = (path: string) => learn.execute("learn", { kind: "evidence", memory: "Fixture lesson", citations: [{ path }] });
	await expect(cite("notes.md")).rejects.toThrow();
	expect((await cite("kept.md")).content).toEqual([{ type: "text", text: "Lesson stored." }]);
});

it("does not let an env argument borrow the allow rule of the bare command", () => {
	using dir = TempDir.createSync("cuelo-bash-env-");
	const decide = (extra: Record<string, unknown>) => {
		const settings = Settings.isolated({ "bash.patterns": [{ match: "git status *", approval: "allow" }], ...extra });
		const tool = new BashTool(toolSession(dir, settings));
		const args = { command: "git status --short", env: { GIT_DIR: "/tmp/other/.git" } };
		return { bare: tool.approval({ command: args.command }), env: tool.approval(args), details: tool.formatApprovalDetails(args) };
	};
	const strict = decide({});
	expect(strict.bare).toEqual({ tier: "write", policy: "allow" });
	expect(strict.env).toBe("exec");
	expect(strict.details).toContain("Environment: GIT_DIR=/tmp/other/.git");
	expect(decide({ "bash.allowedEnvVars": ["GIT_DIR"] }).env).toEqual({ tier: "write", policy: "allow" });
});

it.each([
	{ errorStatus: 403, errorMessage: "policy refusal" },
	{ errorStatus: 400, errorMessage: "policy refusal: content_filter" },
	{ errorStatus: 400, errorMessage: "content_policy_violation" },
	{ errorStatus: 400, errorMessage: "declined", stopDetails: { type: "refusal" } },
])("does not send an image a provider refused to another OCR candidate: %o", async failure => {
	using dir = TempDir.createSync("cuelo-ocr-refusal-");
	const model = (provider: string) => ({ ...getBundledModel("openai", "gpt-4o"), provider }) as Model<Api>;
	const session = {
		...toolSession(dir),
		modelRegistry: { resolver: () => "key" },
	} as unknown as ToolSession;
	const asked: string[] = [];
	const refuse = (async (target: Model<Api>) => {
		asked.push(target.provider);
		return { ...assistantMessage([]), stopReason: "error", ...failure };
	}) as unknown as typeof completeSimple;
	const resolved = { model: model("first"), fallbacks: [{ model: model("second") }] } as ResolvedImageQuestionModel;
	const image = { data: "", mimeType: "image/png" } as Parameters<typeof askImageQuestion>[2];
	await expect(askImageQuestion(session, resolved, image, "read", undefined, refuse)).rejects.toThrow(failure.errorMessage);
	expect(asked).toEqual(["first"]);
});
