/**
 * Except for CUELO makers, the parent's effective effort caps the
 * child's `auto` level and every later effort change, also after a revive from its stored session; a parent
 * thinking `off` spawns the child with thinking off; a child model whose floor is above the parent's effort
 * runs at that floor instead of failing.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { AUTO_THINKING } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import { quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";

const workspace = useMockWorkspace("omp-parent-effort-cap-", "test/parent-effort-cap", { headless: true });
const lowToHigh = { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High] } as const;
const highAndMax = { mode: "effort", efforts: [Effort.High, Effort.Max] } as const;
const lowToXHigh = { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh] } as const;
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Spawn {
	parent: ThinkingLevel;
	/** The child's selector from its agent definition (`auto` for the bundled `task` agent). */
	level?: typeof AUTO_THINKING | Effort;
	thinking?: typeof lowToHigh | typeof highAndMax | typeof lowToXHigh;
	agent?: "task" | "maker";
	modelOverride?: string;
	/** CUELO: spawn the `maker` agent with this host-chosen effort range. */
	makerEffort?: { start: "medium" | "high"; max: "xhigh" };
	/** The operator's `task.maxEffort`. */
	maxEffort?: "high";
}

/** Spawns a kept-alive subagent under a parent at `parent`. */
async function spawn(
	id: string,
	{ parent, level, thinking = lowToHigh, agent = "task", modelOverride = "mock/mock-model", makerEffort, maxEffort }: Spawn,
) {
	const cwd = workspace.join("home", "work");
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	cleanups.push(() => authStorage.close());
	const modelRegistry = new ModelRegistry(authStorage);
	const model = Object.assign(createMockModel({ id: "mock-model", reasoning: true, handler: { content: ["done"] } }), {
		thinking,
	});
	const find = modelRegistry.find.bind(modelRegistry);
	vi.spyOn(modelRegistry, "find").mockImplementation((provider, modelId) =>
		provider === model.provider && modelId === model.id ? model : find(provider, modelId),
	);
	const hasProvider = modelRegistry.hasProvider.bind(modelRegistry);
	vi.spyOn(modelRegistry, "hasProvider").mockImplementation(p => p === model.provider || hasProvider(p));
	const available = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [model, ...available(kind)]);
	vi.spyOn(modelRegistry, "awaitBackgroundRefresh").mockResolvedValue(undefined);
	const settings = quietWorkerSettings({
		modelRoles: { default: "mock/mock-model" },
		...(maxEffort ? { "task.maxEffort": maxEffort } : {}),
	});
	const result = await runSubprocess({
		cwd,
		artifactsDir: workspace.join("artifacts"),
		agent: {
			name: agent,
			description: "test",
			systemPrompt: "test",
			tools: ["read"],
			source: "bundled",
		},
		task: "report done",
		index: 0,
		id,
		modelOverride,
		...(level !== undefined ? { thinkingLevel: level } : {}),
		parentThinkingLevel: parent,
		...(makerEffort ? { makerEffort } : {}),
		authStorage,
		modelRegistry,
		settings,
		enableLsp: false,
		enableMCP: false,
		enableIrc: false,
	});
	expect(result.exitCode, JSON.stringify(result)).toBe(0);
	const ref = AgentRegistry.global().get(id);
	if (!ref?.session) throw new Error("Expected a kept-alive subagent");
	return {
		model,
		live: localSession(ref.session),
		/** Parks `id` and revives it as a restarted process does: from its stored session. */
		async reviveFromStoredSession(): Promise<AgentSession> {
			await AgentLifecycleManager.global().park(id);
			const parked = AgentRegistry.global().get(id);
			if (parked?.status !== "parked") throw new Error(`Expected ${id} parked, got ${parked?.status}`);
			const owner = {
				sessionManager: { getCwd: () => cwd, getArtifactManager: () => undefined, getSessionId: () => "live" },
				effectiveExtensionRoots: { explicit: [], mode: "merge", configured: [], configuredLevel: "user" },
			} as unknown as AgentSession;
			const reviver = await createPersistedSubagentReviverFactory({
				session: owner,
				authStorage,
				modelRegistry,
				settings,
				enableLsp: false,
			})(parked);
			if (typeof reviver !== "function") throw new Error("Expected a persisted reviver");
			const session = localSession(await reviver(parked));
			cleanups.push(() => session.dispose());
			return session;
		},
	};
}

