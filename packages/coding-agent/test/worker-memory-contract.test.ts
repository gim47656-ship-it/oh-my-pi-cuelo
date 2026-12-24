import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { MessageChannel, type MessagePort } from "node:worker_threads";
import { resetMemoryForTests } from "@oh-my-pi/pi-mnemopi";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Settings } from "../src/config/settings";
import { mnemopiBackend } from "../src/mnemopi/backend";
import { loadMnemopiConfig, type MnemopiBackendConfig } from "../src/mnemopi/config";
import { loadMnemopi, loadMnemopiCore } from "../src/mnemopi/module";
import { getMnemopiScopedDbPaths, MnemopiSessionState } from "../src/mnemopi/state";
import type { AgentSession } from "../src/session/agent-session";
import type { SubagentMainApi, SubagentWorkerApi } from "../src/thread/protocol";
import { RpcLink, type RpcEndpoint, type RpcFrame, type RpcMethod } from "../src/thread/rpc";
import { memoryThreadService } from "../src/thread/services/memory";
import { RemoteMnemopiSessionState } from "../src/thread/services/memory-remote";
import type { ToolSession } from "../src/tools";
import { LearnTool } from "../src/tools/learn";

await Promise.all([loadMnemopi(), loadMnemopiCore()]);

type ContractMainApi = SubagentMainApi & {
	contractParent: RpcMethod<[], MnemopiSessionState>;
};

const MODEL_REGISTRY = { getApiKeyForProvider: async () => undefined, resolver: () => async () => undefined };

function stateSession(sessionId: string, cwd: string, settings: Settings): AgentSession {
	const session = {
		sessionId,
		settings,
		modelRegistry: MODEL_REGISTRY,
		sessionManager: {
			getCwd: () => cwd,
			getEntries: () => [],
			getBranch: () => [],
			appendCustomEntry: () => "",
		},
		emitNotice: () => {},
		subscribe: () => () => {},
		getHindsightSessionState: () => undefined,
	};
	return session as unknown as AgentSession;
}

function mnemopiConfig(dbPath: string): MnemopiBackendConfig {
	return {
		dbPath,
		bank: "contract-project",
		globalBank: "default",
		scoping: "per-project-tagged",
		autoRecall: false,
		autoRetain: false,
		polyphonicRecall: false,
		enhancedRecall: false,
		proactiveLinking: false,
		retainEveryNTurns: 3,
		recallLimit: 10,
		recallDenseBand: 0,
		recallContextTurns: 1,
		recallDenseGate: 0,
		recallMaxQueryChars: 800,
		injectionTokenLimit: 1024,
		debug: false,
		providerOptions: { noEmbeddings: true, llm: false },
		llmMode: "none",
	};
}

function portEndpoint(port: MessagePort): RpcEndpoint {
	return {
		send: frame => port.postMessage(frame),
		listen: handler => {
			const listener = (frame: RpcFrame): void => handler(frame);
			port.on("message", listener);
			return () => port.off("message", listener);
		},
	};
}

function createLinkPair() {
	const pair = new MessageChannel();
	const mainLink = new RpcLink<ContractMainApi, SubagentWorkerApi>(portEndpoint(pair.port1), {
		name: "contract-main",
	});
	const workerLink = new RpcLink<SubagentWorkerApi, ContractMainApi>(portEndpoint(pair.port2), {
		name: "contract-worker",
	});
	return {
		mainLink,
		workerLink,
		close() {
			mainLink.close();
			workerLink.close();
			pair.port1.close();
			pair.port2.close();
		},
	};
}

function textOf(result: { content: ReadonlyArray<{ type: string; text?: string }> }): string {
	const block = result.content[0];
	return block?.type === "text" ? (block.text ?? "") : "";
}

function topicRows(dbPath: string, topic: string) {
	const db = new Database(dbPath, { readonly: true });
	try {
		return db
			.query("SELECT id, content, metadata_json FROM working_memory WHERE json_extract(metadata_json, '$.topic_key') = ?")
			.all(topic) as Array<{ id: string; content: string; metadata_json: string }>;
	} finally {
		db.close();
	}
}

