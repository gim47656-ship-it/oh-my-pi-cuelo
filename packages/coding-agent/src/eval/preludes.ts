import { type AgentToolContext, type AgentToolResult, type AgentToolUpdateCallback, type ToolApproval, toolResultDidNotSucceed } from "@oh-my-pi/pi-agent-core";
import * as fs from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { untilAborted } from "@oh-my-pi/pi-utils";
import { sanitizeSkillScriptName } from "../autolearn/managed-skills";
import type { CustomTool } from "../extensibility/custom-tools/types";
import { InternalUrlRouter, sessionResolveContext } from "../internal-urls";
import type { ToolSession } from "../tools";
import {
	approvalRestrictions,
	denyError,
	extensionAnswerable,
	requestApproval,
	resolveApproval,
	resolveApprovalFromContext,
} from "../tools/approval";

/** Host context supplied when an eval prelude calls back out of its language VM. */
export interface EvalPreludeContext {
	/** Live owning session; authorization is always resolved against its current preludes. */
	session: ToolSession;
	/** Tool-call-shaped identifier assigned to this individual host invocation. */
	toolCallId: string;
	/** The eval call whose cell made this invocation; journal approval records point at it, as `toolCallId` is synthetic. */
	parentToolCallId?: string;
	/** Cancellation signal for the active eval cell. */
	signal?: AbortSignal;
	/**
	 * The eval cell's `timeout` in ms, which the cell's watchdog suspends while this call runs; a call that sets
	 * no budget of its own takes this one. 0 when the cell has no timeout; absent when the call comes from no cell.
	 */
	cellTimeoutMs?: number;
	/** Ordinary agent tool context used for settings, UI, and provider metadata. */
	context?: AgentToolContext;
	/** Progress receiver shared with the active eval call. */
	onUpdate?: AgentToolUpdateCallback<unknown>;
	/**
	 * Write `text` into the calling cell's output now, ahead of the call's own result: a call that later fails,
	 * times out or loses its kernel keeps it. Absent when the call comes from no cell.
	 */
	print?: (text: string) => void;
	/**
	 * Journal what the calling cell changed so far but reports only when it ends (a Python cell's own file
	 * I/O), so a call that reads the change journal sees it. Absent when the cell has nothing deferred.
	 */
	syncFileChanges?: () => Promise<void>;
}

/** One host call of a prelude, as {@link EvalPreludeDefinition.describeCall} names and bounds it. */
export interface EvalPreludeCallInfo {
	/** The call as the cell wrote it (`tab.waitForDownload() on tab "main"`), for its stall error and a stopped cell's notice. */
	call: string;
	/**
	 * The call's own budget in ms. The eval bridge stops waiting once the call has run this long plus
	 * {@link cleanupMs}: it aborts the call and fails it inside the cell with a named error, the runtime left running.
	 * Absent: the bridge never gives up on the call.
	 */
	budgetMs?: number;
	/** How long the call may take past its budget to report and clean up after its own timeout. */
	cleanupMs?: number;
}

/**
 * A language prelude whose snippets run in eval VMs while its privileged handler
 * remains in the host process. Prelude definitions are capabilities, not tools:
 * they have no parameter schema, renderer, label, or load mode and never enter a
 * model tool inventory.
 */
