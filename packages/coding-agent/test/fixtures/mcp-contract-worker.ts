/**
 * Worker fixture for the eval MCP prelude contract: boots the integrations
 * service's worker half, then hands the test its probe. The worker reaches
 * main's MCP manager only through the booted `MCPManager` global, as a real
 * subagent worker does.
 */
import { type MessagePort, parentPort } from "node:worker_threads";
import { Settings } from "../../src/config/settings";
import { createMcpEvalPrelude, type EvalPreludeContext } from "../../src/eval/preludes";
import {
	MCPManager,
	type MCPDeferredServer,
	type MCPManagerApi,
	type MCPPublicServerConfig,
} from "../../src/mcp/manager";
import { scopeMCPManager } from "../../src/mcp/server-scope";
import { setCurrentThreadId } from "../../src/thread/identity";
import type { WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import { integrationsThreadService } from "../../src/thread/services/integrations";
import type { ToolSession } from "../../src/tools";

/** Outcome of one prelude host call. */
export interface PreludeOutcome {
	details?: unknown;
	error?: string;
}

/** Scoped manager behavior observed from the worker. */
export interface ScopedContractSnapshot {
	status: "connected" | "connecting" | "disconnected";
	config: MCPPublicServerConfig | undefined;
	deferred: MCPDeferredServer[];
	waitError: string;
	toolsError: string;
}

/** Worker-side operations the contract test drives through RPC. */
export interface McpContractProbe {
	canConnectDeferred(): Promise<boolean>;
	connectionStatus(name: string): Promise<"connected" | "connecting" | "disconnected">;
	deferredServers(): Promise<MCPDeferredServer[]>;
	serverConfig(name: string): Promise<MCPPublicServerConfig | undefined>;
	/** Waits for one connection; resolves null on success or the sanitized error message. */
	waitForConnection(name: string): Promise<string | null>;
	prelude(parameters: unknown): Promise<PreludeOutcome>;
	scoped(): Promise<ScopedContractSnapshot>;
}

function isTestGlobals(value: unknown): value is { ready(probe: McpContractProbe): void } {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "ready") === "function";
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function sessionFor(manager: MCPManagerApi): ToolSession {
	return {
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
		mcpManager: manager,
	};
}

async function invokePrelude(manager: MCPManagerApi, parameters: unknown): Promise<PreludeOutcome> {
	const session = sessionFor(manager);
	const prelude = createMcpEvalPrelude(session);
	if (!prelude.invoke) return { error: "mcp prelude has no invoke" };
	const context: EvalPreludeContext = { session, toolCallId: "mcp-contract" };
	try {
		const result = await prelude.invoke(parameters, context);
		return { details: result.details };
	} catch (error) {
		return { error: errorText(error) };
	}
}

function buildProbe(): McpContractProbe {
	const managerOf = (): MCPManagerApi => {
		const manager = MCPManager.instance();
		if (!manager) throw new Error("mcp contract worker has no MCP manager");
		return manager;
	};
	return {
		canConnectDeferred: async () => "connectDeferred" in managerOf(),
		connectionStatus: async name => managerOf().getConnectionStatus(name),
		deferredServers: async () => managerOf().getDeferredServers(),
		serverConfig: async name => managerOf().getServerConfig(name),
		waitForConnection: async name => {
			try {
				await managerOf().waitForConnection(name);
				return null;
			} catch (error) {
				return errorText(error);
			}
		},
		prelude: async parameters => invokePrelude(managerOf(), parameters),
		scoped: async () => {
			const scoped = scopeMCPManager(managerOf(), ["live"]);
			let waitError = "";
			try {
				await scoped.waitForConnection("deferred");
			} catch (error) {
				waitError = errorText(error);
			}
			const tools = await invokePrelude(scoped, { action: "tools", server: "deferred" });
			return {
				status: scoped.getConnectionStatus("deferred"),
				config: scoped.getServerConfig("deferred"),
				deferred: await scoped.getDeferredServers(),
				waitError,
				toolsError: tools.error ?? "",
			};
		},
	};
}

const port = parentPort;
if (!port) throw new Error("fixture must run in a worker");

port.once("message", (init: { sync: MessagePort; counter: SharedArrayBuffer }) => {
	setCurrentThreadId("w1");
	const link: WorkerThreadLink = new RpcLink(
		{
			send: frame => port.postMessage(frame),
			listen: handler => {
				const listener = (frame: RpcFrame): void => handler(frame);
				port.on("message", listener);
				return () => port.off("message", listener);
			},
		},
		{ name: "mcp-contract-fixture", sync: { port: init.sync, counter: new Int32Array(init.counter) } },
	);
	integrationsThreadService.installWorker?.(link);
	link.handle("ping", nonce => nonce);
	link.handle("boot", async globals => {
		await integrationsThreadService.boot?.(globals[integrationsThreadService.name], link);
		const test = globals.test;
		if (!isTestGlobals(test)) throw new Error("mcp contract fixture: missing test globals");
		test.ready(buildProbe());
	});
	port.postMessage({ ready: true });
});
