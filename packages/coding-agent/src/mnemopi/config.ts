import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import type { MnemopiOptions } from "@oh-my-pi/pi-mnemopi";
import { $envExact, getMemoriesDir, logger, withLoopPhase } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { expandTilde } from "../tools/path-utils";

import {
	cfgMnemopiAutoRecall,
	cfgMnemopiAutoRetain,
	cfgMnemopiBank,
	cfgMnemopiDbPath,
	cfgMnemopiDebug,
	cfgMnemopiDenseMinCosine,
	cfgMnemopiEmbeddingApiKey,
	cfgMnemopiEmbeddingApiUrl,
	cfgMnemopiEmbeddingInputType,
	cfgMnemopiEmbeddingModel,
	cfgMnemopiEmbeddingQueryPrefix,
	cfgMnemopiEmbeddingVariant,
	cfgMnemopiEnhancedRecall,
	cfgMnemopiInjectionTokenLimit,
	cfgMnemopiLlmApiKey,
	cfgMnemopiLlmBaseUrl,
	cfgMnemopiLlmMode,
	cfgMnemopiLlmModel,
	cfgMnemopiNoEmbeddings,
	cfgMnemopiPolyphonicRecall,
	cfgMnemopiProactiveLinking,
	cfgMnemopiRecallContextTurns,
	cfgMnemopiRecallDenseGate,
	cfgMnemopiRecallLimit,
	cfgMnemopiRecallDenseBand,
	cfgMnemopiRecallMaxQueryChars,
	cfgMnemopiRetainEveryNTurns,
	cfgMnemopiScoping,
} from "./settings";

export type MnemopiLlmMode = "none" | "smol" | "remote";

export type MnemopiScoping = "global" | "per-project" | "per-project-tagged";

export type MnemopiProviderOptions = Pick<
	MnemopiOptions,
	"noEmbeddings" | "embeddings" | "embeddingModel" | "embeddingApiUrl" | "embeddingApiKey" | "llm" | "debug"
>;

export interface MnemopiBackendConfig {
	dbPath: string;
	baseBank?: string;
	bank: string;
	globalBank?: string;
	retainBank?: string;
	recallBanks?: readonly string[];
	scoping?: MnemopiScoping;
	autoRecall: boolean;
	autoRetain: boolean;
	polyphonicRecall: boolean;
	enhancedRecall: boolean;
	proactiveLinking: boolean;
	retainEveryNTurns: number;
	recallLimit: number;
	/** HANSE: per-result dense band; the automatic injection drops results whose raw dense cosine trails the best by more than this. 0 disables. */
	recallDenseBand: number;
	recallContextTurns: number;
	/** HANSE: turn-level dense gate; best raw dense cosine below this skips the automatic injection. 0 disables. */
	recallDenseGate: number;
	recallMaxQueryChars: number;
	injectionTokenLimit: number;
	debug: boolean;
	providerOptions: MnemopiProviderOptions;
	llmMode: MnemopiLlmMode;
	llmBaseUrl?: string;
	llmApiKey?: string;
	llmModel?: string;
}

