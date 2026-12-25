import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { errorMessage, prompt } from "@oh-my-pi/pi-utils";
import { sanitizeSkillName, writeManagedSkill } from "../autolearn/managed-skills";
import { cfgAutolearnEnabled } from "../autolearn/settings";
import { isNameClaimedByAuthoredSkill, type Skill } from "../extensibility/skills";
import { isGlobalMemoryScopeAvailable } from "../memory-backend/global-scope";
import { localBackend } from "../memory-backend/local-backend";
import { redactMemorySecrets } from "../memory-backend/redact";
import {
	type MnemopiBankTarget,
	type MnemopiScopedMemory,
	type MnemopiSessionState,
	type MnemopiTopicCitation,
	type MnemopiTopicEvidence,
	type MnemopiTopicUpsertResult,
	topicEvidenceMetadata,
} from "../mnemopi/state";
import { cfgMemoryBackend } from "../memory-backend/settings";
import learnDescription from "../prompts/tools/learn.md" with { type: "text" };
import type { ToolSession } from ".";
import * as fs from "node:fs";
import * as path from "node:path";
import { eligibleFile } from "./jfind/tree";
import { hasRecallBackend, rememberToolFact, requireHindsight, requireMnemopi } from "./memory-tool-support";

// HANSE: learn evidence citations
const LEARN_MAX_CITATIONS = 8;
const LEARN_MAX_ANCHOR_FILE_BYTES = 8 * 1024 * 1024;

const learnKindSchema = type("'evidence' | 'preference' | 'procedure' | 'hypothesis'").describe(
	"what the lesson is: evidence = project fact, design decision or failure cause (needs citations in project scope); preference = how the user wants work done; procedure = how to do a task; hypothesis = unverified guess",
);
const learnCitationsSchema = type({
	path: type("string").describe("file path relative to the project root"),
	"anchor?": type("string").describe("a '## ' heading text, a header field name such as RECORD or SCOPE, or a line range such as 120-140"),
})
	.array()
	.describe("project files that record this lesson; required for kind evidence in project scope; checked for existence only, not for whether the file supports the lesson");

function learnProjectRoot(cwd: string): string {
	let real = cwd;
	try {
		real = fs.realpathSync(cwd);
	} catch {
		// An unreadable cwd is reported by the citation path check below.
	}
	try {
		const out = Bun.spawnSync(["git", "-C", real, "rev-parse", "--show-toplevel"], { stdout: "pipe", stderr: "ignore" });
		// Strip only Git's line ending: a directory name may end in whitespace.
		const top = out.exitCode === 0 ? out.stdout.toString().replace(/\r?\n$/, "") : "";
		if (top) return fs.realpathSync(top);
	} catch {
		// No git: the session cwd is the project root.
	}
	return real;
}

