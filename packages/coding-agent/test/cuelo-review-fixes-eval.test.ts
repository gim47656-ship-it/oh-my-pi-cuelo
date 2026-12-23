import { describe, expect, test } from "bun:test";
import { createMcpEvalPrelude, type EvalPreludeContext } from "../src/eval/preludes";
import type { ToolSession } from "../src/tools";

const python = Bun.which("python3");

/** Run the generated Python mcp prelude under real python3 and return the params `mcp.call` sends to the host. */
async function pythonCallParams(argsLiteral: string): Promise<unknown> {
	const prelude = createMcpEvalPrelude({} as ToolSession);
	const script = [
		"import asyncio, json",
		"_sent = []",
		"async def _omp_prelude(name, params):",
		"    _sent.append(params)",
		"    return {'details': None}",
		prelude.python,
		`asyncio.run(mcp.call('fixture', 'ping'${argsLiteral}))`,
		"print(json.dumps(_sent[0]))",
	].join("\n");
	const proc = Bun.spawn([python ?? "python3", "-c", script], { stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
	return JSON.parse(stdout);
}

describe.skipIf(!python)("Python mcp.call args", () => {
	test.each([
		["[]", ", []", []],
		["False", ", False", false],
		["0", ", 0", 0],
		['""', ', ""', ""],
	])("forwards falsy non-object %s unchanged so the host rejects it", async (_label, literal, expected) => {
		const params = await pythonCallParams(literal);
		expect(params).toEqual({ action: "call", server: "fixture", tool: "ping", args: expected });
		// Any manager access would mean the call got past validation toward the tool.
		const touched: PropertyKey[] = [];
		const mcpManager = new Proxy(
			{},
			{
				get: (_target, key) => {
					touched.push(key);
					return undefined;
				},
			},
		);
		const session = { mcpManager } as unknown as ToolSession;
		const context: EvalPreludeContext = { session, toolCallId: "py-mcp-args" };
		await expect(createMcpEvalPrelude(session).invoke!(params, context)).rejects.toThrow(
			"mcp.call args must be an object",
		);
		expect(touched).toEqual([]);
	});

	test.each([
		["omitted", "", {}],
		["None", ", None", {}],
		["a dict", ", {'q': 1}", { q: 1 }],
	])("sends %s args as an object", async (_label, literal, expected) => {
		expect(await pythonCallParams(literal)).toEqual({
			action: "call",
			server: "fixture",
			tool: "ping",
			args: expected,
		});
	});
});