function workingCount(dbPath: string): number {
	const db = new Database(dbPath, { readonly: true });
	try {
		const row = db.query("SELECT COUNT(*) AS count FROM working_memory").get() as { count: number };
		return row.count;
	} finally {
		db.close();
	}
}

let tmp: TempDir;

beforeEach(() => {
	tmp = TempDir.createSync("worker-memory-contract-");
});

afterEach(async () => {
	vi.restoreAllMocks();
	resetMemoryForTests();
	await tmp.remove().catch(() => {});
});

describe("worker memory contract", () => {
	it("serves stateless stats for existing scoped banks without creating absent databases", async () => {
		const agentDir = tmp.join("agent");
		const settings = Settings.isolated({
			"memory.backend": "mnemopi",
			"mnemopi.dbPath": tmp.join("store", "mnemopi.db"),
			"mnemopi.noEmbeddings": true,
			"mnemopi.llmMode": "none",
		});
		const config = loadMnemopiConfig(settings, agentDir);
		const dbPaths = getMnemopiScopedDbPaths(config);
		const stateless = stateSession("stateless-session", tmp.path(), settings);
		expect(dbPaths.length).toBeGreaterThan(0);
		for (const dbPath of dbPaths) expect(fs.existsSync(dbPath)).toBe(false);

		expect(await mnemopiBackend.stats?.(agentDir, tmp.path(), stateless)).toBeUndefined();
		for (const dbPath of dbPaths) expect(fs.existsSync(dbPath)).toBe(false);

		const state = new MnemopiSessionState({
			sessionId: "existing-session",
			config,
			session: stateSession("existing-session", tmp.path(), settings),
		});
		try {
			await state.rememberScoped("stateless stats fact", { source: "contract-test", scope: "bank", extract: false });
			const stats = await mnemopiBackend.stats?.(agentDir, tmp.path(), stateless);
			expect(stats).toContain("# Mnemopi Memory Stats");
			expect(stats).toContain(config.retainBank);
		} finally {
			await state.dispose({ consolidate: false, retain: false });
		}
	});

	it("selects the global bank for global topic similarity hints", async () => {
		const cwd = tmp.join("local");
		fs.mkdirSync(cwd, { recursive: true });
		const config = mnemopiConfig(tmp.join("store", "mnemopi.db"));
		const settings = Settings.isolated({ "memory.backend": "mnemopi", "autolearn.enabled": true });
		const state = new MnemopiSessionState({
			sessionId: "local-session",
			config,
			session: stateSession("local-session", cwd, settings),
		});
		try {
			const retain = state.memory;
			const global = state.globalMemory;
			if (!global) throw new Error("global bank is missing");
			const retainRecall = vi.spyOn(retain, "recallEnhanced").mockResolvedValue([]);
			const globalRecall = vi.spyOn(global, "recallEnhanced").mockResolvedValue([]);
			config.providerOptions = { ...config.providerOptions, noEmbeddings: false, embeddingModel: "e5" };
			const toolSession = {
				cwd,
				hasUI: false,
				settings,
				getSessionFile: () => null,
				getSessionId: () => "local-session",
				getSessionSpawns: () => null,
				getHindsightSessionState: () => undefined,
				getMnemopiSessionState: () => state,
			} as unknown as ToolSession;
			const tool = LearnTool.createIf(toolSession);
			if (!tool) throw new Error("LearnTool was not created");

			await tool.execute("global-topic", { topic: "shared", memory: "shared lesson", scope: "global", kind: "preference" });
			expect(globalRecall).toHaveBeenCalledTimes(1);
			expect(globalRecall.mock.calls[0]?.[2]).toMatchObject({ channelId: "default" });
			expect(retainRecall).not.toHaveBeenCalled();

			await tool.execute("project-topic", { topic: "local", memory: "local lesson", kind: "preference" });
			expect(retainRecall).toHaveBeenCalledTimes(1);
			expect(globalRecall).toHaveBeenCalledTimes(1);
		} finally {
			await state.dispose({ consolidate: false, retain: false });
		}
	});

	it.each([
		{ label: "project", scope: undefined, bankIndex: 0, otherBankIndex: 1 },
		{ label: "global", scope: "global", bankIndex: 1, otherBankIndex: 0 },
	] as const)(
		"routes a worker alias $label topic create and update through main with evidence and no duplicate stores",
		async ({ scope, bankIndex, otherBankIndex }) => {
			const linked = createLinkPair();
			const parentCwd = tmp.join("parent");
			const childCwd = tmp.join("child");
			fs.mkdirSync(childCwd, { recursive: true });
			fs.writeFileSync(path.join(childCwd, "notes.md"), "# Notes\n\n## Deploy\nDeploy host is beta-9.\n");
			const config = mnemopiConfig(tmp.join("store", "mnemopi.db"));
			const dbPaths = getMnemopiScopedDbPaths(config);
			const settings = Settings.isolated({ "memory.backend": "mnemopi", "autolearn.enabled": true });
			const parent = new MnemopiSessionState({
				sessionId: "parent-session",
				config,
				session: stateSession("parent-session", parentCwd, settings),
			});
			let alias: MnemopiSessionState | undefined;
			try {
				memoryThreadService.installMain?.({ threadId: "w1", link: linked.mainLink });
				memoryThreadService.installWorker?.(linked.workerLink);
				linked.mainLink.handle("contractParent", () => parent);
				const remote = await linked.workerLink.call("contractParent");
				expect(remote).not.toBe(parent);
				expect(remote instanceof RemoteMnemopiSessionState).toBe(true);
				alias = new MnemopiSessionState({
					sessionId: "child-session",
					config,
					session: stateSession("child-session", childCwd, settings),
					aliasOf: remote,
				});
				const aliasState = alias;
				const toolSession = {
					cwd: childCwd,
					hasUI: false,
					settings,
					getSessionFile: () => null,
					getSessionId: () => "child-session",
					getSessionSpawns: () => null,
					getHindsightSessionState: () => undefined,
					getMnemopiSessionState: () => aliasState,
				} as unknown as ToolSession;
				const tool = LearnTool.createIf(toolSession);
				if (!tool) throw new Error("LearnTool was not created");

				const scopeParams = scope ? { scope } : {};
				const created = await tool.execute("learn-create", {
					topic: "Deploy Host",
					memory: "Deploy host is beta-9",
					context: "first",
					kind: "evidence",
					citations: [{ path: "notes.md", anchor: "Deploy" }],
					...scopeParams,
				});
				const createdMatch = /\(id: ([^,)]+), revision: 1\)/.exec(textOf(created));
				expect(createdMatch).not.toBeNull();
				const id = createdMatch?.[1] ?? "";

				const updated = await tool.execute("learn-update", {
					topic: "deploy host",
					memory: "Deploy host is gamma-10",
					context: "second",
					kind: "preference",
					citations: [{ path: "notes.md", anchor: "Deploy" }],
					...scopeParams,
				});
				expect(textOf(updated)).toContain(`Lesson stored (id: ${id}, revision: 2)`);

				const targetDbPath = dbPaths[bankIndex]!;
				const rows = topicRows(targetDbPath, "deploy host");
				expect(rows).toHaveLength(1);
				expect(rows[0]?.id).toBe(id);
				expect(rows[0]?.content).toBe("Deploy host is gamma-10");
				expect(workingCount(targetDbPath)).toBe(1);
				const metadata = JSON.parse(rows[0]!.metadata_json) as Record<string, unknown>;
				expect(metadata).toMatchObject({
					topic_key: "deploy host",
					revision: 2,
					context: "second",
					kind: "preference",
					citations: [{ path: "notes.md", anchor: "Deploy" }],
					updated_session_id: "child-session",
					updated_cwd: childCwd,
					first_context: "first",
				});
				expect(metadata.kind_history).toMatchObject([{ kind: "evidence" }]);
				expect((await parent.getScopedMemory(id))?.row.content).toBe("Deploy host is gamma-10");
				expect(fs.existsSync(dbPaths[otherBankIndex]!)).toBe(false);
			} finally {
				await alias?.dispose({ consolidate: false, retain: false });
				await parent.dispose({ consolidate: false, retain: false });
				linked.close();
			}
		},
	);
});
