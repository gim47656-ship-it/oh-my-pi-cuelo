// HANSE: recall compares the query with the whole bank, and a named period is a bounded boost.
import { describe, expect, it } from "bun:test";
import { type BeamMemoryState, initBeam } from "@oh-my-pi/pi-mnemopi/core/beam";
import { countRecalled, recall, recallPool } from "@oh-my-pi/pi-mnemopi/core/beam/recall";
import { currentEmbeddingModel } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { namedDateWindow } from "@oh-my-pi/pi-mnemopi/core/temporal-parser";
import { openDatabase } from "@oh-my-pi/pi-mnemopi/db";
import { TempDir } from "@oh-my-pi/pi-utils";
import { beamState, owned } from "./helpers/Umnemopi1";

const DAY = 86_400_000;
const NO_COUNT = { updateRecallCounts: false } as const;

function bank(path = ":memory:"): BeamMemoryState {
	const db = owned(openDatabase(path));
	initBeam(db);
	return beamState("full-bank", db);
}

function remember(
	beam: BeamMemoryState,
	id: string,
	content: string,
	vector: readonly number[],
	at = new Date(),
): void {
	const timestamp = at.toISOString();
	beam.db.run(
		`INSERT INTO working_memory (id, content, source, timestamp, session_id, importance, metadata_json, veracity, memory_type, scope, created_at)
		VALUES (?, ?, 'test', ?, ?, 0.5, '{}', 'unknown', 'unknown', 'global', ?)`,
		[id, content, timestamp, beam.sessionId, timestamp],
	);
	embed(beam, id, vector);
}

function embed(beam: BeamMemoryState, id: string, vector: readonly number[]): void {
	beam.db.run("INSERT OR REPLACE INTO memory_embeddings (memory_id, embedding_json, model) VALUES (?, ?, ?)", [
		id,
		JSON.stringify(vector),
		currentEmbeddingModel(),
	]);
}

describe("recall over the whole bank", () => {
	it("finds the closest memory behind more than 500 newer ones", async () => {
		const beam = bank();
		remember(beam, "old", "serial port handshake decision", [1, 0], new Date(Date.now() - 90 * DAY));
		for (let index = 0; index < 600; index++) remember(beam, `new-${index}`, `unrelated note ${index}`, [0.1, 0.99]);
		const [first] = await recall(beam, "rs232 연결 순서", 5, { queryEmbedding: [1, 0], ...NO_COUNT });
		expect(first?.id).toBe("old");
	});

	it("scores a memory by its current vector after the vector is added, rewritten in place or deleted", async () => {
		using dir = TempDir.createSync("full-bank-");
		// Only a bank with a file keeps its vectors between recalls.
		const beam = { ...bank(dir.join("bank.db")), dbPath: dir.join("bank.db") };
		const top = async () => (await recall(beam, "질의", 1, { queryEmbedding: [1, 0], ...NO_COUNT }))[0];
		remember(beam, "a", "first note", [0.9, 0.43]);
		expect((await top())?.id).toBe("a");
		remember(beam, "b", "second note", [1, 0]);
		beam.db.run("UPDATE memory_embeddings SET created_at = '2026-01-01 00:00:00'");
		expect((await top())?.id).toBe("b");
		beam.db.run("UPDATE memory_embeddings SET embedding_json = '[0,1]' WHERE memory_id = 'b'");
		expect((await top())?.id).toBe("a");
		// Same length, same first 64 characters.
		const padded = (tail: string) => `[${"0,".repeat(40)}${tail}]`;
		const query = [...Array.from({ length: 40 }, () => 0), 1, 0];
		const score = async () => (await recall(beam, "질의", 1, { queryEmbedding: query, ...NO_COUNT }))[0]?.dense_score;
		beam.db.run("UPDATE memory_embeddings SET embedding_json = ?", [padded("1,0")]);
		expect(await score()).toBe(1);
		beam.db.run("UPDATE memory_embeddings SET embedding_json = ?", [padded("0,1")]);
		expect((await score()) ?? 0).toBe(0);
		beam.db.run("DELETE FROM memory_embeddings");
		expect((await top())?.dense_score ?? 0).toBe(0);
	});

	it.each(["오늘도 잘 부탁해요. 그 작업 이어서 해 줘", "Good to see you today! Now let's continue."])(
		"keeps the closest memory first after the greeting %s",
		async greeting => {
			const beam = bank();
			remember(beam, "old", "배포 절차 결정", [1, 0], new Date(Date.now() - 60 * DAY));
			remember(beam, "fresh", "다른 기록", [0.9, 0.43]);
			const [first] = await recall(beam, greeting, 2, { queryEmbedding: [1, 0], ...NO_COUNT });
			expect(first?.id).toBe("old");
		},
	);

	it("prefers the named period between equally close memories, not over a clearly closer one", async () => {
		const beam = bank();
		const query = "2026-03-10 기록";
		remember(beam, "inside", "기록 하나", [0.9, 0.43], new Date("2026-03-10T03:00:00Z"));
		remember(beam, "outside", "기록 둘", [0.9, 0.43], new Date("2026-04-20T03:00:00Z"));
		const ids = async () =>
			(await recall(beam, query, 3, { queryEmbedding: [1, 0], ...NO_COUNT })).map(row => row.id);
		expect(await ids()).toEqual(["inside", "outside"]);
		remember(beam, "closest", "기록 셋", [1, 0], new Date("2026-04-20T03:00:00Z"));
		expect((await ids())[0]).toBe("closest");
	});
});