export interface EvalPreludeDefinition {
	/** Stable bridge name and registration key. */
	name: string;
	/** Static Markdown documentation shown only while this prelude is enabled. */
	documentation: string;
	/**
	 * One-line listing summary, replacing the first `documentation` line; `""` lists
	 * the global by name alone. MCP eval namespaces set a model-written hint here.
	 */
	summary?: string;
	/** Extra doc topics served as `help://eval/<name>.<key>`; may be a lazy getter. */
	topics?: Readonly<Record<string, string>>;
	/**
	 * Short guide the session sends as a hidden message after the tool batch
	 * holding this prelude's first call, so the model can start without reading
	 * the `help://eval/<name>` topic (which keeps `documentation`) while the
	 * always-on tool description keeps one line. Sent again once the context no
	 * longer holds it. Sessions that cannot send it list the prelude as read-first.
	 */
	firstCallDocumentation?: string;
	/** The first-call guide is always nonblank; listings need not render a live getter just to check that. */
	hasFirstCallGuide?: true;
	/** JavaScript source installed into an ordinary JavaScript eval realm. */
	javascript: string;
	/** Python source installed into a Python eval kernel. */
	python: string;
	/** Globals owned by the snippets and removed when the prelude is replaced or disabled. */
	exports: readonly string[];
	/**
	 * Model-facing policy appended as its own system-prompt block while this
	 * prelude is advertised. Replayed by the hidden prelude notice when enabled
	 * mid-session, since the cached system prompt is not rebuilt for the toggle.
	 */
	guidance?: string;
	/** Approval tier or argument-dependent approval decision for host calls. */
	approval?: ToolApproval;
	/** Live availability predicate. Omission means enabled. */
	enabled?: () => boolean;
	/**
	 * Execute a host call outside the language VM. Omitted by preludes whose snippets
	 * only call session tools (`__omp_call_tool__`), which carry their own approval.
	 */
	invoke?(parameters: unknown, context: EvalPreludeContext): Promise<AgentToolResult<unknown>>;
	/**
	 * One-line description of a successful host call for the eval status tree
	 * (`main.goto("https://…")`). `undefined` records nothing; omit the hook
	 * when the call has nothing worth showing. Failures are recorded by the
	 * bridge regardless.
	 */
	status?(parameters: unknown, result: AgentToolResult<unknown>): string | undefined;
	/**
	 * Name and budget of one host call before it runs. `cellTimeoutMs` is the calling cell's
	 * ({@link EvalPreludeContext.cellTimeoutMs}). Omitted: calls are named after the prelude and never bounded by the bridge.
	 */
	describeCall?(parameters: unknown, cellTimeoutMs: number | undefined): EvalPreludeCallInfo;
}

/** A prelude whose snippets call back into its own host handler through `__omp_prelude__`. */
export interface HostEvalPreludeDefinition extends EvalPreludeDefinition {
	invoke(parameters: unknown, context: EvalPreludeContext): Promise<AgentToolResult<unknown>>;
}

/**
 * Resolve enabled candidates without consulting a session getter (and therefore
 * without recursion). Later definitions replace earlier definitions of the same
 * name, matching extension tool registration precedence.
 */
export function getEnabledEvalPreludes(definitions: readonly EvalPreludeDefinition[]): EvalPreludeDefinition[] {
	const enabledByName = new Map<string, EvalPreludeDefinition>();
	for (const definition of definitions) {
		if (definition.enabled?.() !== false) enabledByName.set(definition.name, definition);
	}
	return Array.from(enabledByName.values());
}

/**
 * The prelude's one-line listing summary: `summary` when set (possibly `""`), else the
 * first documentation line; undefined when undocumented.
 */
export function evalPreludeSummary(
	definition: Pick<EvalPreludeDefinition, "documentation" | "summary">,
): string | undefined {
	if (definition.summary !== undefined) return definition.summary;
	const doc = definition.documentation.trim();
	return doc ? doc.split("\n", 1)[0] : undefined;
}

/** Whether a first call should trigger a guide, without rendering an unconditionally present guide. */
export function hasEvalPreludeGuide(
	definition: Pick<EvalPreludeDefinition, "firstCallDocumentation" | "hasFirstCallGuide">,
): boolean {
	return definition.hasFirstCallGuide === true || Boolean(definition.firstCallDocumentation?.trim());
}

/** Resolve a prelude from the session's live enabled set. Captured stale VM functions therefore fail closed. */
export function findEnabledEvalPrelude(session: ToolSession, name: string): EvalPreludeDefinition | undefined {
	const definition = session.getEvalPreludes?.().find(candidate => candidate.name === name);
	return definition?.enabled?.() === false ? undefined : definition;
}

