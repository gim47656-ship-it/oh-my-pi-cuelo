import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import type { SessionAffinity } from "../src/auth/affinity";
import { removeWithRetries } from "../../utils/src/temp";

const STICKY = (sessionId: string) => `session:sticky:deepseek:${sessionId}`;

describe("AuthStorage persistSessionPins: false", () => {
	let tempDir = "";
	let mainStore: SqliteAuthCredentialStore;
	let sideStore: SqliteAuthCredentialStore;
	let main: AuthStorage;
	let side: AuthStorage;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-pin-persist-"));
		const dbPath = path.join(tempDir, "agent.db");
		mainStore = await SqliteAuthCredentialStore.open(dbPath);
		sideStore = await SqliteAuthCredentialStore.open(dbPath);
		main = new AuthStorage(mainStore);
		side = new AuthStorage(sideStore, { persistSessionPins: false });
		await main.credentials.set("deepseek", [
			{ type: "api_key", key: "ds-key-a", source: "login" },
			{ type: "api_key", key: "ds-key-b", source: "login" },
		]);
		await side.reload();
	});

	afterEach(async () => {
		main.close();
		side.close();
		mainStore.close();
		sideStore.close();
		await removeWithRetries(tempDir);
	});

	test("a side storage reads the saved pin but never rewrites or deletes it", async () => {
		const first = await main.keys.get("deepseek", "s1");
		if (!first) throw new Error("no key selected");
		const saved = mainStore.getCache(STICKY("s1"));
		expect(saved).toBeTruthy();

		// The side storage routes the session to the saved account.
		expect(await side.keys.get("deepseek", "s1")).toBe(first);

		// Its failover, clear and new sessions stay in memory only.
		await side.limits.markReached("deepseek", "s1", { apiKey: first, retryAfterMs: 60_000 });
		expect(await side.keys.get("deepseek", "s1")).not.toBe(first);
		expect(sideStore.getCache(STICKY("s1"))).toBe(saved);
		expect(side.sessions.release("deepseek", "s1")).toBe(true);
		expect(sideStore.getCache(STICKY("s1"))).toBe(saved);
		// The released pin stays released even though the owner's saved row survives.
		expect((side.sessions as SessionAffinity).get("deepseek", "s1")).toBeUndefined();
		expect((main.sessions as SessionAffinity).get("deepseek", "s1")).toBeDefined();

		expect(await side.keys.get("deepseek", "s2")).toBeTruthy();
		expect(sideStore.getCache(STICKY("s2"))).toBeFalsy();
	});

	test("the default storage still writes and clears its pins", async () => {
		expect(await main.keys.get("deepseek", "s3")).toBeTruthy();
		expect(mainStore.getCache(STICKY("s3"))).toBeTruthy();
		expect(main.sessions.release("deepseek", "s3")).toBe(true);
		expect(mainStore.getCache(STICKY("s3"))).toBeFalsy();
	});
});