export function loadMnemopiConfig(settings: Settings, agentDir: string): MnemopiBackendConfig {
	const configuredDbPath = cfgMnemopiDbPath.get(settings);
	// HANSE: a linked worktree resolves its memory banks from the main checkout
	const cwd = mainCheckoutPath(settings.getCwd());
	const scoping = cfgMnemopiScoping.get(settings);
	// Separators only: `path.normalize` would also collapse `..`, which names another directory after a symlink.
	const dbPath = configuredDbPath?.trim()
		? expandTilde(configuredDbPath.trim()).replaceAll("/", path.sep)
		: path.join(getMemoriesDir(agentDir), "mnemopi", "mnemopi.db");
	const scope = computeMnemopiBankScope(cfgMnemopiBank.get(settings), cwd, scoping);
	// HANSE: a repository subfolder also recalls the repository root's project bank
	const recallBanks =
		scoping === "global"
			? scope.recallBanks
			: extendRecallWithLegacyBanks(
					withRepoRootBank(scope.recallBanks, cfgMnemopiBank.get(settings), dbPath, cwd),
					dbPath,
					cwd,
				);
	const llmMode = cfgMnemopiLlmMode.get(settings);
	const embeddingOverride = cfgMnemopiEmbeddingModel.get(settings);
	const embeddingVariant = cfgMnemopiEmbeddingVariant.get(settings);
	// Map the variant explicitly rather than indexing an object with the raw config
	// value (which could resolve an inherited property like `__proto__`); any value
	// other than the multilingual variant falls back to the English default.
	const variantModel =
		embeddingVariant === "multilingual" ? "intfloat/multilingual-e5-large" : "BAAI/bge-base-en-v1.5";
	const embeddingModel = embeddingOverride?.trim() || variantModel;
	return {
		dbPath,
		baseBank: scope.baseBank,
		bank: scope.bank,
		globalBank: scope.globalBank,
		retainBank: scope.retainBank,
		recallBanks,
		scoping,
		autoRecall: cfgMnemopiAutoRecall.get(settings),
		autoRetain: cfgMnemopiAutoRetain.get(settings),
		polyphonicRecall: cfgMnemopiPolyphonicRecall.get(settings),
		enhancedRecall: cfgMnemopiEnhancedRecall.get(settings),
		proactiveLinking: cfgMnemopiProactiveLinking.get(settings),
		retainEveryNTurns: Math.max(1, Math.floor(cfgMnemopiRetainEveryNTurns.get(settings))),
		recallLimit: Math.max(1, Math.floor(cfgMnemopiRecallLimit.get(settings))),
		recallDenseBand: Math.min(1, Math.max(0, Number(cfgMnemopiRecallDenseBand.get(settings)) || 0)),
		recallContextTurns: Math.max(1, Math.floor(cfgMnemopiRecallContextTurns.get(settings))),
		recallDenseGate: Math.min(1, Math.max(0, Number(cfgMnemopiRecallDenseGate.get(settings)) || 0)),
		recallMaxQueryChars: Math.max(256, Math.floor(cfgMnemopiRecallMaxQueryChars.get(settings))),
		injectionTokenLimit: Math.max(256, Math.floor(cfgMnemopiInjectionTokenLimit.get(settings))),
		debug: cfgMnemopiDebug.get(settings),
		providerOptions: {
			noEmbeddings: cfgMnemopiNoEmbeddings.get(settings),
			debug: cfgMnemopiDebug.get(settings),
			embeddingModel,
			embeddingApiUrl: cfgMnemopiEmbeddingApiUrl.get(settings),
			embeddingApiKey: resolveKeyReference(cfgMnemopiEmbeddingApiKey.get(settings)),
			embeddings: {
				// A blank prefix is unset; a set one keeps its whitespace (`query: `).
				queryPrefix: cfgMnemopiEmbeddingQueryPrefix.get(settings) || undefined,
				inputType: cfgMnemopiEmbeddingInputType.get(settings),
				// Pass through as-is: mnemopi ignores a non-positive floor and falls back to the env or model default.
				denseMinCosine: cfgMnemopiDenseMinCosine.get(settings),
			},
			llm:
				llmMode === "remote"
					? {
							baseUrl: cfgMnemopiLlmBaseUrl.get(settings),
							apiKey: resolveKeyReference(cfgMnemopiLlmApiKey.get(settings)),
							model: cfgMnemopiLlmModel.get(settings),
						}
					: false,
		},
		llmMode,
		llmBaseUrl: cfgMnemopiLlmBaseUrl.get(settings),
		llmApiKey: resolveKeyReference(cfgMnemopiLlmApiKey.get(settings)),
		llmModel: cfgMnemopiLlmModel.get(settings),
	};
}

const DEFAULT_SHARED_BANK = "default";

// Cap legacy-bank scanning at session start so a pathological banks/
// directory cannot dominate startup latency.
const LEGACY_BANK_SCAN_LIMIT = 64;

export interface MnemopiBankScope {
	baseBank: string;
	bank: string;
	globalBank: string;
	retainBank: string;
	recallBanks: readonly string[];
}

