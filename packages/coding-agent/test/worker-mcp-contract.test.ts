/**
 * Worker eval MCP prelude contract: listing, per-server status and transport
 * metadata, deferred discovery, connection waiting and the existing session
 * permission gates, all through a real worker thread and RpcLink. Server
 * configs carry secrets on main; none of them may cross the bridge.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { disposeLocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { MCPManager } from "../src/mcp/manager";
import { scopeMCPManager } from "../src/mcp/server-scope";
import type { MCPHttpServerConfig } from "../src/mcp/types";
import { integrationsThreadService } from "../src/thread/services/integrations";
import type { McpContractProbe } from "./fixtures/mcp-contract-worker";
import { startServiceWorker } from "./helpers/service-worker";

const LIVE_SECRET = "Bearer LIVE_SECRET_TOKEN";
const DEFERRED_SECRET = "Bearer DEFERRED_SECRET_TOKEN";

/** One MCP server answering initialize and tools/list over streamable HTTP. */
function startMcpServer(name: string, gate?: Promise<void>): { url: string; stop(): void } {
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (request.method !== "POST") return new Response(null, { status: 405 });
			const body = (await request.json()) as { id?: number | string; method: string };
			if (body.id === undefined) return new Response(null, { status: 202 });
			if (body.method === "initialize" && gate) await gate;
			const result =
				body.method === "initialize"
					? {
							protocolVersion: "2025-11-25",
							capabilities: { tools: {} },
							serverInfo: { name, version: "1" },
						}
					: { tools: [{ name: "probe", description: "Fixture", inputSchema: { type: "object" } }] };
			return Response.json({ jsonrpc: "2.0", id: body.id, result });
		},
	});
	return { url: server.url.toString(), stop: () => server.stop(true) };
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("worker eval MCP prelude contract", () => {
	it("lists, reads safe metadata, waits for connections, and follows existing permission gates", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-worker-mcp-contract-"));
		const liveServer = startMcpServer("live");
		const slowServer = startMcpServer("slow");
		const manager = new MCPManager(dir);
		const { promise: initializeGate, resolve: releaseInitialize } = Promise.withResolvers<void>();
		const gatedServer = startMcpServer("slow", initializeGate);
		cleanups.push(async () => {
			releaseInitialize();
			MCPManager.resetForTests();
			await manager.disconnectAll();
			liveServer.stop();
			slowServer.stop();
			gatedServer.stop();
			await disposeLocalMcpHost();
			fs.rmSync(dir, { recursive: true, force: true });
		});

		const liveConfig: MCPHttpServerConfig = {
			type: "http",
			url: `${liveServer.url}mcp`,
			headers: { Authorization: LIVE_SECRET },
		};
		const deferredConfig: MCPHttpServerConfig = {
			type: "http",
			url: `${slowServer.url}mcp`,
			headers: { Authorization: DEFERRED_SECRET },
		};
		await Bun.write(
			path.join(dir, ".mcp.json"),
			JSON.stringify({ mcpServers: { live: liveConfig, deferred: deferredConfig } }),
		);
		manager.setDeferConnect(true);
		await manager.discoverAndConnect({ enableProjectConfig: true, allowedServers: ["live", "deferred"] });
		await manager.connectServers({ live: liveConfig }, {}, undefined, 0);

		// Main holds the secret-bearing config; the worker may only see its transport.
		expect(manager.getServerConfig("live")).toMatchObject({
			type: "http",
			headers: { Authorization: LIVE_SECRET },
		});
		const scoped = scopeMCPManager(manager, ["live"]);
		expect(scoped.getServerConfig("live")).toEqual({ type: "http" });
		expect(await scoped.waitForConnection("live")).toBeUndefined();

		MCPManager.setInstance(manager);
		const fixture = await startServiceWorker<McpContractProbe>(new URL("./fixtures/mcp-contract-worker.ts", import.meta.url), [
			integrationsThreadService,
		]);
		cleanups.push(() => fixture.stop());
		const probe = fixture.probe;

		expect(await probe.canConnectDeferred()).toBe(false);
		expect(await probe.connectionStatus("live")).toBe("connected");
		expect(await probe.connectionStatus("deferred")).toBe("disconnected");
		expect(await probe.connectionStatus("isolated")).toBe("disconnected");
		expect(await probe.serverConfig("live")).toEqual({ type: "http" });
		expect(await probe.serverConfig("isolated")).toBeUndefined();

		const deferred = await probe.deferredServers();
		expect(JSON.stringify(deferred)).not.toContain("DEFERRED_SECRET_TOKEN");
		expect(JSON.stringify(deferred)).not.toContain(slowServer.url);
		expect(deferred.map(entry => ({ name: entry.name, transport: entry.transport }))).toEqual([
			{ name: "deferred", transport: "http" },
		]);

		// Worker eval prelude listing over the bridge.
		const servers = await probe.prelude({ action: "servers" });
		expect(servers.error).toBeUndefined();
		expect(servers.details).toEqual([
			{ name: "live", status: "connected", exposed: false, transport: "http", tools: ["probe"] },
			{ name: "deferred", status: "deferred", exposed: false, transport: "http", tools: [] },
		]);
		expect(JSON.stringify(servers.details)).not.toContain("SECRET_TOKEN");

		const liveTools = await probe.prelude({ action: "tools", server: "live" });
		expect(liveTools.error).toBeUndefined();
		expect((liveTools.details as Array<{ name: string }>).map(tool => tool.name)).toEqual(["probe"]);
		expect((await probe.prelude({ action: "tools", server: "isolated" })).error).toContain("not available");
		// No new connect privilege: the worker session cannot start a deferred server.
		expect((await probe.prelude({ action: "tools", server: "deferred" })).error).toContain("not connected");

		// Scope filtering still hides out-of-scope servers from the new methods.
		expect(await probe.scoped()).toEqual({
			status: "disconnected",
			config: undefined,
			deferred: [],
			waitError: expect.stringContaining("not available"),
			toolsError: expect.stringContaining("not available"),
		});

		// Connection wait path: status connecting -> worker waitForConnection -> connected.
		const slowConfig: MCPHttpServerConfig = { type: "http", url: `${gatedServer.url}mcp` };
		const pendingConnect = manager.connectServers({ slow: slowConfig }, {}, undefined, 0);
		for (let i = 0; i < 100 && (await probe.connectionStatus("slow")) !== "connecting"; i++) {
			await Bun.sleep(10);
		}
		expect(await probe.connectionStatus("slow")).toBe("connecting");
		const waiting = probe.prelude({ action: "tools", server: "slow" });
		expect(await probe.connectionStatus("slow")).toBe("connecting");
		releaseInitialize();
		expect((await waiting).details).toMatchObject([{ name: "probe" }]);
		await pendingConnect;
		expect(await probe.connectionStatus("slow")).toBe("connected");
		expect((await probe.prelude({ action: "servers" })).details).toContainEqual({
			name: "slow",
			status: "connected",
			exposed: false,
			transport: "http",
			tools: ["probe"],
		});

		// Worker wait errors stay visible but do not carry raw transport detail.
		expect(await probe.waitForConnection("isolated")).toBe('MCP server "isolated" is not connected');
		const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
		const closedUrl = closed.url.toString();
		closed.stop(true);
		const failingConfig: MCPHttpServerConfig = {
			type: "http",
			url: `${closedUrl}mcp?token=FAIL_SECRET_TOKEN`,
		};
		await manager.connectServers({ failing: failingConfig }, {}, undefined, 0);
		const failingWait = await probe.waitForConnection("failing");
		expect(failingWait).toBe('MCP server "failing" is not connected');
		expect(failingWait).not.toContain("FAIL_SECRET_TOKEN");
	}, 25_000);
});