it("caps the child's own level at the parent's effort, at spawn and on a later effort change", async () => {
	const run = await spawn("Capped", { parent: ThinkingLevel.Medium, level: Effort.High });

	expect(run.live.thinkingLevel).toBe(Effort.Medium);
	// What `agent://Capped/effort` calls on the child.
	const applied = await run.live.applyAgentModelChange({ effort: ThinkingLevel.High });
	expect(applied.effort).toBe(Effort.Medium);
}, 30_000);

it("keeps the parent's cap after a revive from the stored session", async () => {
	const run = await spawn("Revived", { parent: ThinkingLevel.Low });
	const revived = await run.reviveFromStoredSession();

	const applied = await revived.applyAgentModelChange({ effort: ThinkingLevel.High });

	expect(applied.effort).toBe(Effort.Low);
}, 30_000);

it("spawns the child with thinking off under a parent thinking off", async () => {
	const run = await spawn("Silent", { parent: ThinkingLevel.Off, level: AUTO_THINKING });

	expect(run.live.thinkingLevel).toBe(ThinkingLevel.Off);
	expect(run.live.isAutoThinking).toBe(false);
}, 30_000);

it("runs a child model whose floor is above the parent's effort at that floor", async () => {
	const run = await spawn("Floored", { parent: ThinkingLevel.Low, level: AUTO_THINKING, thinking: highAndMax });

	expect(run.live.thinkingLevel).toBe(Effort.High);
	const applied = await run.live.applyAgentModelChange({ effort: ThinkingLevel.Max });
	expect(applied.effort).toBe(Effort.High);
}, 30_000);

it("keeps a fixed maker above a medium parent at spawn and after revive", async () => {
	const run = await spawn("MakerFixed", {
		agent: "maker",
		parent: ThinkingLevel.Medium,
		modelOverride: "mock/mock-model:high",
		thinking: lowToXHigh,
	});
	expect(run.live.thinkingLevel).toBe(Effort.High);
	const revived = await run.reviveFromStoredSession();
	expect(revived.thinkingLevel).toBe(Effort.High);
	const applied = await revived.applyAgentModelChange({ effort: ThinkingLevel.XHigh });
	expect(applied.effort).toBe(Effort.XHigh);
}, 30_000);

it("holds a maker selector's fixed level to the operator's task ceiling", async () => {
	const run = await spawn("MakerCeiling", {
		agent: "maker",
		parent: ThinkingLevel.Medium,
		modelOverride: "mock/mock-model:xhigh",
		thinking: lowToXHigh,
		maxEffort: "high",
	});
	expect(run.live.thinkingLevel).toBe(Effort.High);
}, 30_000);

it("honors a fixed maker level even when the parent has thinking off", async () => {
	const run = await spawn("MakerOff", {
		agent: "maker",
		parent: ThinkingLevel.Off,
		modelOverride: "mock/mock-model:low",
	});
	expect(run.live.thinkingLevel).toBe(Effort.Low);
}, 30_000);

it("leaves a CUELO maker's effort range uncapped by the parent's effort", async () => {
	const run = await spawn("MakerRange", {
		agent: "maker",
		parent: ThinkingLevel.Low,
		level: Effort.High,
		thinking: lowToXHigh,
		makerEffort: { start: "high", max: "xhigh" },
	});

	expect(run.live.thinkingLevel).toBe(Effort.High);
	const applied = await run.live.applyAgentModelChange({ effort: ThinkingLevel.XHigh });
	expect(applied.effort).toBe(Effort.XHigh);
}, 30_000);