/**
 * Resolve write/recall banks for a session.
 *
 * Mnemopi has no tag-filtered recall, so `per-project-tagged` maps to a
 * project-local write bank plus a shared recall-visible bank. The project
 * bank is derived purely from {@link cwd} — see {@link projectBank} for the
 * stability contract.
 */
export function computeMnemopiBankScope(
	configured: string | undefined,
	cwd: string,
	scoping: MnemopiScoping,
): MnemopiBankScope {
	const project = projectBank(configured, cwd);
	const globalBank = sharedBank(configured);
	switch (scoping) {
		case "global":
			return {
				baseBank: globalBank,
				bank: globalBank,
				globalBank,
				retainBank: globalBank,
				recallBanks: [globalBank],
			};
		case "per-project":
			return {
				baseBank: globalBank,
				bank: project,
				globalBank,
				retainBank: project,
				recallBanks: [project],
			};
		case "per-project-tagged":
			return {
				baseBank: globalBank,
				bank: project,
				globalBank,
				retainBank: project,
				recallBanks: project === globalBank ? [project] : [project, globalBank],
			};
	}
}

/**
 * HANSE: the main checkout path matching a cwd inside a linked git worktree, else cwd unchanged. A worktree's .git file
 * names its admin dir (<common>/worktrees/<name>), whose commondir file leads back to the common git dir; the main
 * checkout is that dir's parent when it is named .git and git does not call it bare (a bare repository has none, even one
 * stored as <dir>/.git). Asking git reads quoted values, comments and includes in its config the way git does, in about a
 * millisecond, and only for a cwd inside a linked worktree. A session in <repo>-worktrees/<branch> then uses the banks of
 * the same folder in the main checkout instead of a new bank per worktree. A pointer this platform cannot open (dangling,
 * or a Windows drive path read from WSL), a submodule's .git file (no commondir), a .git file whose admin dir does not
 * link back to it (a copy) and a failed git call keep cwd.
 */
function mainCheckoutPath(cwd: string): string {
	try {
		const start = path.resolve(cwd || ".");
		let dir = start;
		while (!fs.existsSync(path.join(dir, ".git"))) {
			const parent = path.dirname(dir);
			if (parent === dir) return cwd;
			dir = parent;
		}
		const dotGit = path.join(dir, ".git");
		if (!fs.statSync(dotGit).isFile()) return cwd;
		const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, "utf8"))?.[1];
		if (!gitdir) return cwd;
		const admin = path.resolve(dir, gitdir);
		// The admin dir must link back to this .git file; a copied .git file elsewhere names another checkout's worktree.
		const backlink = path.resolve(admin, fs.readFileSync(path.join(admin, "gitdir"), "utf8").trim());
		if (fs.realpathSync(backlink) !== fs.realpathSync(dotGit)) return cwd;
		const common = path.resolve(admin, fs.readFileSync(path.join(admin, "commondir"), "utf8").trim());
		if (path.basename(common) !== ".git" || path.dirname(admin) !== path.join(common, "worktrees")) return cwd;
		const bare = Bun.spawnSync(["git", "--git-dir", common, "rev-parse", "--is-bare-repository"], { stdout: "pipe", stderr: "ignore" });
		if (bare.exitCode !== 0 || bare.stdout.toString().trim() !== "false") return cwd;
		return path.join(path.dirname(common), path.relative(dir, start));
	} catch {
		return cwd;
	}
}

function sharedBank(configured: string | undefined): string {
	return sanitizeBankName(configured) ?? DEFAULT_SHARED_BANK;
}

/**
 * Derive the per-project bank id from `cwd` alone.
 *
 * Earlier versions resolved the enclosing git root before hashing, which
 * made the bank id unstable: removing or adding a `.git` anywhere above the
 * cwd repointed the same conversation directory to a different bank and
 * fragmented memories (#2412). The git lookup is gone here; the rescue path
 * for already-fragmented installs lives in {@link extendRecallWithLegacyBanks}.
 */
