// HANSE: listwise memory selection
/**
 * `mnemopi.recallRelevance: select` lets a small model choose what recall injects. Whatever that model does, a
 * session must not lose memory it would have had without it.
 */
import { Database } from "bun:sqlite";
import { afterEach, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadMnemopiConfig } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import { loadMnemopi, loadMnemopiCore } from "@oh-my-pi/pi-coding-agent/mnemopi/module";
import { guessMemories, type SelectionRequest } from "@oh-my-pi/pi-coding-agent/mnemopi/select";
import { MnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

await Promise.all([loadMnemopi(), loadMnemopiCore()]);

const DIM = 1536;
const DEPLOY = "The deploy runbook lives in the ops wiki";
const SERIAL = "Serial port handshake needs DTR raised first";
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** The embedding endpoint refuses texts that contain this. */
const UNEMBEDDABLE = "unembeddable";

/** Deploy texts and serial texts point different ways; everything else sits between. */
function embedding(text: string): number[] {
	const vector = Array.from({ length: DIM }, () => 0);
	vector[0] = /deploy/i.test(text) ? 1 : 0.2;
	vector[1] = /serial|handshake/i.test(text) ? 1 : 0.2;
	return vector;
}

async function openState(selectionRequest: SelectionRequest) {
	const dir = TempDir.createSync("mnemopi-select-");
	cleanups.push(() => dir.remove());
	const embedded: string[] = [];
	const server = Bun.serve({
		port: 0,
		async fetch(request) {
			const { input } = (await request.json()) as { input: string | string[] };
			embedded.push(...[input].flat());
			if ([input].flat().some(text => text.includes(UNEMBEDDABLE))) return new Response("rejected", { status: 400 });
			return Response.json({ data: [input].flat().map(text => ({ embedding: embedding(text) })) });
		},
	});
	cleanups.push(() => server.stop(true));
	const settings = Settings.isolated({
		"memory.backend": "mnemopi",
		"mnemopi.scoping": "global",
		"mnemopi.dbPath": dir.join("mnemopi.db"),
		"mnemopi.llmMode": "none",
		"mnemopi.autoRecall": true,
		"mnemopi.recallRelevance": "select",
		"mnemopi.embeddingModel": "openai/text-embedding-3-small",
		"mnemopi.embeddingApiUrl": `http://127.0.0.1:${server.port}/v1`,
		"mnemopi.embeddingApiKey": "test-key",
	});
	const sessionManager = SessionManager.create(dir.path(), dir.join("sessions"));
	const state = new MnemopiSessionState({
		sessionId: sessionManager.getSessionId(),
		config: loadMnemopiConfig(settings, dir.path()),
		session: {
			sessionId: sessionManager.getSessionId(),
			settings,
			sessionManager,
			modelRegistry: { getApiKeyForProvider: async () => undefined, resolver: () => async () => undefined },
			emitNotice: () => {},
			getHindsightSessionState: () => undefined,
			subscribe: () => () => {},
		} as never,
		selectionRequest,
		selectionTimeoutMs: 500,
	});
	cleanups.push(() => state.dispose({ consolidate: false }));
	await state.memory.remember(DEPLOY);
	await state.memory.remember(SERIAL);
	await state.memory.flushExtractions();
	embedded.length = 0;
	return { state, sessionManager, embedded };
}

/** Answers the pick with the number the list gives the memory that contains `text`. */
function picking(text: string): SelectionRequest {
	return async ({ step, prompt }) =>
		step === "guess"
			? "a guessed memory sentence"
			: (/^\[(\d+)\]/.exec(prompt.split("\n").find(line => line.includes(text)) ?? "")?.[1] ?? "없음");
}

it("injects only the memories the model picks", async () => {
	const { state } = await openState(picking("handshake"));
	const context = (await state.beforeAgentStartPrompt("where is the deploy runbook?"))?.context;
	expect(context).toContain(SERIAL);
	expect(context).not.toContain(DEPLOY);
});

it("searches for a guess while the model still writes the next one", async () => {
	let embedded: string[] = [];
	const request: SelectionRequest = async ({ step, prompt }, signal, onText) => {
		if (step === "pick") return await picking("handshake")({ step, prompt, systemPrompt: "", maxTokens: 1 }, signal);
		onText?.("serial port guess\nhalf a li");
		// The reply ends only once the first guess was embedded; otherwise the selection times out.
		while (!embedded.some(text => text.includes("serial port guess"))) {
			signal.throwIfAborted();
			await Bun.sleep(1);
		}
		expect(embedded.join()).not.toContain("half a li");
		return "serial port guess\nhalf a line, then the rest";
	};
	const opened = await openState(request);
	embedded = opened.embedded;
	const context = (await opened.state.beforeAgentStartPrompt("where is the deploy runbook?"))?.context;
	expect(context).toContain(SERIAL);
	expect(context).not.toContain(DEPLOY);
	expect(embedded.filter(text => text.includes("serial port guess"))).toHaveLength(1);
});

it("reports the guesses of a model that takes over after another one failed", async () => {
	const reported: string[] = [];
	let before: string[] = [];
	const guesses = await guessMemories(
		"query",
		async (_request, _signal, onText) => {
			onText?.("first model guess\n");
			onText?.("fallback model guess\n");
			before = [...reported];
			return "fallback model guess\nlast model guess";
		},
		new AbortController().signal,
		guess => reported.push(guess),
	);
	expect(before).toEqual(["first model guess", "fallback model guess"]);
	expect(guesses).toEqual(["fallback model guess", "last model guess"]);
});

it("embeds only the head and tail of a long request", async () => {
	const { state, embedded } = await openState(picking("handshake"));
	await state.collectScopedRecallResults(`HEAD ${"pasted log line ".repeat(300)} TAIL`);
	const view = embedded.find(text => text.includes("HEAD"));
	expect(view).toContain("TAIL");
	expect(Math.max(...embedded.map(text => text.length))).toBeLessThan(400);
});

it("counts the picked memories without holding up the turn", async () => {
	const { state } = await openState(picking("handshake"));
	await state.beforeAgentStartPrompt("where is the deploy runbook?");
	await state.memory.getStats();
	using db = new Database(state.memory.dbPath!, { readonly: true });
	expect(db.query("SELECT content, recall_count AS n FROM working_memory ORDER BY n").all()).toEqual([
		{ content: DEPLOY, n: 0 },
		{ content: SERIAL, n: 1 },
	]);
});

it("injects nothing and records why when the model finds no relevant memory", async () => {
	const { state, sessionManager } = await openState(async ({ step }) => (step === "guess" ? "" : "없음"));
	expect((await state.beforeAgentStartPrompt("deploy runbook?"))?.context ?? "").not.toContain(DEPLOY);
	expect(sessionManager.getEntries()).toContainEqual(
		expect.objectContaining({
			customType: "mnemopi-recall-gated",
			data: expect.objectContaining({ reason: "selection" }),
		}),
	);
	// A search asked for by name still answers with its nearest memories.
	expect((await state.collectScopedRecallResults("deploy runbook"))[0]?.content).toBe(DEPLOY);
});

it.each([
	["the request fails", async () => Promise.reject(new Error("offline"))],
	["the reply is not a choice", async () => "I cannot help with that"],
	["the reply names a number outside the list", async ({ step }) => (step === "guess" ? "" : "4999")],
	[
		"the reply only mentions a number",
		async ({ step }) => (step === "guess" ? "" : "Unable to rank; retry in 1 second"),
	],
	["the reply is cut off", async ({ step }) => (step === "guess" ? "" : "[0,")],
	["the guess request fails", async ({ step }) => (step === "guess" ? Promise.reject(new Error("offline")) : "없음")],
	["the request never answers", () => new Promise(() => {})],
	["a guess cannot be embedded", async ({ step }) => (step === "guess" ? `a guess that is ${UNEMBEDDABLE}` : "없음")],
] as ReadonlyArray<[string, SelectionRequest]>)("recalls as usual when %s", async (_case, request) => {
	const { state } = await openState(request);
	expect((await state.beforeAgentStartPrompt("where is the deploy runbook?"))?.context).toContain(DEPLOY);
});

it("recalls by keyword when no stored memory has an embedding", async () => {
	const { state } = await openState(async ({ step }) => (step === "guess" ? "" : "없음"));
	using db = new Database(state.memory.dbPath!);
	db.run("DELETE FROM memory_embeddings");
	expect((await state.collectScopedRecallResults("deploy runbook"))[0]?.content).toBe(DEPLOY);
	expect((await state.beforeAgentStartPrompt("where is the deploy runbook?"))?.context).toContain(DEPLOY);
});
