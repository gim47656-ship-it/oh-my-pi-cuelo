import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { getEditStore } from "@oh-my-pi/pi-coding-agent/edit/store";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { cfgEditMode } from "@oh-my-pi/pi-coding-agent/edit/settings";
import { TempDir } from "@oh-my-pi/pi-utils";

function createSession(cwd: string): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getSessionSpawns: () => "*",
		getArtifactsDir: () => path.join(cwd, "artifacts"),
		allocateOutputArtifact: async () => ({ id: "artifact-1", path: path.join(cwd, "artifact-1.log") }),
		settings: Settings.isolated(),
		enableLsp: false,
	};
}

function resultText(result: { content: { type: string; text?: string }[] }): string {
	return result.content
		.filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
		.map(b => b.text)
		.join("\n");
}

const HASHLINE_HEADER_LINE = /^\[([^#\r\n]+)#([0-9A-F]{4})\]$/;

describe("write tool hashline header", () => {
	let tmp: TempDir;
	let tmpDir: string;
	let session: ToolSession;
	const write = async (file: string, content: string) =>
		resultText(await new WriteTool(session).execute("write", { path: file, content }));
	const patchFirstLine = (headerLine: string, line: string) =>
		new EditTool(session, "hashline").execute("edit", { input: `${headerLine}\nPUT 1-1:\n+${line}\n` });

	beforeAll(() => Settings.init({ inMemory: true }));
	beforeEach(() => {
		tmp = TempDir.createSync("write-hashline-test-");
		tmpDir = tmp.path();
		session = createSession(tmpDir);
		cfgEditMode.set(session.settings, "hashline");
	});
	afterEach(() => tmp.remove());

	it("inserts a fresh [path#TAG] header whose tag the hashline patcher accepts without a read", async () => {
		const filePath = path.join(tmpDir, "module.ts");
		const content = "export const value = 42;\nexport const flag = true;\n";
		const [headerLine = "", writeLine] = (await write(filePath, content)).split("\n");
		const [, headerPath, tag] = HASHLINE_HEADER_LINE.exec(headerLine)!;
		expect(headerPath).toBe("module.ts");
		expect(writeLine).toBe(`Successfully wrote ${content.length} bytes to module.ts`);
		expect(getEditStore(session).byHashText(filePath, tag)).toBe(content);

		await patchFirstLine(headerLine, "export const value = 43;");
		expect(await Bun.file(filePath).text()).toBe("export const value = 43;\nexport const flag = true;\n");
	});

	const numbered = (count: number) => Array.from({ length: count }, (_, index) => `line ${index + 1}\n`).join("");
	const edit = async (input: string) => await new EditTool(session, "hashline").execute("edit", { input });
	const headerOf = (result: { content: { type: string; text?: string }[] }) =>
		resultText(result)
			.split("\n")
			.find(line => HASHLINE_HEADER_LINE.test(line)) ?? "";

	it.each([
		["a path", "long.txt", "long.txt"],
		["a local:// URL", "local://long.txt", "artifacts/local/long.txt"],
	])("keeps every line of a file written to %s editable after an edit that shifts them", async (_case, target, file) => {
		const [headerLine = ""] = (await write(target, numbered(60))).split("\n");
		const first = await edit(`${headerLine}\nPUT 1-1:\n+one\n+and a half\n`);
		await edit(`${headerOf(first)}\nPUT 56-56:\n+changed\n`);
		const lines = (await Bun.file(path.join(tmpDir, file)).text()).split("\n");
		expect(lines.slice(54, 57)).toEqual(["line 54", "changed", "line 56"]);
	});

	it.each([
		["a partial read", Array.from({ length: 10 }, (_, index) => index + 1)],
		["output that showed no whole line but the first", [0, 1]],
	])("still refuses unread lines after an edit that followed %s", async (_case, seen) => {
		const filePath = path.join(tmpDir, "partial.txt");
		await Bun.write(filePath, numbered(60));
		const tag = getEditStore(session).recordSnapshot(filePath, numbered(60), seen);
		const first = await edit(`[partial.txt#${tag}]\nPUT 1-1:\n+one\n+and a half\n`);
		expect(first.isError).not.toBe(true);
		const second = await edit(`${headerOf(first)}\nPUT 56-56:\n+changed\n`);
		expect(resultText(second)).toContain("line 55");
		expect(await Bun.file(filePath).text()).not.toContain("changed");
	});

	it("refuses an edit against output that showed no whole line", async () => {
		const filePath = path.join(tmpDir, "hidden.txt");
		await Bun.write(filePath, numbered(60));
		const tag = getEditStore(session).recordSnapshot(filePath, numbered(60), [0]);
		await edit(`[hidden.txt#${tag}]\nPUT 56-56:\n+changed\n`);
		expect(await Bun.file(filePath).text()).toBe(numbered(60));
	});

	it("carries each file's own snapshot when one edit names several URLs", async () => {
		const [headerA = ""] = (await write("local://a.txt", numbered(60))).split("\n");
		await write("local://b.txt", numbered(60));
		const fileB = path.join(tmpDir, "artifacts", "local", "b.txt");
		// b.txt still has the old write snapshot under a.txt's tag; line 30 changed since and was never shown.
		const changed = numbered(60).replace("line 30", "line thirty");
		await Bun.write(fileB, changed);
		const tagB = getEditStore(session).recordSnapshot(fileB, changed, [1]);
		const both = await edit(`${headerA}\nPUT 1-1:\n+one\n[local://b.txt#${tagB}]\nPUT 1-1:\n+one\n`);
		const headerB = resultText(both)
			.split("\n")
			.findLast(line => HASHLINE_HEADER_LINE.test(line));
		expect(headerB).toStartWith("[local://b.txt#");
		expect(await Bun.file(fileB).text()).toStartWith("one\n");
		await edit(`${headerB}\nPUT 30-30:\n+changed\n`);
		expect(await Bun.file(fileB).text()).not.toContain("changed");
	});

	it("names a local:// write by its URL, and the header round-trips through edit and write", async () => {
		const backingPath = path.join(tmpDir, "artifacts", "local", "notes.ts");
		const content = "export const enabled = false;\n";
		const [headerLine = "", writeLine] = (await write("local://notes.ts", content)).split("\n");
		expect(HASHLINE_HEADER_LINE.exec(headerLine)?.[1]).toBe("local://notes.ts");
		expect(writeLine).toBe(`Successfully wrote ${content.length} bytes to local://notes.ts`);
		await patchFirstLine(headerLine, "export const enabled = true;");
		expect(await Bun.file(backingPath).text()).toBe("export const enabled = true;\n");
		// The URL-form header also addresses the same file as a `write` path.
		await write(headerLine, "export const v = 2;\n");
		expect(await Bun.file(backingPath).text()).toBe("export const v = 2;\n");
	});

	it("omits the header outside hashline mode and reports UTF-8 bytes, not string length", async () => {
		cfgEditMode.set(session.settings, "replace");
		expect(await write(path.join(tmpDir, "plain.txt"), "no anchors here\n")).toBe(
			"Successfully wrote 16 bytes to plain.txt",
		);
		expect(await write(path.join(tmpDir, "notes.txt"), "café\n")).toBe("Successfully wrote 6 bytes to notes.txt");
	});

	it("writes numbered data verbatim but still strips copied read rows", async () => {
		for (const [file, data] of [
			["disassembly.txt", "100000000: 30 00 00 54 bc.eq 0x100000004\n100000004: c0 03 5f d6 ret\n"],
			["manual_000.tsv", "1|alpha\tone\n2|beta\ttwo\n"],
		]) {
			expect(await write(path.join(tmpDir, file), data)).not.toContain("auto-stripped");
			expect(await Bun.file(path.join(tmpDir, file)).text()).toBe(data);
		}

		const headerPath = path.join(tmpDir, "header.ts");
		await write(headerPath, "[header.ts#1A2B]\n1:const a = 1;\n2:const b = 2;\n");
		expect(await Bun.file(headerPath).text()).toBe("const a = 1;\nconst b = 2;\n");

		const echoPath = path.join(tmpDir, "echo.ts");
		await Bun.write(echoPath, "const a = 1;\nconst b = 2;\n");
		getEditStore(session).recordSnapshot(echoPath, "const a = 1;\nconst b = 2;\n");
		expect(await write(echoPath, "1:const a = 1;\n2:const b = 2;\n3:const c = 3;\n")).toContain("auto-stripped");
		expect(await Bun.file(echoPath).text()).toBe("const a = 1;\nconst b = 2;\nconst c = 3;\n");
	});
});