function projectBank(configured: string | undefined, cwd: string): string {
	const projectRoot = path.resolve(cwd || ".");
	const project = projectBankSegment(projectRoot);
	const base = sanitizeBankName(configured);
	return limitBankName(base ? `${base}-${project}` : project);
}

/**
 * Stable project-identity segment derived from an absolute project root:
 * `<sanitized-basename>-<Bun.hash(projectRoot).toString(36)>`, clamped to the
 * bank-name limit. Shared by mnemopi bank scoping and the sharpshooter
 * project store so both subsystems key the same directory identically.
 */
export function projectBankSegment(projectRoot: string): string {
	const project = sanitizeBankName(path.basename(projectRoot)) ?? "default";
	return limitBankName(`${project}-${Bun.hash(projectRoot).toString(36)}`);
}

/**
 * Discover sibling banks under `<dbDir>/banks/` whose `working_memory` rows
 * all carry the active `cwd` in `metadata_json.$.cwd`, and add those safe
 * single-cwd banks to the recall set. This rescues memories stranded by a
 * previous, less-stable bank derivation (#2412) without recalling mixed-cwd
 * legacy banks wholesale under per-project isolation.
 *
 * Robust by design: a missing banks directory, unreadable bank dir, or
 * corrupt SQLite file is silently skipped. Scanning is capped at
 * {@link LEGACY_BANK_SCAN_LIMIT} to bound startup cost.
 */
export function extendRecallWithLegacyBanks(
	resolved: readonly string[],
	dbPath: string,
	cwd: string,
): readonly string[] {
	return withLoopPhase("mnemopi.open", () => {
		const banksDir = path.join(path.dirname(dbPath), "banks");
		const cwdAbs = path.resolve(cwd || ".");
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(banksDir, { withFileTypes: true });
		} catch {
			return resolved;
		}
		const have = new Set(resolved);
		const extras: string[] = [];
		let scanned = 0;
		// HANSE: legacy scan counts only banks that hold working memory
		for (const entry of entries) {
			if (!entry.isDirectory() || have.has(entry.name)) continue;
			if (scanned >= LEGACY_BANK_SCAN_LIMIT) break;
			const candidate = path.join(banksDir, entry.name, "mnemopi.db");
			const signature = legacyBankSignature(candidate);
			if (signature === undefined || emptyLegacyBanks.get(candidate) === signature) continue;
			const probe = probeLegacyBank(candidate, cwdAbs);
			if (probe === "empty") {
				// Memoize only when nothing wrote to the bank while it was probed; a changed signature is probed again next scan.
				if (legacyBankSignature(candidate) === signature) emptyLegacyBanks.set(candidate, signature);
				continue;
			}
			// An unreadable bank (corrupt, locked, no working_memory table) holds no readable working memory either.
			if (probe === "unreadable") continue;
			scanned++;
			if (probe === "safe") extras.push(entry.name);
		}
		return extras.length === 0 ? resolved : [...resolved, ...extras];
	});
}

/**
 * HANSE: recall-only addition for a session opened below a repository root: the root's project bank (the bank a
 * session at the root writes to) joins the recall set when its database already exists. The nearest directory
 * holding `.git` (a directory, or a worktree's file) is the root. Writes stay on the cwd's own bank, and a root bank
 * that was never written is not opened, so no new bank database appears.
 */
function withRepoRootBank(
	resolved: readonly string[],
	configured: string | undefined,
	dbPath: string,
	cwd: string,
): readonly string[] {
	const start = path.resolve(cwd || ".");
	let dir = start;
	while (!fs.existsSync(path.join(dir, ".git"))) {
		const parent = path.dirname(dir);
		if (parent === dir) return resolved;
		dir = parent;
	}
	if (dir === start) return resolved;
	const rootBank = projectBank(configured, dir);
	if (resolved.includes(rootBank)) return resolved;
	if (!fs.existsSync(path.join(path.dirname(dbPath), "banks", rootBank, "mnemopi.db"))) return resolved;
	return [...resolved, rootBank];
}