describe("recallPool", () => {
	it("returns the nearest memories of every view, and counts only the ones used", async () => {
		const beam = bank();
		remember(beam, "x", "x note", [1, 0, 0]);
		remember(beam, "y", "y note", [0, 1, 0]);
		remember(beam, "z", "z note", [0, 0, 1]);
		const pool = recallPool(
			beam,
			"질의",
			[
				[1, 0, 0],
				[0, 1, 0],
			],
			1,
		);
		expect(pool.map(row => row.id).sort()).toEqual(["x", "y"]);
		countRecalled(
			beam,
			pool.filter(row => row.id === "x"),
		);
		const counts = beam.db.query("SELECT id, recall_count AS n FROM working_memory ORDER BY id").all();
		expect(counts).toEqual([
			{ id: "x", n: 1 },
			{ id: "y", n: 0 },
			{ id: "z", n: 0 },
		]);
		expect(recallPool(beam, "질의", [[1, 0, 0]], 5, { includeWorking: false })).toEqual([]);
	});
});

it.each([
	["12월 3일에 정한 것", { from: "2026-12-02", to: "2026-12-04" }],
	["11월 말 작업", { from: "2026-11-19", to: "2026-11-30" }],
	["작년 말고 2025년 2월", { from: "2025-02-01", to: "2025-02-28" }],
	["어제 하던 일", { from: "2026-12-25", to: "2026-12-27" }],
	["what we decided Yesterday", { from: "2026-12-25", to: "2026-12-27" }],
	["the day before yesterday", { from: "2026-12-24", to: "2026-12-26" }],
	["the fix from 3 weeks ago", { from: "2026-12-02", to: "2026-12-10" }],
	["지난주 토요일 결정", { from: "2026-12-13", to: "2026-12-21" }],
	["decided last week", { from: "2026-12-13", to: "2026-12-21" }],
	["이번 주에 결정한 것", { from: "2026-12-20", to: "2026-12-28" }],
	["decisions this week", { from: "2026-12-20", to: "2026-12-28" }],
	["이번 주제는 지난주에 정했나요?", { from: "2026-12-13", to: "2026-12-21" }],
	["지난 주문 내역", null],
	["지난주엔 뭘 결정했나요?", { from: "2026-12-13", to: "2026-12-21" }],
	["지난주까진 됐는데", { from: "2026-12-13", to: "2026-12-21" }],
	["3일 전 배포", { from: "2026-12-23", to: "2026-12-25" }],
	["오늘도 잘 부탁해요", null],
	["13월 계획", null],
] as const)("reads the period named in %s", (text, window) => {
	expect(namedDateWindow(text, new Date("2026-12-27T03:00:00Z"))).toEqual(window);
});