function learnPathIgnored(root: string, rel: string, label: string): boolean {
	const checkError = () => new Error(label + ".path could not be checked against git ignore rules and cannot be cited.");
	let check: ReturnType<typeof Bun.spawnSync>;
	try {
		check = Bun.spawnSync(["git", "-C", root, "check-ignore", "-q", "--", rel], {
			env: { ...process.env, LC_ALL: "C" },
			stdout: "ignore",
			stderr: "pipe",
		});
	} catch {
		throw checkError();
	}
	if (check.exitCode === 0) return true;
	if (check.exitCode === 1) return false;
	// Only "no repository anywhere above" means no ignore rules apply. Git words it two ways: `(or any of the parent
	// directories)`, or `(or any parent up to mount point <dir>)` when discovery stops at a filesystem boundary (a
	// workspace on tmpfs, a separate /home or a mounted drive). A broken `.git` link reports
	// `fatal: not a git repository: <path>`; Git never read the ignore rules there, so it stays indeterminate.
	if (check.exitCode === 128 && /^fatal: not a git repository \(or any (?:of the parent directories|parent up to mount point )/.test(check.stderr.toString())) return false;
	throw checkError();
}

function learnHeadings(text: string): string[] {
	const headings: string[] = [];
	for (const line of text.split(/\r?\n/)) {
		const match = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
		if (match) headings.push(match[1]!.replace(/\s+/g, " "));
	}
	return headings;
}

function learnAnchorFound(text: string, anchor: string): boolean {
	const lines = text.split(/\r?\n/);
	const range = /^(\d+)(?:-(\d+))?$/.exec(anchor);
	if (range) {
		const start = Number(range[1]);
		const end = Number(range[2] ?? range[1]);
		return start >= 1 && end >= start && end <= lines.length;
	}
	if (/^(RECORD|DATE|SCOPE|PATHS|STATUS)$/.test(anchor)) {
		return lines.slice(0, 40).some(line => line.startsWith(anchor + ":") || line.startsWith("*" + anchor + ":"));
	}
	const want = anchor.replace(/^#{1,6}\s*/, "").replace(/\s+/g, " ").trim().toLowerCase();
	if (!want) return false;
	return learnHeadings(text).some(heading => {
		const have = heading.toLowerCase();
		return have === want || have.startsWith(want);
	});
}

function resolveLearnEvidence(session: ToolSession, params: LearnParams): MnemopiTopicEvidence {
	const given = params.citations ?? [];
	const projectScope = (params.scope ?? "project") === "project";
	const kind = params.kind ?? (given.length > 0 ? "evidence" : undefined);
	if (kind === undefined && projectScope) {
		throw new Error(
			"learn needs a kind. Use kind evidence for a project fact, design decision or failure cause, and add citations (a list of path plus optional anchor) naming the project file that records it. Use kind preference (how the user wants work done), procedure (how to do a task) or hypothesis (unverified) when no project file records it.",
		);
	}
	if (kind === "evidence" && projectScope && given.length === 0) {
		throw new Error(
			"kind evidence in project scope needs at least one citation: citations = [{ path: <file relative to the project root>, anchor: <optional: a '## ' heading text, a header field such as RECORD or SCOPE, or a line range like 120-140> }]. Cite the file that records it (a doc/history record, HANDOFF.md, source). If no file records it yet, write the record first, or use kind hypothesis.",
		);
	}
	if (given.length > LEARN_MAX_CITATIONS) {
		throw new Error("learn accepts at most " + LEARN_MAX_CITATIONS + " citations; cite the one or two files that matter most.");
	}
	if (given.length === 0) return { kind, citations: [] };
	const root = learnProjectRoot(session.cwd);
	const citations: MnemopiTopicCitation[] = [];
	const seen = new Set<string>();
	given.forEach((citation, index) => {
		const label = "citations[" + index + "]";
		const raw = citation.path.trim().replaceAll("\\", "/");
		if (!raw) throw new Error(label + ".path is empty.");
		// A credential-shaped path or anchor is rejected before any error below can echo it and before anything is stored; the value is never quoted.
		const rawAnchor = citation.anchor?.trim();
		if (redactMemorySecrets(raw) !== raw) throw new Error(label + ".path contains a credential and cannot be cited.");
		if (rawAnchor && redactMemorySecrets(rawAnchor) !== rawAnchor) throw new Error(label + ".anchor contains a credential and cannot be cited.");
		// Errors never echo the absolute project root: they say "the project root" and quote only a relative input.
		const shown = path.isAbsolute(raw) || /^[A-Za-z]:\//.test(raw) ? "(an absolute path)" : '"' + raw + '"';
		let real: string;
		try {
			real = fs.realpathSync(path.resolve(root, raw));
		} catch {
			throw new Error(label + ".path " + shown + " does not exist under the project root. Use a path relative to the project root.");
		}
		const rel = path.relative(root, real);
		if (rel === "" || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
			throw new Error(label + ".path " + shown + " is outside the project root.");
		}
		// The normalized path is checked before any filesystem call on it, so a native stat error cannot echo a credential-shaped real path.
		const relPosix = rel.split(path.sep).join("/");
		if (redactMemorySecrets(relPosix) !== relPosix) throw new Error(label + ".path contains a credential and cannot be cited.");
		// Native fs errors quote the absolute real path; report only the relative path and the error code.
		let stat: fs.Stats;
		try {
			stat = fs.statSync(real);
		} catch (error) {
			throw new Error(label + '.path "' + relPosix + '" could not be read (' + ((error as NodeJS.ErrnoException).code ?? "error") + ").");
		}
		if (!stat.isFile()) throw new Error(label + '.path "' + relPosix + '" is not a file; cite a file.');
		if (!eligibleFile(relPosix, stat.size, true) || learnPathIgnored(root, relPosix, label)) {
			throw new Error(label + '.path "' + relPosix + '" is a secret, binary, empty, excluded or git-ignored file and cannot be cited.');
		}
		const anchor = citation.anchor?.trim();
		if (anchor) {
			if (stat.size > LEARN_MAX_ANCHOR_FILE_BYTES) throw new Error(label + '.path "' + relPosix + '" is too large to check an anchor in; cite it without an anchor or use a line range of a smaller file.');
			let text: string;
			try {
				text = fs.readFileSync(real, "utf8");
			} catch (error) {
				throw new Error(label + '.path "' + relPosix + '" could not be read (' + ((error as NodeJS.ErrnoException).code ?? "error") + ").");
			}
			if (!learnAnchorFound(text, anchor)) {
				const headings = learnHeadings(text).slice(0, 8).map(heading => redactMemorySecrets(heading));
				throw new Error(
					label + '.anchor "' + anchor + '" was not found in ' + relPosix + ". Use the text of a '## ' heading, a header field name (RECORD, DATE, SCOPE, PATHS, STATUS) or a line range inside the file." +
						(headings.length > 0 ? " Headings in the file: " + headings.join(" | ") : ""),
				);
			}
		}
		// Store a heading without its "## " prefix so the recall line reads path#heading.
		const stored = anchor ? anchor.replace(/^#{1,6}\s*/, "") : undefined;
		if (stored && redactMemorySecrets(stored) !== stored) throw new Error(label + ".anchor contains a credential and cannot be cited.");
		const key = relPosix + "#" + (stored ?? "");
		if (seen.has(key)) return;
		seen.add(key);
		citations.push(stored ? { path: relPosix, anchor: stored } : { path: relPosix });
	});
	return { kind, citations };
}

const lessonFields = {
	memory: type("string").describe("the durable, self-contained lesson to remember (what, when, why)"),
	"context?": type("string").describe("optional source context for the lesson"),
	"topic?": type("string").describe("stable topic key; later lessons with this key replace the prior project lesson"),
};

const skillField = {
	"skill?": type({
		action: "'create' | 'update'",
		name: type("string").describe("kebab-case skill name"),
		description: type("string").describe("one-line description of when to use the skill"),
		body: type("string").describe("the SKILL.md body in markdown (no frontmatter)"),
	}).describe("also create or enhance a managed skill in the same call"),
};

// HANSE: learn lists similar existing memories
const LEARN_SIMILAR_MIN_DENSE = 0.9;
const LEARN_SIMILAR_MAX_LINES = 3;

function localScopedMemory(target: MnemopiBankTarget | MnemopiScopedMemory): MnemopiScopedMemory | undefined {
	return "memory" in target ? target : undefined;
}

async function learnSimilarHint(
	state: MnemopiSessionState,
	scope: "project" | "global",
	text: string,
	savedId: string,
): Promise<string> {
	try {
		const provider = state.config.providerOptions;
		if (!provider || provider.noEmbeddings || !/(^|[/_-])e5([-_]|$)/i.test(provider.embeddingModel ?? "")) return "";
		const floor = Math.max(LEARN_SIMILAR_MIN_DENSE, Number(state.config.recallDenseGate) || 0);
		const localRetain = localScopedMemory(state.getScopedRetainTarget());
		if (!localRetain) return "";
		const where =
			scope === "global" ? localScopedMemory(state.getGlobalRetainTarget()) : localRetain;
		if (!where) return "";
		const rows = await where.memory.recallEnhanced(text, 8, { channelId: where.bank, updateRecallCounts: false, useCache: false, useSynonyms: false, useIntent: false, useMmr: false, includeFacts: false } as never);
		const lines: string[] = [];
		for (const row of rows) {
			if (lines.length >= LEARN_SIMILAR_MAX_LINES) break;
			if (!row.id || row.id === savedId || (row as { source_memory_id?: unknown }).source_memory_id === savedId) continue;
			if (typeof row.dense_score !== "number" || row.dense_score < floor) continue;
			const oneLine = String(row.content ?? "").replace(/\s+/g, " ").trim();
			lines.push("비슷한 기존 기억: " + row.id + " — " + (oneLine.length > 80 ? oneLine.slice(0, 79) + "…" : oneLine));
		}
		if (lines.length === 0) return "";
		return "\n" + lines.join("\n") + "\nIf any of these is the same lesson, update that memory (reuse its topic key, or edit it with xd://memory_edit) instead of keeping near-duplicates";
	} catch {
		// A failed lookup never changes the result of a lesson that is already stored.
		return "";
	}
}

const learnSchemaBase = type({ ...lessonFields, ...skillField, "kind?": learnKindSchema, "citations?": learnCitationsSchema });

/** Offered only where every project recalls a global item; see {@link isGlobalMemoryScopeAvailable}. */
const learnSchemaWithScope = type({
	...lessonFields,
	"scope?": type("'project' | 'global'").describe(
		"storage scope; defaults to project, global is for durable cross-project knowledge",
	),
	...skillField,
	"kind?": learnKindSchema,
	"citations?": learnCitationsSchema,
});

type LearnSchema = typeof learnSchemaBase | typeof learnSchemaWithScope;

export type LearnParams = typeof learnSchemaWithScope.infer;

function textResult(text: string, details: Record<string, unknown>, isError?: true): AgentToolResult {
	return { content: [{ type: "text", text }], ...(isError && { isError }), details };
}

function isClaimedSkillName(name: string, skills: readonly Skill[] | undefined): boolean {
	let safeName: string;
	try {
		safeName = sanitizeSkillName(name);
	} catch {
		return false;
	}
	return isNameClaimedByAuthoredSkill(safeName, skills);
}

/**
 * The `skill` payload a call actually requests, or `undefined` for a lesson-only call.
 *
 * Strict tool schemas make `skill` required-nullable, and some models spell "absent" as an
 * object of blank strings rather than `null`; any non-blank field still goes to skill validation.
 */
function requestedSkill(skill: LearnParams["skill"]): LearnParams["skill"] {
	// `approval` sees unvalidated args, so only a string counts as blank.
	const blank = (value: unknown) => typeof value === "string" && value.trim() === "";
	return skill && !(blank(skill.name) && blank(skill.description) && blank(skill.body)) ? skill : undefined;
}

/**
 * Persists a lesson to long-term memory and, given a `skill` payload, mints/enhances a managed skill.
 * Gated behind `autolearn.enabled` plus a `hindsight`, `mnemopi`, or `local` memory backend.
 */
export class LearnTool implements AgentTool<LearnSchema> {
	readonly name = "learn";
	/** A global lesson reaches every project's recall, so it needs the same approval as a file write. */
	readonly approval = (args: unknown) => {
		const params = args as Partial<LearnParams>;
		return requestedSkill(params.skill) ||
			params.scope === "global" ||
			cfgMemoryBackend.get(this.session.settings) === "local"
			? "write"
			: "read";
	};
	readonly label = "Learn";
	get description(): string {
		return prompt.render(learnDescription, { globalScope: isGlobalMemoryScopeAvailable(this.session) });
	}
	get parameters(): LearnSchema {
		return isGlobalMemoryScopeAvailable(this.session) ? learnSchemaWithScope : learnSchemaBase;
	}
	readonly strict = true;
	readonly loadMode = "discoverable" as const;
	readonly summary = "Capture a reusable lesson to memory (and optionally a managed skill)";

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): LearnTool | null {
		if (!cfgAutolearnEnabled.get(session.settings)) return null;
		const stores = cfgMemoryBackend.get(session.settings) === "local" || hasRecallBackend(session);
		return stores ? new LearnTool(session) : null;
	}

	async execute(toolCallId: string, params: LearnParams): Promise<AgentToolResult> {
		const memoryMessage = await this.#storeLesson(toolCallId, params);
		const skill = requestedSkill(params.skill);
		if (!skill) return textResult(`${memoryMessage}.`, { skill: null });

		// A managed skill resolves below an authored one of the same name, so minting it would never surface.
		if (skill.action === "create" && isClaimedSkillName(skill.name, this.session.skills)) {
			return textResult(
				`${memoryMessage}. Did not create managed skill "${skill.name}": an authored skill of that name already exists, and managed skills cannot override authored ones. Choose a different name.`,
				{ skill: null, shadowed: true },
				true,
			);
		}
		try {
			await writeManagedSkill({
				...skill,
				origin: { generator: "learn", sessionId: this.session.getSessionId?.(), project: this.session.cwd },
			});
		} catch (err) {
			throw new Error(`${memoryMessage}, but the managed skill could not be written: ${errorMessage(err)}`);
		}
		const verb = skill.action === "create" ? "Created" : "Updated";
		try {
			await this.session.refreshSkills?.();
		} catch (err) {
			throw new Error(
				`${memoryMessage}. ${verb} managed skill "${skill.name}", but refreshing session skills failed: ${errorMessage(err)}`,
			);
		}
		return textResult(`${memoryMessage}. ${verb} managed skill "${skill.name}".`, {
			skill: skill.name,
			action: skill.action,
		});
	}

	/** Stores (or queues) the lesson and returns how; throws when nothing was stored, so no skill is written. */
	async #storeLesson(toolCallId: string, params: LearnParams): Promise<string> {
		const backend = cfgMemoryBackend.get(this.session.settings);
		// HANSE: learn evidence is validated before anything is written
		const evidence = backend === "mnemopi" || params.kind !== undefined || params.citations !== undefined
			? resolveLearnEvidence(this.session, params)
			: { citations: [] };
		if (params.scope === "global" && backend !== "mnemopi" && backend !== "hindsight") {
			throw new Error(`Global memory scope is not available with the ${backend} memory backend.`);
		}
		if (backend === "mnemopi") {
			const state = requireMnemopi(this.session);
			const scope = params.scope ?? "project";
			// Resolved before writing, so an unsupported scoping mode is not reported as a storage failure.
			if (scope === "global") state.assertGlobalScopeSupported();
			const target = scope === "global" && !params.topic ? state.getGlobalRetainTarget() : undefined;
			let memoryId: string | undefined;
			let topicResult: MnemopiTopicUpsertResult | undefined;
			try {
				topicResult = params.topic
					? await state.upsertTopic({
							topic: params.topic,
							memory: params.memory,
							context: params.context,
							sessionId: state.sessionId,
							cwd: state.session?.sessionManager?.getCwd?.() ?? this.session.cwd,
							scope,
							evidence,
						})
					: undefined;
				memoryId = topicResult?.id ?? (await rememberToolFact(state, params.memory, { tool: "learn", importance: 0.8, context: params.context }, target, topicEvidenceMetadata(evidence)));
			} catch (error) {
				throw new Error(`Mnemopi did not store the lesson: ${errorMessage(error)}`, { cause: error });
			}
			const memoryMessage = memoryId ? `Lesson stored (id: ${memoryId}${topicResult ? `, revision: ${topicResult.revision}` : ""})` : "Lesson stored";
			return memoryId ? memoryMessage + await learnSimilarHint(state, scope, params.memory, memoryId) : memoryMessage;
		}
		if (backend === "local") {
			const result = await localBackend.save?.(
				{ agentDir: this.session.settings.getAgentDir(), cwd: this.session.cwd },
				{ content: params.memory, context: params.context, source: "coding-agent-learn", importance: 0.8 },
			);
			if (!result || result.stored === 0) throw new Error("Lesson was empty after sanitization; nothing stored.");
			return "Lesson stored";
		}
		const state = requireHindsight(this.session);
		// Throws before queueing when global scope has no destination or the outbox cannot persist the lesson.
		await state.enqueueRetain(toolCallId, [{ content: params.memory, context: params.context, scope: params.scope }]);
		return "Lesson queued for retention";
	}
}
