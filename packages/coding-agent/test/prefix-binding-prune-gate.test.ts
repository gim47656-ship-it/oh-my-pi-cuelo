import { describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { SUPERSEDED_NOTICE, USELESS_NOTICE } from "@oh-my-pi/pi-agent-core/compaction/pruning";
import type { AssistantMessage, Context, Model, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

import { type SessionHarness, useSessionHarness } from "./helpers/agent-session-8";
import { createPrefixBindingModel, createUnboundModel } from "./helpers/Ucodingagen19";

const OLD_RESULT = "old file contents\n".repeat(100);
const NEW_RESULT = "new file contents\n".repeat(100);

function createGpt62Model(): Model<"openai-codex-responses"> {
	return buildModel({
		id: "gpt-6.2-sol",
		name: "GPT-6.2 Sol",
		api: "openai-codex-responses",
		provider: "openai-codex",
		baseUrl: "https://chatgpt.com/backend-api",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 272_000,
		maxTokens: 128_000,
	});
}

function usage(): AssistantMessage["usage"] {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function assistant(model: Model, content: AssistantMessage["content"], timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: usage(),
		timestamp,
	};
}

function toolResult(toolCallId: string, text: string, timestamp: number): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "read",
		content: [{ type: "text", text }],
		isError: false,
		timestamp,
	};
}

function newSession(harness: SessionHarness, model: Model, settings: Record<string, unknown> = {}): AgentSession {
	const sessionManager = SessionManager.inMemory(harness.cwd);
	const now = Date.now();
	sessionManager.appendMessage({ role: "user", content: "Read the file twice.", timestamp: now - 500 });
	for (const [label, text, timestamp] of [
		["old", OLD_RESULT, now - 400],
		["new", NEW_RESULT, now - 300],
	] as const) {
		const id = `read-${label}`;
		sessionManager.appendMessage(
			assistant(model, [{ type: "toolCall", id, name: "read", arguments: { path: "src/foo.ts" } }], timestamp),
		);
		sessionManager.appendMessage(toolResult(id, text, timestamp + 50));
	}
	sessionManager.appendMessage(
		assistant(model, [{ type: "toolCall", id: "empty", name: "search", arguments: {} }], now - 200),
	);
	sessionManager.appendMessage({ ...toolResult("empty", OLD_RESULT, now - 150), toolName: "search", useless: true });
	sessionManager.appendMessage(assistant(model, [{ type: "text", text: "Done." }], now - 100));
	const { session } = harness.create({
		model,
		sessionManager,
		settings: {
			"compaction.dropUseless": true,
			"compaction.supersedeReads": true,
			"compaction.idleThresholdTokens": 120_000,
			...settings,
		},
	});
	session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
	return session;
}

async function runMaintenance(session: AgentSession): Promise<void> {
	const model = session.model;
	if (!model) throw new Error("Expected an active model");
	const finalAssistant = assistant(model, [{ type: "text", text: "Done." }], Date.now());
	session.agent.emitExternalEvent({ type: "message_end", message: finalAssistant });
	session.agent.emitExternalEvent({ type: "agent_end", messages: [finalAssistant] });
	await session.waitForIdle();
}

function results(messages: readonly AgentMessage[]): string[] {
	return messages.flatMap(message =>
		message.role === "toolResult" && message.content[0]?.type === "text" ? [message.content[0].text] : [],
	);
}