/**
 * HANSE: banks found without working memory in this process, keyed by bank database path, valued by
 * {@link legacyBankSignature} at that time. An unchanged signature means no write reached the bank since, so the
 * session-start scan skips it with two `stat` calls instead of reopening it.
 */
const emptyLegacyBanks = new Map<string, string>();

/** Size and mtime of a bank database and its WAL (any write changes one of them); undefined when the database is missing. */
function legacyBankSignature(dbPath: string): string | undefined {
	let db: fs.Stats;
	try {
		db = fs.statSync(dbPath);
	} catch {
		return undefined;
	}
	let wal = "-";
	try {
		const stat = fs.statSync(`${dbPath}-wal`);
		wal = `${stat.size}:${stat.mtimeMs}`;
	} catch {
		// No WAL file: the database file alone carries the state.
	}
	return `${db.size}:${db.mtimeMs}:${wal}`;
}

/**
 * "empty" = no working_memory row; "unreadable" = row existence could not be read (not a database, locked, no
 * working_memory table). Neither can qualify, and neither counts toward the scan cap. Once rows are known to exist:
 * "safe" = every working_memory row carries `cwd` (and at least one does); "unsafe" = anything else, including a
 * qualification query that fails on malformed metadata.
 */
function probeLegacyBank(dbPath: string, cwd: string, readonly = true): "empty" | "safe" | "unsafe" | "unreadable" {
	let db: Database | undefined;
	try {
		try {
			db = new Database(dbPath, readonly ? { readonly: true } : { readwrite: true, create: false });
			using holding = db.prepare<{ holds: number }, []>("SELECT EXISTS(SELECT 1 FROM working_memory) AS holds");
			if (holding.get()?.holds !== 1) return "empty";
		} catch (error) {
			if (readonly && error instanceof Error && "code" in error && error.code === "SQLITE_CANTOPEN") {
				// Recreate missing WAL sidecars without ignoring concurrent WAL rows or
				// creating a database that has disappeared since directory enumeration.
				return probeLegacyBank(dbPath, cwd, false);
			}
			logger.debug("Mnemopi: legacy bank probe failed", { dbPath, error: String(error) });
			return "unreadable";
		}
		// "Safe" = no row with a different/missing cwd AND at least one matching row. Both probes stop at
		// the first hit, and CASE skips the matching probe once an unsafe row disqualifies the bank.
		using statement = db.prepare<{ safe: number }, [string]>(`
				SELECT CASE
					WHEN EXISTS(SELECT 1 FROM working_memory WHERE json_extract(metadata_json, '$.cwd') IS NOT ?1) THEN 0
					ELSE EXISTS(SELECT 1 FROM working_memory WHERE json_extract(metadata_json, '$.cwd') = ?1)
				END AS safe
		`);
		return statement.get(cwd)?.safe === 1 ? "safe" : "unsafe";
	} catch (error) {
		logger.debug("Mnemopi: legacy bank probe failed", { dbPath, error: String(error) });
		return "unsafe";
	} finally {
		try {
			db?.close();
		} catch {
			// nothing to do: the handle is already gone.
		}
	}
}

function sanitizeBankName(value: string | undefined): string | undefined {
	const raw = value?.trim();
	if (!raw) return undefined;
	const sanitized = raw.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
	return sanitized ? limitBankName(sanitized) : undefined;
}

function limitBankName(name: string): string {
	if (name.length <= 64) return name;
	const hash = Bun.hash(name).toString(36);
	const prefixLength = Math.max(1, 63 - hash.length);
	const prefix = name.slice(0, prefixLength).replace(/-+$/g, "") || "bank";
	return `${prefix}-${hash}`;
}

export function truncateApproxTokens(text: string, tokenLimit: number): string {
	const maxChars = Math.max(0, tokenLimit * 4);
	if (text.length <= maxChars) return text;
	return `${text.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

/** Resolve an API key setting that names an environment variable, like `models.yml` `apiKey`; literals pass through. */
function resolveKeyReference(value: string | undefined): string | undefined {
	if (!value) return value;
	return $envExact(value) || value;
}