/** Strings and comments per cell language: `#` starts a comment only in Python, `//` only in JS. */
const STRINGS_AND_COMMENTS = {
	py: /("""|''')[\s\S]*?\1|(["'])(?:\\.|(?!\2)[^\\])*\2|#.*/g,
	js: /(["'`])(?:\\.|(?!\1)[^\\])*\1|\/\/.*|\/\*[\s\S]*?\*\//g,
} as const;

/**
 * Notes each guide-bearing prelude whose global a cell's code names outside strings, comments, other objects'
 * members and object keys. A first cell often only probes the global (`browser.list?.()`, `Object.keys(browser)`):
 * no host call, so no guide would follow.
 */
export function noteEvalPreludesNamed(code: string, language: "py" | "js", session: ToolSession): void {
	if (!session.noteEvalPreludeCall) return;
	const bare = code.replace(STRINGS_AND_COMMENTS[language], '""');
	for (const definition of getEnabledEvalPreludes(session.getEvalPreludes?.() ?? [])) {
		if (!hasEvalPreludeGuide(definition)) continue;
		const named =
			new RegExp(`(?<![\\w$./-])(?:globalThis\\s*\\.\\s*)?${definition.name}(?![\\w$/-]|\\s*:)`).test(bare) ||
			new RegExp(`\\{[^{}]*\\b${definition.name}\\s*[:,}=][^{}]*\\}\\s*=\\s*globalThis\\b`).test(bare);
		if (named) session.noteEvalPreludeCall(definition.name);
	}
}

async function approvePreludeInvocation(
	definition: EvalPreludeDefinition,
	parameters: unknown,
	context: EvalPreludeContext,
): Promise<void> {
	context.signal?.throwIfAborted();
	// Fourth execute-time site: same helper as wrapper/cursor/mcp so a missing
	// context cannot silently yolo. Empty `context.context` fail-closes;
	// omitting it inherits the live session settings (schema default yolo).
	const settings = context.context?.settings ?? context.session.settings;
	const { approvalMode: mode, userPolicies: policies } = resolveApprovalFromContext(
		context.context ?? (settings ? { settings } : undefined),
	);
	const subject: { name: string; approval?: ToolApproval } = { name: definition.name };
	if (definition.approval !== undefined) subject.approval = definition.approval;
	// A prelude names no path of its own, so a restricted folder matches it by the session's directory.
	const resolved = resolveApproval(
		subject,
		parameters,
		mode,
		policies,
		undefined,
		approvalRestrictions(settings, context.session.cwd),
	);
	if (resolved.policy === "deny") throw denyError(resolved, definition.name);
	if (resolved.policy !== "prompt") return;

	const ui = context.context?.hasUI === false ? undefined : context.context?.ui;
	// Through the session's broker the approval is reported like a tool's (events and journal) and an extension
	// may answer it; a context without one (no extension runner) shows the dialog alone.
	const broker = context.context?.approvalBroker;
	const { answer, by } = await untilAborted(context.signal, () =>
		requestApproval(ui, subject, parameters, {
			reason: resolved.reason,
			signal: context.signal,
			broker: broker
				? {
						broker,
						subject: {
							sessionId: context.session.getSessionId?.() ?? "",
							approvalId: crypto.randomUUID(),
							toolCallId: context.toolCallId,
							...(context.parentToolCallId !== undefined && { parentToolCallId: context.parentToolCallId }),
							toolName: definition.name,
							...(resolved.reason ? { reason: resolved.reason } : {}),
							approvalMode: mode,
							safetyChecks: false,
						},
						answerable: extensionAnswerable(resolved, { hasUI: ui !== undefined, safetyChecks: false }),
					}
				: null,
		}),
	);
	if (!ui) {
		throw new Error(
			`Eval prelude "${definition.name}" requires approval but no interactive UI is available.\n` +
				`Set tools.approval.${definition.name}: allow or use an interactive UI to approve the call.`,
		);
	}
	if (answer === "deny") {
		throw new Error(`Eval prelude call denied by ${by === "extension" ? "extension" : "user"}: ${definition.name}`);
	}
}

/**
 * Invoke a prelude through the live session registry. Authorization is resolved
 * before the handler runs and repeated when an awaited approval raced with a
 * replacement, so a disabled or replaced captured function cannot retain host
 * access under stale policy.
 */
export async function invokeEvalPrelude(
	name: string,
	parameters: unknown,
	context: EvalPreludeContext,
): Promise<AgentToolResult<unknown>> {
	context.signal?.throwIfAborted();
	let definition = findEnabledEvalPrelude(context.session, name);
	if (!definition) throw new Error(`Eval prelude "${name}" is not enabled in the current session.`);
	if (!definition.invoke) throw new Error(`Eval prelude "${name}" has no host calls.`);

	await approvePreludeInvocation(definition, parameters, context);
	context.signal?.throwIfAborted();
	const current = findEnabledEvalPrelude(context.session, name);
	if (!current) throw new Error(`Eval prelude "${name}" is not enabled in the current session.`);
	if (current !== definition) {
		definition = current;
		await approvePreludeInvocation(definition, parameters, context);
		context.signal?.throwIfAborted();
		if (findEnabledEvalPrelude(context.session, name) !== definition) {
			throw new Error(`Eval prelude "${name}" changed while authorizing the call.`);
		}
	}
	if (!definition.invoke) throw new Error(`Eval prelude "${name}" has no host calls.`);
	// Even a call that fails shows the model has reached for this prelude, so its guide is due.
	if (hasEvalPreludeGuide(definition)) context.session.noteEvalPreludeCall?.(definition.name);
	return definition.invoke(parameters, context);
}

const MCP_PRELUDE_DOC = [
	"Call MCP servers from code: their tools need not be in your tool list, and results stay in variables until you print them.",
	"",
	"- `await mcp.servers()` → `[{ name, status, exposed, transport, tools }]` for every enabled, allowed server. `status` is `connected`, `connecting` or `deferred` (not started yet); `exposed` says whether its tools are also in your direct tool list.",
	"- `await mcp.tools(server)` → `[{ name, description, inputSchema }]`. Starts a deferred server on demand; its tools still stay out of your direct tool list.",
	"- `await mcp.call(server, tool, args)` → `{ isError, text, content, structured }`; `structured` is the server's structured result when it sends one. Every call passes the same approval rules as a direct MCP tool call.",
	"- Python uses the same names: `await mcp.servers()`, `await mcp.tools(server)`, `await mcp.call(server, tool, {...})`.",
	"",
	"Filter and join large results in code and print only what the task needs. Once code works, save it with `manage_skill` `write_script` and reuse it through `skills.load`.",
].join("\n");

const MCP_PRELUDE_JAVASCRIPT = `{
	const call = async params => {
		const response = await globalThis.__omp_prelude__('mcp', params);
		return response && typeof response === 'object' ? response.details : undefined;
	};
	const named = (value, label) => {
		if (typeof value !== 'string' || value.length === 0) throw new TypeError('mcp.' + label + ' expects a non-empty string');
		return value;
	};
	globalThis.mcp = Object.freeze({
		servers: () => call({ action: 'servers' }),
		tools: server => call({ action: 'tools', server: named(server, 'tools(server)') }),
		call: (server, tool, args) =>
			call({ action: 'call', server: named(server, 'call(server)'), tool: named(tool, 'call(server, tool)'), args: args ?? {} }),
	});
}
`;

const MCP_PRELUDE_PYTHON = `def _make_mcp():
    async def _call(params):
        response = await _omp_prelude('mcp', params)
        if not isinstance(response, dict):
            raise RuntimeError('mcp returned an invalid response')
        return response.get('details')

    class _Mcp:
        __slots__ = ()

        def __repr__(self):
            return 'mcp'

        async def servers(self):
            return await _call({'action': 'servers'})

        async def tools(self, server):
            return await _call({'action': 'tools', 'server': server})

        async def call(self, server, tool, args=None):
            return await _call({'action': 'call', 'server': server, 'tool': tool, 'args': {} if args is None else args})

    return _Mcp()


mcp = _make_mcp()
del _make_mcp
`;

type McpPreludeParams =
	| { action: "servers" }
	| { action: "tools"; server: string }
	| { action: "call"; server: string; tool: string; args: Record<string, unknown> };

function parseMcpPreludeParams(parameters: unknown): McpPreludeParams {
	const p = (parameters && typeof parameters === "object" ? parameters : {}) as Record<string, unknown>;
	const text = (key: string): string => {
		const value = p[key];
		if (typeof value !== "string" || value.length === 0) throw new Error("mcp " + String(p.action) + " needs a non-empty " + key);
		return value;
	};
	if (p.action === "servers") return { action: "servers" };
	if (p.action === "tools") return { action: "tools", server: text("server") };
	if (p.action === "call") {
		const args = p.args ?? {};
		if (typeof args !== "object" || args === null || Array.isArray(args)) throw new Error("mcp.call args must be an object");
		return { action: "call", server: text("server"), tool: text("tool"), args: args as Record<string, unknown> };
	}
	throw new Error("mcp received an unknown action: " + String(p.action));
}

/**
 * Create the mcp prelude: list enabled, allowed MCP servers (deferred ones included), read tool
 * schemas, and call tools from eval code. Calls go through {@link ToolSession.wrapMCPToolForEval},
 * the same gates as a direct MCP call; a deferred server is connected without exposing its tools.
 * Disabled, not allowed, and trust-filtered servers never reach the manager, so they stay unknown here.
 */
export function createMcpEvalPrelude(session: ToolSession): EvalPreludeDefinition {
	const managerOf = () => {
		const manager = session.mcpManager;
		if (!manager) throw new Error("MCP is not available in this session.");
		return manager;
	};
	const serverTools = (server: string): CustomTool[] =>
		managerOf()
			.getTools()
			.filter(tool => tool.mcpServerName === server) as CustomTool[];
	const ensureConnected = async (server: string, signal?: AbortSignal): Promise<void> => {
		const manager = managerOf();
		const status = manager.getConnectionStatus(server);
		if (status === "connected") return;
		if (status === "connecting") {
			await manager.waitForConnection(server);
			return;
		}
		const deferred = await manager.getDeferredServers();
		if (!deferred.some(entry => entry.name === server)) {
			const known = [...new Set([...manager.getConnectedServers(), ...deferred.map(entry => entry.name)])];
			throw new Error(
				'MCP server "' + server + '" is not available here (disabled, not allowed, or unknown). Available: ' + (known.join(", ") || "none"),
			);
		}
		if (!session.connectMCPServerForEval) throw new Error('MCP server "' + server + '" is not connected in this session.');
		await session.connectMCPServerForEval(server, signal);
	};
	return {
		name: "mcp",
		documentation: MCP_PRELUDE_DOC,
		javascript: MCP_PRELUDE_JAVASCRIPT,
		python: MCP_PRELUDE_PYTHON,
		exports: ["mcp"],
		approval: "read",
		enabled: () => session.mcpManager !== undefined,
		invoke: async (parameters, context) => {
			const params = parseMcpPreludeParams(parameters);
			if (params.action === "servers") {
				const manager = managerOf();
				const enabled = new Set(session.getEvalBridgeToolNames?.() ?? []);
				const deferred = await manager.getDeferredServers();
				const live = new Set<string>(manager.getConnectedServers());
				for (const tool of manager.getTools()) if (tool.mcpServerName) live.add(tool.mcpServerName);
				const servers: Array<{ name: string; status: string; exposed: boolean; transport: string; tools: string[] }> = [];
				for (const name of live) {
					const tools = serverTools(name);
					servers.push({
						name,
						status: manager.getConnectionStatus(name),
						exposed: tools.some(tool => enabled.has(tool.name)),
						transport: manager.getServerConfig(name)?.type ?? "stdio",
						tools: tools.map(tool => tool.mcpToolName ?? tool.name),
					});
				}
				for (const entry of deferred) {
					if (live.has(entry.name)) continue;
					servers.push({
						name: entry.name,
						status: "deferred",
						exposed: false,
						transport: entry.transport,
						tools: entry.cachedTools.map(tool => tool.name),
					});
				}
				return { content: [{ type: "text", text: servers.length + " MCP servers" }], details: servers };
			}
			await ensureConnected(params.server, context.signal);
			const tools = serverTools(params.server);
			if (params.action === "tools") {
				const listed = tools.map(tool => ({
					name: tool.mcpToolName ?? tool.name,
					description: tool.description,
					inputSchema: tool.parameters,
				}));
				return { content: [{ type: "text", text: params.server + ": " + listed.length + " tools" }], details: listed };
			}
			const target = tools.find(tool => (tool.mcpToolName ?? tool.name) === params.tool) ?? tools.find(tool => tool.name === params.tool);
			if (!target) {
				throw new Error(
					'MCP server "' + params.server + '" has no tool "' + params.tool + '". Tools: ' + (tools.map(tool => tool.mcpToolName ?? tool.name).join(", ") || "none"),
				);
			}
			const wrapped = session.wrapMCPToolForEval?.(target);
			if (!wrapped) throw new Error("This session cannot run MCP tools from eval.");
			const result = await wrapped.execute(context.toolCallId, params.args, context.signal, undefined, context.context);
			// MCP tool details (MCPToolDetails); other shapes leave these fields undefined.
			const details: { isError?: boolean; rawContent?: unknown; structuredContent?: unknown } = result.details ?? {};
			const text = result.content
				.flatMap(block => (block.type === "text" ? [block.text] : []))
				.join("\n");
			const isError = toolResultDidNotSucceed(result) || details.isError === true;
			return {
				content: [{ type: "text", text: "mcp " + params.server + "/" + params.tool + (isError ? " failed" : " ok") }],
				details: { isError, text, content: details.rawContent ?? result.content, structured: details.structuredContent },
			};
		},
		status: parameters => {
			try {
				const params = parseMcpPreludeParams(parameters);
				if (params.action === "call") return "mcp.call(" + params.server + "/" + params.tool + ")";
				if (params.action === "tools") return "mcp.tools(" + params.server + ")";
				return "mcp.servers()";
			} catch {
				return undefined;
			}
		},
	};
}

const SKILL_SCRIPTS_PRELUDE_DOC = [
	"Load code saved in a skill's scripts/ folder (`manage_skill` `write_script`) instead of writing it again.",
	"",
	"- `await skills.path(\"skill://<name>/scripts/<file>\")` (or `skills.path(name, file)`) → absolute path of the saved file.",
	"- JavaScript: `const mod = await skills.load(\"skill://<name>/scripts/<file>.ts\")` imports a `.ts`, `.mjs` or `.js` script and returns its module.",
	"- Python: `mod = await skills.load(\"skill://<name>/scripts/<file>.py\")` imports a `.py` script and returns its module.",
	"",
	"Read the script (`read skill://<name>/scripts/<file>`) first when you do not know its exports.",
].join("\n");

const SKILL_SCRIPTS_PRELUDE_JAVASCRIPT = `{
	const resolve = async (ref, script) => {
		const response = await globalThis.__omp_prelude__('skills', script === undefined ? { ref } : { name: ref, script });
		const details = response && typeof response === 'object' ? response.details : undefined;
		if (!details || typeof details.path !== 'string') throw new Error('skills returned an invalid response');
		return details;
	};
	globalThis.skills = Object.freeze({
		path: async (ref, script) => (await resolve(ref, script)).path,
		load: async (ref, script) => {
			const target = await resolve(ref, script);
			if (target.path.endsWith('.py')) throw new TypeError('skills.load() in JavaScript imports .ts, .mjs or .js scripts; load .py scripts from Python');
			const load = typeof globalThis.__omp_import__ === 'function' ? globalThis.__omp_import__ : specifier => import(specifier);
			return await load(target.url);
		},
	});
}
`;

const SKILL_SCRIPTS_PRELUDE_PYTHON = `def _make_skills():
    async def _resolve(ref, script):
        params = {'ref': ref} if script is None else {'name': ref, 'script': script}
        response = await _omp_prelude('skills', params)
        details = response.get('details') if isinstance(response, dict) else None
        if not isinstance(details, dict) or not isinstance(details.get('path'), str):
            raise RuntimeError('skills returned an invalid response')
        return details

    class _Skills:
        __slots__ = ()

        def __repr__(self):
            return 'skills'

        async def path(self, ref, script=None):
            return (await _resolve(ref, script))['path']

        async def load(self, ref, script=None):
            import importlib.util
            import sys

            target = await _resolve(ref, script)
            if not target['path'].endswith('.py'):
                raise TypeError('skills.load() in Python imports .py scripts; load .ts, .mjs or .js scripts from JavaScript')
            spec = importlib.util.spec_from_file_location(target['module'], target['path'])
            module = importlib.util.module_from_spec(spec)
            # Registered like a normal import so code that looks itself up (dataclasses, pickle) works.
            sys.modules[target['module']] = module
            try:
                spec.loader.exec_module(module)
            except BaseException:
                sys.modules.pop(target['module'], None)
                raise
            return module

    return _Skills()


skills = _make_skills()
del _make_skills
`;

/** `{ ref: "skill://<name>/scripts/<file>" }` or `{ name, script }`; the file name is validated like a saved script. */
function parseSkillScriptRef(parameters: unknown): { name: string; script: string } {
	const p = (parameters && typeof parameters === "object" ? parameters : {}) as Record<string, unknown>;
	let name: unknown = p.name;
	let script: unknown = p.script;
	if (typeof p.ref === "string") {
		const prefix = "skill://";
		const rest = p.ref.startsWith(prefix) ? p.ref.slice(prefix.length) : "";
		const marker = rest.lastIndexOf("/scripts/");
		if (marker <= 0) {
			throw new Error('skills expects "skill://<name>/scripts/<file>" or (name, file); got ' + JSON.stringify(p.ref));
		}
		name = rest.slice(0, marker);
		script = rest.slice(marker + "/scripts/".length);
	}
	if (typeof name !== "string" || name.length === 0 || typeof script !== "string") {
		throw new Error('skills expects "skill://<name>/scripts/<file>" or (name, file)');
	}
	return { name, script: sanitizeSkillScriptName(script) };
}

/**
 * Create the skills prelude: resolve a script saved under a loaded skill's scripts/ folder through the
 * skill:// handler (traversal and symlink containment checked) and hand eval its path for import.
 */
export function createSkillScriptsEvalPrelude(session: ToolSession): EvalPreludeDefinition {
	return {
		name: "skills",
		documentation: SKILL_SCRIPTS_PRELUDE_DOC,
		javascript: SKILL_SCRIPTS_PRELUDE_JAVASCRIPT,
		python: SKILL_SCRIPTS_PRELUDE_PYTHON,
		exports: ["skills"],
		approval: "read",
		invoke: async (parameters, context) => {
			const { name, script } = parseSkillScriptRef(parameters);
			const url = "skill://" + name + "/scripts/" + script;
			const located = await InternalUrlRouter.instance().locate(
				url,
				sessionResolveContext(session, { signal: context.signal, containSkillPaths: true }),
				{ localOnly: true },
			);
			const stats = located ? await fs.stat(located) : undefined;
			if (!located || !stats?.isFile()) throw new Error("No saved script at " + url + ".");
			return {
				content: [{ type: "text", text: url }],
				details: {
					path: located,
					url: pathToFileURL(located).href + "?v=" + Math.trunc(stats.mtimeMs),
					module: ("skill_script_" + name + "_" + script).replace(/[^A-Za-z0-9_]/g, "_"),
				},
			};
		},
		status: parameters => {
			try {
				const { name, script } = parseSkillScriptRef(parameters);
				return "skills(" + name + "/scripts/" + script + ")";
			} catch {
				return undefined;
			}
		},
	};
}