describe("prefix-bound stale-result pruning", () => {
	const harness = useSessionHarness();
	const warm = {
		state: "warm",
		inferred: false,
		tier: "short",
		touchedAt: Date.now(),
		cachedTokens: 500,
		nextTokens: 500,
	} as const;
	const expired = { ...warm, state: "cold", reason: { kind: "expired", at: Date.now() - 1 } } as const;
	const kept = [OLD_RESULT, NEW_RESULT, OLD_RESULT];
	const flushed = [SUPERSEDED_NOTICE, NEW_RESULT, USELESS_NOTICE];

	it.each([
		["expired", expired, {}, flushed],
		["refresh missed", { ...expired, reason: { kind: "refresh-missed" } }, { idle: false }, flushed],
		["unknown", undefined, {}, kept],
		["warm", warm, {}, kept],
		["persistent", expired, { persistent: true }, kept],
		["switch", undefined, { switched: true }, flushed],
		["switch to warm", warm, { switched: true }, kept],
		["switch with inferred warmth", { ...warm, inferred: true }, { switched: true }, flushed],
		["experimental", expired, { experimental: true }, kept],
	] as const)("first user request: %s", async (_name, status, options, expected) => {
		const {
			switched,
			persistent,
			idle,
			experimental,
		}: {
			switched?: boolean;
			persistent?: boolean;
			idle?: boolean;
			experimental?: boolean;
		} = options;
		const target = persistent ? createGpt62Model() : createPrefixBindingModel();
		if (persistent) harness.authStorage.keys.setRuntime(target.provider, "test-key");
		const session = newSession(harness, switched ? createUnboundModel() : target, {
			"compaction.idleEnabled": idle ?? true,
			"compaction.experimentalContextManagement": experimental ?? false,
		});
		if (switched) await session.setModel(target);
		vi.spyOn(session, "getPromptCacheStatus").mockReturnValue(status);
		const send = vi.spyOn(session.agent, "prompt").mockImplementation(async () => {
			expect(results(session.agent.state.messages)).toEqual(expected);
			expect(results(session.sessionManager.buildSessionContext().messages)).toEqual(expected);
		});
		await session.prompt("Continue");
		expect(send).toHaveBeenCalledTimes(1);
	});

	it.each([false, true])("does not rewrite after a cold shake or its cancellation (cancel=%s)", async cancel => {
		const session = newSession(harness, createPrefixBindingModel(), {
			"compaction.idleEnabled": true,
			"compaction.idleMethodOrder": ["shake"],
			"compaction.idleThresholdTokens": 1,
		});
		vi.spyOn(session, "getPromptCacheStatus").mockReturnValue(expired);
		const shake = vi.spyOn(session, "shake").mockResolvedValue({
			mode: "elide",
			toolResultsDropped: 1,
			blocksDropped: 0,
			tokensFreed: 100,
		});
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
		if (cancel) expect(session.cancelPendingColdCompaction()).toBe(true);
		await session.prompt("Continue");
		expect(shake).toHaveBeenCalledTimes(cancel ? 0 : 1);
		expect(results(session.agent.state.messages)).toEqual(kept);
	});

	it("flushes both kinds after a turn if the cache has expired", async () => {
		const session = newSession(harness, createPrefixBindingModel());
		vi.spyOn(session, "getPromptCacheStatus").mockReturnValue(expired);
		await runMaintenance(session);
		expect(results(session.agent.state.messages)).toEqual(flushed);
	});

	it.each([
		["Claude Fable 5.1", createPrefixBindingModel, kept],
		["GPT-6.2 Sol", createGpt62Model, kept],
		["unbound control", createUnboundModel, flushed],
	] as const)("prunes a superseded read only without prefix binding (%s)", async (_name, createModel, expected) => {
		const session = newSession(harness, createModel());
		vi.spyOn(session, "getPromptCacheStatus").mockReturnValue(warm);
		await runMaintenance(session);
		expect(results(session.agent.state.messages)).toEqual(expected);
	});
});

// The prefix-binding class rule is scoped to the OpenAI Responses APIs ("on-api"),
// so a Bedrock-hosted GPT-6.2 row must never pick the flag up: the Converse
// provider only sends `thinking.block_binding` + the `anthropic_beta` header when
// `thinking.prefixBinding` and `compat.supportsThinkingBindingControls` agree
// (packages/ai/src/providers/amazon-bedrock.ts), and Bedrock rejects both.
describe("bedrock keeps the api-scoped prefix-binding flag off the wire", () => {
	function bedrockGpt62(): Model<"bedrock-converse-stream"> {
		return buildModel({
			id: "global.openai.gpt-6.2-sol",
			name: "GPT-6.2 Sol",
			api: "bedrock-converse-stream",
			provider: "amazon-bedrock",
			baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 272_000,
			maxTokens: 128_000,
		});
	}

	function bedrockPayload(model: Model<"bedrock-converse-stream">): Promise<unknown> {
		const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };
		const { promise, resolve } = Promise.withResolvers<unknown>();
		void streamSimple(model, context, {
			providerOptions: { bearerToken: "test-token" },
			reasoning: Effort.Max,
			maxTokens: 16,
			fetch: async () =>
				new Response(new Uint8Array(), {
					status: 200,
					headers: { "content-type": "application/vnd.amazon.eventstream" },
				}),
			onPayload: payload => resolve(payload),
		});
		return promise;
	}

	it("sends global.openai.gpt-6.2-sol on bedrock-converse-stream without thinking.block_binding or anthropic_beta", async () => {
		const model = bedrockGpt62();
		expect(model.thinking?.prefixBinding).toBeFalsy();

		const payload = (await bedrockPayload(model)) as {
			additionalModelRequestFields?: Record<string, unknown>;
		};
		expect(payload.additionalModelRequestFields).not.toHaveProperty(["thinking", "block_binding"]);
		expect(payload.additionalModelRequestFields).not.toHaveProperty("anthropic_beta");
	});

	it("still binds the prefix for the same row on openai-responses", () => {
		const model = buildModel({
			id: "gpt-6.2-sol",
			name: "GPT-6.2 Sol",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 272_000,
			maxTokens: 128_000,
		});
		expect(model.thinking?.prefixBinding).toBe(true);
	});
});
