import { expect, it } from "bun:test";
import type { Context, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { buildTransformedCodexRequestBody } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { PersistentThinking } from "@oh-my-pi/pi-coding-agent/session/persistent-thinking";

const model = getBundledModel<"openai-codex-responses">("openai-codex", "gpt-6.3-astra");
const start = Date.UTC(2026, 11, 10, 4);
const first: Context = { messages: [{ role: "user", content: "verify", timestamp: start }] };
const more: Context = { messages: [...first.messages, { role: "developer", content: "continue", timestamp: start + 1000 }] };

it("keeps retry bytes, replays a compacted prefix and never renews the request's deadline", async () => {
	const mode = new PersistentThinking({ root: true });
	const finish = mode.begin(model, start)!;
	const options: SimpleStreamOptions = { sessionId: "one", disableReasoning: true, minimizeEffort: true };
	const initial = mode.transform(first, model, options, start, start);
	expect(options).toMatchObject({ reasoning: "persistent", disableReasoning: false, minimizeEffort: false });
	expect(mode.transform(first, model, { sessionId: "one" }, start, start + 2000)).toEqual(initial);
	const body = await buildTransformedCodexRequestBody(model, initial, { reasoning: options.reasoning });
	expect(body.reasoning?.effort).toBe("disabled");
	expect(JSON.stringify(body.input)).toContain("2026-12-11T04:00:00.000Z");
	expect(body.tools).toBeUndefined();
	const next = mode.transform(more, model, { sessionId: "one" }, start, start + 50_000_000);
	expect(next.messages.slice(0, 2)).toEqual(initial.messages);
	expect(mode.replayPrefix(more.messages, 2, model)).toEqual(next.messages.slice(0, -1));
	const compacted = { messages: more.messages.slice(1) };
	const restored = mode.transform(compacted, model, { sessionId: "one" }, start, start + 60_000_000);
	expect(restored.messages.at(-1)?.content).toContain("2026-12-11T04:00:00.000Z");
	const expired: SimpleStreamOptions = { sessionId: "one" };
	expect(mode.transform(compacted, model, expired, start, start + 86_400_000).messages.at(-1)?.content).toContain("disabled");
	expect(expired.reasoning).toBeUndefined();
	finish();
});

it("isolates a turn from children, denied models, steering, changed sessions and late cleanup", () => {
	const mode = new PersistentThinking({ root: true, deadline: start + 5000 });
	expect(new PersistentThinking({ root: false }).begin(model, start)).toBeUndefined();
	expect(mode.begin({ ...model, supportsPersistentThinking: false }, start)).toBeUndefined();
	expect(mode.begin({ ...model, baseUrl: "https://example.org" }, start)).toBeUndefined();
	const finish = mode.begin(model, start)!;
	expect(mode.transform(first, model, {}, start, start).messages.at(-1)?.content).toContain("04:00:05.000Z");
	mode.userInput();
	const ordinary: SimpleStreamOptions = {};
	const retired = mode.transform(more, model, ordinary, start, start + 2000);
	expect(ordinary.reasoning).toBeUndefined();
	expect(retired.messages[1]?.content).toContain("04:00:05.000Z");
	expect(retired.messages.at(-1)?.content).toContain("disabled");
	const newer = mode.begin(model, start)!;
	finish();
	expect(mode.transform(first, model, { sessionId: "first" }, start, start)).not.toBe(first);
	expect(mode.transform(first, model, { sessionId: "second" }, start, start)).toBe(first);
	newer();
	mode.begin(model, start)!();
	expect(mode.transform(first, model, {}, start, start)).toBe(first);
});
