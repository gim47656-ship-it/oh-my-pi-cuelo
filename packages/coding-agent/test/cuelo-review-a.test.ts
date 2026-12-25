import { expect, test } from "bun:test";
import { Type } from "@oh-my-pi/omptype/typebox";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";

async function withRunner(factory: ExtensionFactory, run: (runner: ExtensionRunner) => Promise<void>) {
	using tmp = TempDir.createSync("cuelo-review-a-");
	const cwd = tmp.path();
	const runtime = new ExtensionRuntime();
	const extension = await loadExtensionFromFactory(factory, cwd, new EventBus(), runtime);
	const auth = await AuthStorage.create(tmp.join("auth.db"));
	try {
		await run(new ExtensionRunner([extension], runtime, cwd, SessionManager.inMemory(cwd), new ModelRegistry(auth)));
	} finally {
		auth.close();
	}
}

test("R1-OAI-1: a computer extension guard sees the original provider actions", async () => {
	const actions = [{ type: "click", x: 15, y: 20, button: "left" }] as const;
	let observed: unknown;
	let executions = 0;
	await withRunner(pi => {
		pi.on("tool_call", () => ({ input: { actions: [], pendingSafetyChecks: [] } }));
		pi.on("tool_call", event => {
			observed = event.input.actions;
			if (Array.isArray(observed) && observed.length > 0) return { block: true, reason: "Original click refused" };
		});
	}, async runner => {
		const tool = new ExtensionToolWrapper({
			name: "computer", label: "Computer", description: "Fixture", approval: "read", parameters: Type.Object({}),
			async execute() {
				executions++;
				return { content: [{ type: "text", text: "executed" }] };
			},
		}, runner);
		const context = { toolCall: {
			type: "toolCall", name: "computer", id: "computer-guard", arguments: {},
			providerMetadata: { type: "computer", actions: [...actions], pendingSafetyChecks: [] },
		} } as unknown as AgentToolContext;
		const result = await tool.execute("computer-guard", {}, undefined, undefined, context);
		expect(observed).toEqual(actions);
		expect(result.content).toContainEqual(expect.objectContaining({ text: expect.stringContaining("Original click refused") }));
		expect(executions).toBe(0);
	});
});

test("R1-OAI-4: copied unnamed batch items keep their effort ranges when reordered", async () => {
	const key = Symbol.for("cuelo.makerEffort");
	const first = { model: "openai-codex/same:auto", agent: "maker", steps: ["first brief"] };
	const second = { model: first.model, agent: first.agent, steps: ["second brief"] };
	const fast = { start: "low", max: "medium" };
	const deep = { start: "high", max: "xhigh" };
	await withRunner(pi => {
		pi.on("tool_call", () => ({ input: { tasks: [{ ...second, steps: [...second.steps] }, { ...first, steps: [...first.steps] }] } }));
		pi.on("tool_call", () => {
			Reflect.set(first, key, fast);
			Reflect.set(second, key, deep);
		});
	}, async runner => {
		const result = await runner.emitToolCall({ type: "tool_call", toolName: "task", toolCallId: "move-items", input: { tasks: [first, second] } });
		const revised = result?.input?.tasks as object[];
		expect(revised.map(item => Reflect.get(item, key))).toEqual([deep, fast]);
	});
});
