import { popLoopPhase, pushLoopPhase, withLoopPhase } from "@oh-my-pi/pi-utils";
import {
	importedWeight,
	inferredWeight,
	normalizedRecallWeights,
	polyphonicRecallEnabled,
	statedWeight,
	temporalHalflifeHours,
	tier1Weight,
	tier2Weight,
	tier3Weight,
	toolWeight,
	unknownWeight,
} from "../../config";
import { hasCjk, matchesWordForm } from "../../util/regex";
import { currentEmbeddingModel, effectiveDenseMinCosine, embedQuery, usesE5Prefix } from "../embeddings";
import { mmrRerank } from "../mmr";
import { type OrchestratedRecallResult, orchestrateRecall } from "../orchestrator";
import { POLYPHONIC_MAX_COMBINED_SCORE } from "../polyphonic-recall";
import { isQueryCacheEnabled, QueryCache } from "../query-cache";
import { adjustWeights, classifyIntent } from "../query-intent";
import { getSynonyms, STOP_WORDS as QUERY_STOP_WORDS } from "../synonyms";
import { type DateWindow, namedDateWindow } from "../temporal-parser";
import type { BeamMemoryState, RecallEnhancedOptions, RecallOptions, RecallResult, RecallTierLabel } from "./types";

type DbValue = string | number | null | Uint8Array;
type Row = Record<string, unknown>;
type TierLabel = "working" | "episodic";

type RecallOptionsInternal = RecallOptions & {
	source?: string | null;
	topic?: string | null;
	veracity?: string | null;
	memoryType?: string | null;
	temporalWeight?: number;
	temporalHalflife?: number;
	vecWeight?: number;
	ftsWeight?: number;
	importanceWeight?: number;
	queryEmbedding?: readonly number[] | null;
	useSynonyms?: boolean;
	useIntent?: boolean;
	useMmr?: boolean;
	mmrLambda?: number;
	ignoreSessionScope?: boolean;
	currentSensitive?: boolean;
	updateRecallCounts?: boolean;
	// HANSE: cross-script recall (recall() 이 정해 scoreCandidate 에 넘긴다)
	__queryHangulMajority?: boolean;
	/** Period the query names; memories stored in it are searched on their own too. */
	__dateWindow?: DateWindow | null;
};

type CandidateSignals = {
	fts: number;
	ftsMatched: boolean;
	dense: number;
	keyword: number;
	candidateSource: "fts" | "vec" | "fallback";
};

type MemoryCandidate = {
	row: Row;
	tierLabel: TierLabel;
	signals: CandidateSignals;
};

type FactRecallResult = RecallResult & {
	fact_id?: string;
	subject?: string;
	predicate?: string;
};

type RecallMmrItem = {
	readonly content?: string;
	readonly score?: number;
	readonly result: RecallResult;
	readonly [key: string]: unknown;
};

/**
 * Score multipliers for a candidate's stored `veracity` label and, for episodic
 * rows, its degradation tier. Resolved once per {@link recall} from the
 * `MNEMOPI_<LABEL>_WEIGHT` and `MNEMOPI_TIER<N>_WEIGHT` readers in `config.ts`,
 * clamped at 0 like the hybrid weights so a negative value cannot rank a row
 * below one labelled `false`; `true`, `likely_true` and `false` have no override.
 */
interface TrustWeights {
	readonly veracity: Readonly<Record<string, number>> & { readonly unknown: number };
	readonly tiers: readonly [tier1: number, tier2: number, tier3: number];
}

function resolveTrustWeights(): TrustWeights {
	return {
		veracity: {
			stated: Math.max(0, statedWeight()),
			true: 1.0,
			likely_true: 1.0,
			unknown: Math.max(0, unknownWeight()),
			inferred: Math.max(0, inferredWeight()),
			imported: Math.max(0, importedWeight()),
			// HANSE: deliberate learn/retain weight (default 1.0; MNEMOPI_TOOL_WEIGHT still overrides)
			tool: Math.max(0, toolWeight({ MNEMOPI_TOOL_WEIGHT: "1.0", ...process.env })),
			false: 0,
		},
		tiers: [Math.max(0, tier1Weight()), Math.max(0, tier2Weight()), Math.max(0, tier3Weight())],
	};
}

/**
 * Default per-result content preview cap enforced by {@link recall}. Content
 * longer than this is clipped (see {@link clipRecallContent}) and each cut end
 * marked with `…` so callers see the truncation; the full row remains reachable via
 * `Mnemopi.get()` (and, in the coding-agent, `memory://<id>`). Overridable per
 * call via {@link RecallOptions.contentPreviewChars}.
 */
export const RECALL_CONTENT_PREVIEW_CHARS = 500;

/**
 * Clip `content` to at most `limit` characters, marking each cut end with `…` so
 * agents can distinguish a preview from a full row. Returns the original string
 * (and `truncated: false`) when the limit is 0/negative or the content already
 * fits. Each `…` occupies one character of the cap, so a 500-char cap yields at
 * most 499 real characters plus the marker.
 *
 * The preview is the head of the row unless `query` is given and another
 * stretch of the row matches more of its words: then it is the window around
 * that stretch, so a row recalled for a passage past its head shows the passage.
 */
export function clipRecallContent(
	content: string,
	limit: number = RECALL_CONTENT_PREVIEW_CHARS,
	query?: string,
): { content: string; truncated: boolean; fullLength: number } {
	return clipToQueryGroups(content, limit, query ? expandedTokenGroups(query) : []);
}

function clipToQueryGroups(
	content: string,
	limit: number,
	queryGroups: readonly (readonly string[])[],
): { content: string; truncated: boolean; fullLength: number } {
	const fullLength = content.length;
	if (limit <= 0 || fullLength <= limit) {
		return { content, truncated: false, fullLength };
	}
	const start = queryWindowStart(content, limit - 2, queryGroups);
	if (start === 0) {
		return { content: `${content.slice(0, Math.max(0, limit - 1))}…`, truncated: true, fullLength };
	}
	if (start + limit - 2 >= fullLength) {
		const tail = codePointStart(content, fullLength - (limit - 1));
		return { content: `…${content.slice(tail)}`, truncated: true, fullLength };
	}
	const from = codePointStart(content, start);
	let to = start + limit - 2;
	if ((content.charCodeAt(to - 1) & 0xfc00) === 0xd800) to -= 1;
	return { content: `…${content.slice(from, to)}…`, truncated: true, fullLength };
}

/** `at`, moved past the low half of a surrogate pair so a cut never starts on half a character. */
function codePointStart(content: string, at: number): number {
	return (content.charCodeAt(at) & 0xfc00) === 0xdc00 ? at + 1 : at;
}

/** Where a query word starts and ends in a row, and the index of the query group it matches. */
interface QueryWordHit {
	start: number;
	end: number;
	group: number;
}

/**
 * Start of the `width`-character window centered on the tightest stretch that covers the most
 * query groups; 0 when no stretch covers more groups than the head of the row.
 */
function queryWindowStart(content: string, width: number, queryGroups: readonly (readonly string[])[]): number {
	if (width <= 0 || queryGroups.length === 0) return 0;
	const hits = queryWordHits(content, queryGroups);
	const headGroups = new Set<number>();
	for (const hit of hits) {
		if (hit.start > width) break;
		if (hit.end <= width + 1) headGroups.add(hit.group);
	}
	let best = { groups: headGroups.size, span: 0, from: -1, to: -1 };
	const inWindow = new Map<number, number>();
	let lo = 0;
	for (let hi = 0; hi < hits.length; hi++) {
		inWindow.set(hits[hi].group, (inWindow.get(hits[hi].group) ?? 0) + 1);
		// Drop hits that leave the window, and leading repeats of a group the window still covers.
		while (lo <= hi && (hits[hi].end - hits[lo].start > width || (inWindow.get(hits[lo].group) ?? 0) > 1)) {
			const left = hits[lo].group;
			const count = (inWindow.get(left) ?? 1) - 1;
			if (count === 0) inWindow.delete(left);
			else inWindow.set(left, count);
			lo += 1;
		}
		if (lo > hi) continue;
		const span = hits[hi].end - hits[lo].start;
		if (inWindow.size > best.groups || (inWindow.size === best.groups && best.from >= 0 && span < best.span)) {
			best = { groups: inWindow.size, span, from: lo, to: hi };
		}
	}
	if (best.from < 0) return 0;
	const from = hits[best.from].start;
	let to = 0;
	// CJK hits can nest, so the stretch ends at its furthest hit end.
	for (let index = best.from; index <= best.to; index++) to = Math.max(to, hits[index].end);
	const centered = from - Math.floor((width - (to - from)) / 2);
	return Math.max(1, Math.min(centered, content.length - width));
}

/** Words of `content` that match a query group, as {@link lexicalGroupRelevance} matches them, in order. */
function queryWordHits(content: string, queryGroups: readonly (readonly string[])[]): QueryWordHit[] {
	const groupOf = new Map<string, number>();
	const matchGroup = (word: string): number => {
		let group = groupOf.get(word);
		if (group === undefined) {
			const forms = word.includes("_") ? [word, ...word.split("_")] : [word];
			group = queryGroups.findIndex(tokens =>
				tokens.some(token => !hasCjk(token) && forms.some(form => form === token || matchesWordForm(token, form))),
			);
			groupOf.set(word, group);
		}
		return group;
	};
	const hits: QueryWordHit[] = [];
	for (const match of content.matchAll(CONTENT_WORD_RE)) {
		const group = matchGroup(match[0].toLowerCase());
		if (group >= 0) hits.push({ start: match.index, end: match.index + match[0].length, group });
	}
	// CJK text need not separate words with spaces.
	queryGroups.forEach((tokens, group) => {
		for (const token of tokens) {
			if (!hasCjk(token)) continue;
			for (let at = content.indexOf(token); at >= 0; at = content.indexOf(token, at + token.length)) {
				hits.push({ start: at, end: at + token.length, group });
			}
		}
	});
	return hits.sort((left, right) => left.start - right.start);
}

const DEFAULT_LIMIT = 500;
const STOP_WORDS = new Set([
	"a",
	"an",
	"and",
	"are",
	"as",
	"at",
	"be",
	"by",
	"for",
	"from",
	"how",
	"i",
	"in",
	"is",
	"it",
	"of",
	"on",
	"or",
	"that",
	"the",
	"this",
	"to",
	"was",
	"what",
	"when",
	"where",
	"who",
	"with",
]);

const FACT_QUERY_FILLER_WORDS = new Set([
	...QUERY_STOP_WORDS,
	"active",
	"current",
	"currently",
	"d",
	"know",
	"latest",
	"ll",
	"m",
	"please",
	"present",
	"re",
	"recent",
	"remind",
	"remember",
	"s",
	"t",
	"tell",
	"today",
	"ve",
]);

const FACT_CLITIC_FRAGMENTS = new Set(["d", "ll", "m", "re", "s", "t", "ve"]);
const FLAT_FACT_SEARCH_NOISE: Record<string, true> = { entity: true, fact: true };

// HANSE: korean particle stem
const HANGUL_WORD = /^[\uac00-\ud7af]+$/;
/** 긴 것부터 맞춘다. 떼고 남는 어간이 두 음절보다 짧으면 떼지 않는다. */
const KOREAN_SUFFIXES = [
	"에서는", "에서도", "으로는", "으로도", "에게서", "이라는", "이라고", "했는데", "됐는데", "하나요", "되나요", "인가요", "하려면", "입니다", "합니다",
	"에서", "으로", "에게", "한테", "까지", "부터", "처럼", "보다", "마다", "라는", "라고", "에는", "로는", "이나", "이며", "이고", "하고", "해줘",
	"해야", "하는", "했다", "하면", "해서", "하게", "하지", "되는", "된다", "인데", "이다", "인지",
	"와", "과", "을", "를", "이", "가", "은", "는", "에", "의", "도", "만", "로", "나", "랑", "한", "할", "해", "된",
];
function koreanStem(token: string): string {
	if (!HANGUL_WORD.test(token)) return token;
	for (const suffix of KOREAN_SUFFIXES) {
		if (token.endsWith(suffix) && token.length - suffix.length >= 2) return token.slice(0, -suffix.length);
	}
	return token;
}

function nowIso(): string {
	return new Date().toISOString();
}

function asNumber(value: unknown, fallback = 0): number {
	const n = typeof value === "number" ? value : Number(value);
	return Number.isFinite(n) ? n : fallback;
}

function asString(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function asNullableString(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

function round4(value: number): number {
	return Math.round(value * 10000) / 10000;
}

function clamp01(value: number): number {
	if (value <= 0) return 0;
	if (value >= 1) return 1;
	return value;
}

/** The words recall scores ({@link tokenize}) and centers previews on ({@link queryWordHits}). */
const CONTENT_WORD_RE = /[\p{L}\p{N}_]+/gu;

function tokenize(text: string): string[] {
	const lowered = text.toLowerCase();
	const matches = lowered.match(CONTENT_WORD_RE) ?? [];
	const tokens: string[] = [];
	for (const token of matches) {
		if (token.length === 0 || STOP_WORDS.has(token)) continue;
		tokens.push(token);
	}
	return tokens;
}

function recallSynonyms(token: string, useSynonyms: boolean): string[] {
	if (!useSynonyms) return [token];
	const variants = getSynonyms(token);
	switch (token) {
		case "branding":
			return [...variants, "positioning", "wording", "headline"];
		case "preference":
		case "prefer":
		case "preferred":
			return [...variants, "wants", "want", "prefers"];
		default:
			return variants;
	}
}

function expandedTokens(query: string, useSynonyms = true): string[] {
	const seen = new Set<string>();
	for (const token of tokenize(query)) {
		for (const variant of recallSynonyms(token, useSynonyms)) {
			for (const part of tokenize(variant)) seen.add(part);
		}
	}
	return [...seen];
}

function expandedTokenGroups(query: string, useSynonyms = true): string[][] {
	const groups: string[][] = [];
	for (const token of tokenize(query)) {
		const seen = new Set<string>();
		for (const variant of recallSynonyms(token, useSynonyms)) {
			for (const part of tokenize(variant)) seen.add(part);
		}
		const stem = koreanStem(token);
		if (stem !== token) seen.add(stem);
		if (seen.size > 0) groups.push([...seen]);
	}
	return groups;
}

function factExpandedTokenGroups(query: string, content: string): string[][] {
	const contentLower = content.toLowerCase();
	const contentTokens = new Set(tokenize(contentLower));
	const groups: string[][] = [];
	for (const token of tokenize(query)) {
		if (FACT_QUERY_FILLER_WORDS.has(token) && (FACT_CLITIC_FRAGMENTS.has(token) || !contentTokens.has(token))) {
			continue;
		}
		const seen = new Set<string>();
		for (const variant of recallSynonyms(token, true)) {
			for (const part of tokenize(variant)) {
				if (!FACT_QUERY_FILLER_WORDS.has(part) || (!FACT_CLITIC_FRAGMENTS.has(part) && contentTokens.has(part))) {
					seen.add(part);
				}
			}
		}
		if (seen.size > 0) groups.push([...seen]);
	}
	return groups;
}

// Match whole tokens or another form of the same word; CJK text need not separate words with spaces.
function lexicalGroupRelevance(queryGroups: readonly (readonly string[])[], content: string): number {
	if (queryGroups.length === 0) return 0;
	const tokens = tokenize(content);
	const contentTokens = new Set(tokens);
	// Split document identifiers only; a query synonym such as data_store must stay atomic.
	for (const token of tokens) {
		if (!token.includes("_")) continue;
		for (const part of token.split("_")) {
			if (part.length > 0) contentTokens.add(part);
		}
	}
	const cjkContent = queryGroups.some(group => group.some(hasCjk)) ? content.toLowerCase() : null;
	let matched = 0;
	let partial = 0;
	for (const group of queryGroups) {
		if (group.some(token => contentTokens.has(token) || (hasCjk(token) && cjkContent?.includes(token)))) {
			matched += 1;
		} else if (
			group.some(token => {
				for (const contentToken of contentTokens) {
					if (matchesWordForm(token, contentToken)) return true;
				}
				return false;
			})
		) {
			partial += 1;
		}
	}
	if (queryGroups.length !== 1) return (matched + partial * 0.5) / queryGroups.length;
	if (matched === 0) return partial > 0 ? 0.35 : 0;
	const token = queryGroups[0]?.[0];
	let count = 0;
	if (token && hasCjk(token) && cjkContent !== null) {
		for (
			let offset = cjkContent.indexOf(token);
			offset >= 0;
			offset = cjkContent.indexOf(token, offset + token.length)
		) {
			count += 1;
		}
	} else {
		for (const contentToken of tokens) {
			if (contentToken === token) count += 1;
		}
	}
	return clamp01(0.7 + Math.min(Math.max(count - 1, 0), 3) * 0.1);
}

/** Longest query read for "current"/"latest" wording; in a pasted brief those words describe something else. */
const CURRENT_QUERY_CHARS = 120;

function queryAsksCurrent(query: string): boolean {
	return (
		query.length <= CURRENT_QUERY_CHARS &&
		/\b(?:current|currently|latest|recent|active|present)\b/i.test(query)
	);
}

function currentContentAdjustment(content: string, currentSensitive: boolean): number {
	if (!currentSensitive) return 1;
	const lowered = content.toLowerCase();
	let factor = 1;
	if (/\b(?:current|currently|latest|now|active|present)\b/.test(lowered)) factor *= 1.35;
	if (/\b(?:was|previous|previously|legacy|old|stale|former|deprecated)\b/.test(lowered)) factor *= 0.72;
	return factor;
}

function minimumRelevance(tokens: readonly string[]): number {
	if (tokens.length <= 1) return 0.08;
	if (tokens.length === 2) return 0.18;
	if (tokens.length === 3) return 0.34;
	return 0.22;
}

function recencyDecay(timestamp: unknown, halfLifeHours = 72): number {
	const raw = asString(timestamp);
	if (raw.length === 0) return 0;
	const parsed = Date.parse(raw);
	if (!Number.isFinite(parsed)) return 0;
	const ageHours = Math.max(0, (Date.now() - parsed) / 3_600_000);
	return Math.exp(-ageHours / Math.max(halfLifeHours, 0.001));
}

export function parseQueryTime(value: RecallOptionsInternal["queryTime"]): Date {
	if (value == null) return new Date();
	if (value instanceof Date) {
		if (!Number.isFinite(value.getTime())) throw new RangeError("Invalid query time");
		return value;
	}
	if (typeof value === "string") {
		const normalized = /^\d{4}-\d{2}-\d{2}$/.test(value)
			? `${value}T00:00:00.000Z`
			: /(?:Z|[+-]\d{2}:?\d{2})$/.test(value)
				? value
				: `${value}Z`;
		const parsed = new Date(normalized);
		if (Number.isFinite(parsed.getTime())) return parsed;
	}
	throw new TypeError("queryTime must be null, an ISO date string, or a valid Date");
}

export function temporalBoost(timestamp: unknown, queryTime: Date, halfLifeHours: number): number {
	const raw = asString(timestamp);
	if (raw.length === 0) return 0;
	const parsed = Date.parse(raw);
	if (!Number.isFinite(parsed)) return 0;
	const distanceHours = Math.max(0, queryTime.getTime() - parsed) / 3_600_000;
	return Math.exp(-distanceHours / Math.max(halfLifeHours, 0.001));
}

function ftsPhrase(token: string): string {
	return `"${token.replaceAll('"', '""')}"`;
}

function ftsQuery(query: string, useSynonyms = true): string {
	const tokens = expandedTokens(query, useSynonyms).slice(0, 12);
	if (tokens.length === 0) return ftsPhrase(query.trim());
	return tokens.map(token => (koreanStem(token) === token ? ftsPhrase(token) : `${ftsPhrase(koreanStem(token))}*`)).join(" OR ");
}

function placeholders(count: number): string {
	// oxlint-disable-next-line unicorn/no-new-array -- length preallocation
	return new Array<string>(count).fill("?").join(",");
}

function queryAll(beam: BeamMemoryState, sql: string, params: readonly DbValue[] = []): Row[] {
	return beam.db.query(sql).all(...params) as Row[];
}

function queryGet(beam: BeamMemoryState, sql: string, params: readonly DbValue[] = []): Row | null {
	return (beam.db.query(sql).get(...params) as Row | null) ?? null;
}

function tableExists(beam: BeamMemoryState, table: string): boolean {
	return (
		queryGet(beam, "SELECT 1 FROM sqlite_master WHERE type IN ('table', 'virtual table') AND name = ?", [table]) !==
		null
	);
}

function factsHaveScopeColumn(beam: BeamMemoryState): boolean {
	const rows = queryAll(beam, "PRAGMA table_info(facts)");
	return rows.some(row => asString(row.name) === "scope");
}

function factVisibilityWhere(beam: BeamMemoryState, tableAlias: string): { where: string; params: DbValue[] } {
	const prefix = tableAlias.length === 0 ? "" : `${tableAlias}.`;
	const scope = factsHaveScopeColumn(beam)
		? `(${prefix}session_id = ? OR ${prefix}scope = 'global')`
		: `${prefix}session_id = ?`;
	// A fact is a derivative of the working_memory row it was extracted from: once that row is
	// explicitly superseded (`memory_edit invalidate`) or has expired, the fact must stop
	// surfacing — otherwise an explicit invalidation is silently defeated at the fact layer.
	// Correlated EXISTS probes the source's primary key (same shape as the fts_working /
	// fts_episodes visibility predicates). Facts whose source row no longer exists stay
	// visible: nothing contradicts them.
	const sourceSuperseded = `NOT EXISTS (SELECT 1 FROM working_memory w WHERE w.id = ${prefix}source_msg_id AND (w.superseded_by IS NOT NULL OR (w.valid_until IS NOT NULL AND w.valid_until <= ?)))`;
	return { where: `${scope} AND ${sourceSuperseded}`, params: [beam.sessionId, nowIso()] };
}

function buildWhere(
	beam: BeamMemoryState,
	tableAlias: string,
	options: RecallOptionsInternal,
): { where: string; params: DbValue[] } {
	const prefix = tableAlias.length === 0 ? "" : `${tableAlias}.`;
	const clauses = [`(${prefix}valid_until IS NULL OR ${prefix}valid_until > ?)`, `${prefix}superseded_by IS NULL`];
	const params: DbValue[] = [nowIso()];
	const channelId = options.channelId ?? null;
	const authorId = options.authorId ?? null;
	const authorType = options.authorType ?? null;
	if (options.ignoreSessionScope === true) {
		clauses.push("1=1");
	} else if (channelId !== null && channelId !== "") {
		clauses.push(`(${prefix}session_id = ? OR ${prefix}scope = 'global' OR ${prefix}channel_id = ?)`);
		params.push(beam.sessionId, channelId);
	} else if (authorId !== null || authorType !== null) {
		clauses.push("1=1");
	} else {
		clauses.push(`(${prefix}session_id = ? OR ${prefix}scope = 'global')`);
		params.push(beam.sessionId);
	}
	if (options.fromDate !== undefined && options.fromDate !== null) {
		clauses.push(`${prefix}timestamp >= ?`);
		params.push(`${options.fromDate}T00:00:00`);
	}
	if (options.toDate !== undefined && options.toDate !== null) {
		clauses.push(`${prefix}timestamp <= ?`);
		params.push(`${options.toDate}T23:59:59`);
	}
	if (options.source) {
		clauses.push(`${prefix}source = ?`);
		params.push(options.source);
	}
	if (options.topic) {
		clauses.push(`${prefix}source = ?`);
		params.push(options.topic);
	}
	if (options.veracity) {
		clauses.push(`${prefix}veracity = ?`);
		params.push(options.veracity);
	}
	if (options.memoryType) {
		clauses.push(`${prefix}memory_type = ?`);
		params.push(options.memoryType);
	}
	if (authorId !== null) {
		clauses.push(`${prefix}author_id = ?`);
		params.push(authorId);
	}
	if (authorType !== null) {
		clauses.push(`${prefix}author_type = ?`);
		params.push(authorType);
	}
	return { where: clauses.join(" AND "), params };
}

const MEMORY_COLUMNS =
	"id, content, source, timestamp, session_id, importance, metadata_json, veracity, memory_type, recall_count, last_recalled, valid_until, superseded_by, scope, author_id, author_type, channel_id, event_date, event_date_precision, temporal_tags";
const WORKING_MEMORY_COLUMNS =
	"id, content, embed_text, source, timestamp, session_id, importance, metadata_json, veracity, memory_type, recall_count, last_recalled, valid_until, superseded_by, scope, author_id, author_type, channel_id, event_date, event_date_precision, temporal_tags";
const EPISODIC_COLUMNS = `${MEMORY_COLUMNS}, rowid, summary_of, tier`;

function ftsRows(
	beam: BeamMemoryState,
	table: "fts_working" | "fts_episodes",
	query: string,
	limit: number,
	useSynonyms = true,
): Row[] {
	if (!tableExists(beam, table)) return [];
	try {
		// Superseded rows stay in the FTS mirrors (their content never changed) but must not
		// occupy LIMIT slots — visibility filtering would drop them AFTER they displaced live rows.
		if (table === "fts_working") {
			return queryAll(
				beam,
				// Correlated EXISTS, never `id IN (SELECT ...)`: the IN form makes SQLite build a
				// LIST SUBQUERY over the whole live table on every lexical recall, before the small
				// LIMIT applies. Measured on a 40k-row bank with a selective query: 9.19ms vs
				// 0.042ms. EXISTS probes the primary key only for rows MATCH actually produced.
				`SELECT f.id, f.rank FROM fts_working f
				 WHERE f.fts_working MATCH ?
				   AND EXISTS (SELECT 1 FROM working_memory w WHERE w.id = f.id AND w.superseded_by IS NULL
				       AND (w.valid_until IS NULL OR w.valid_until > ?))
				 ORDER BY f.rank, f.id LIMIT ?`,
				[ftsQuery(query, useSynonyms), nowIso(), limit],
			);
		}
		return queryAll(
			beam,
			`SELECT f.rowid, f.rank FROM fts_episodes f
			 WHERE f.fts_episodes MATCH ?
			   AND EXISTS (SELECT 1 FROM episodic_memory e WHERE e.rowid = f.rowid AND e.superseded_by IS NULL
			       AND (e.valid_until IS NULL OR e.valid_until > ?))
			 ORDER BY f.rank, f.rowid LIMIT ?`,
			[ftsQuery(query, useSynonyms), nowIso(), limit],
		);
	} catch {
		return [];
	}
}

function normalizeRanks(rows: readonly Row[], key: string): Map<string | number, number> {
	const out = new Map<string | number, number>();
	if (rows.length === 0) return out;
	let min = Number.POSITIVE_INFINITY;
	let max = Number.NEGATIVE_INFINITY;
	for (const row of rows) {
		const rank = asNumber(row.rank, 0);
		if (rank < min) min = rank;
		if (rank > max) max = rank;
	}
	const range = max === min ? 1 : max - min;
	for (const row of rows) {
		const id = row[key] as string | number | undefined;
		if (id === undefined) continue;
		out.set(id, 1 - (asNumber(row.rank, 0) - min) / range);
	}
	return out;
}

// HANSE: every stored vector is searched, not the newest 500
interface StoredVector {
	/** Hash of the stored JSON: a rewrite can keep the row and its time, never the text. */
	hash: number | bigint;
	vector: Float32Array | null;
}

/** One bank's vectors under the active model, unit length, reused between recalls. */
interface BankVectors {
	model: string;
	/** Every `vector` is a view into one buffer, so a search reads memory in order. */
	rows: Map<string, StoredVector>;
	/** {@link databaseWriteToken} of each connection at the last moment `rows` matched the table. */
	tokens: WeakMap<BeamMemoryState["db"], string>;
}

/** Banks whose vectors stay in memory; beyond it the least recently searched bank is dropped. */
const MAX_CACHED_BANKS = 8;
const bankVectors = new Map<string, BankVectors>();

function parseUnitVector(raw: unknown): Float32Array | null {
	if (typeof raw !== "string") return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	return Array.isArray(parsed) ? unitVector(parsed) : null;
}

function unitVector(values: readonly unknown[]): Float32Array | null {
	const vector = new Float32Array(values.length);
	let norm = 0;
	for (let i = 0; i < values.length; i += 1) {
		const value = Number(values[i]);
		if (!Number.isFinite(value)) return null;
		vector[i] = value;
		norm += value * value;
	}
	if (norm === 0) return null;
	const scale = 1 / Math.sqrt(norm);
	for (let i = 0; i < vector.length; i += 1) vector[i]! *= scale;
	return vector;
}

/**
 * The bank's vectors under the active model. Nothing is read while no connection has written since the last call.
 * After a write every row is read and hashed, but only new or rewritten ones are parsed.
 */
function loadBankVectors(beam: BeamMemoryState): BankVectors["rows"] {
	if (!tableExists(beam, "memory_embeddings")) return new Map();
	// Only vectors stamped with the active embedding model are comparable to the
	// query embedding; stale-model rows stay on disk for the rebuild but must not score.
	const model = currentEmbeddingModel();
	const path = vectorCachePath(beam);
	const entry = path === null ? undefined : bankVectors.get(path);
	const cached = entry?.model === model ? entry : undefined;
	// Read before the rows: a commit that lands in between leaves a stale token, never a stale vector.
	const token = path === null ? "" : databaseWriteToken(beam);
	let current = cached;
	if (cached?.tokens.get(beam.db) !== token) {
		const rows: BankVectors["rows"] = new Map();
		let reused = 0;
		for (const row of queryAll(beam, "SELECT memory_id, embedding_json FROM memory_embeddings WHERE model IS ?", [model])) {
			const id = asString(row.memory_id);
			if (id.length === 0) continue;
			const hash = Bun.hash(asString(row.embedding_json));
			const hit = cached?.rows.get(id);
			if (hit?.hash === hash) reused += 1;
			rows.set(id, hit?.hash === hash ? hit : { hash, vector: parseUnitVector(row.embedding_json) });
		}
		// An unchanged table keeps the entry, and with it the tokens of the bank's other connections.
		if (!cached || reused !== rows.size || reused !== cached.rows.size) {
			current = { model, rows: packVectors(rows), tokens: new WeakMap() };
		}
	}
	if (!current) return new Map();
	if (path !== null) {
		current.tokens.set(beam.db, token);
		bankVectors.delete(path);
		bankVectors.set(path, current);
		for (const oldest of bankVectors.keys()) {
			if (bankVectors.size <= MAX_CACHED_BANKS) break;
			bankVectors.delete(oldest);
		}
	}
	return current.rows;
}

function packVectors(rows: BankVectors["rows"]): BankVectors["rows"] {
	let length = 0;
	for (const { vector } of rows.values()) length += vector?.length ?? 0;
	const packed = new Float32Array(length);
	const out: BankVectors["rows"] = new Map();
	let offset = 0;
	for (const [id, { hash, vector }] of rows) {
		if (vector) packed.set(vector, offset);
		out.set(id, { hash, vector: vector && packed.subarray(offset, offset + vector.length) });
		offset += vector?.length ?? 0;
	}
	return out;
}

/** Reads the bank's vectors ahead of a recall, so the recall itself does not wait for them. */
export function warmVectors(beam: BeamMemoryState): void {
	loadBankVectors(beam);
}

/** Only a bank with a file keeps its vectors between recalls. */
function vectorCachePath(beam: BeamMemoryState): string | null {
	return beam.dbPath && beam.dbPath !== ":memory:" ? beam.dbPath : null;
}

/** Runs a write that leaves every stored vector alone, without making the next recall read them all again. */
function writeKeepingVectors(beam: BeamMemoryState, write: () => void): void {
	const path = vectorCachePath(beam);
	const entry = path === null ? undefined : bankVectors.get(path);
	const before = entry && databaseWriteToken(beam);
	write();
	if (!entry || !before || entry.tokens.get(beam.db) !== before) return;
	// A trigger could rewrite vectors on the back of `write`.
	if (queryGet(beam, "SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%memory_embeddings%'")) return;
	const after = databaseWriteToken(beam);
	// The same `data_version` means no other connection committed meanwhile.
	if (after.split(":")[0] === before.split(":")[0]) entry.tokens.set(beam.db, after);
}

function vectorSimilarities(
	vectors: BankVectors["rows"],
	memoryIds: readonly string[],
	queryEmbedding: readonly number[],
): Map<string, number> {
	const out = new Map<string, number>();
	const query = unitVector(queryEmbedding);
	if (query === null) return out;
	for (const id of memoryIds) {
		const vector = vectors.get(id)?.vector;
		if (!vector) continue;
		let dot = 0;
		const length = Math.min(query.length, vector.length);
		for (let i = 0; i < length; i += 1) dot += query[i]! * vector[i]!;
		out.set(id, clamp01(dot));
	}
	return out;
}

function allVisibleIds(
	beam: BeamMemoryState,
	table: "working_memory" | "episodic_memory",
	options: RecallOptionsInternal,
): string[] {
	const { where, params } = buildWhere(beam, "", options);
	const rows = queryAll(beam, `SELECT id FROM ${table} WHERE ${where} ORDER BY timestamp DESC`, params);
	return rows.map(row => asString(row.id)).filter(Boolean);
}

function fetchCandidates(
	beam: BeamMemoryState,
	tierLabel: TierLabel,
	idsOrRowids: readonly (string | number)[],
	ftsScores: Map<string | number, number>,
	vecScores: Map<string, number>,
	options: RecallOptionsInternal,
): MemoryCandidate[] {
	if (idsOrRowids.length === 0) return [];
	const table = tierLabel === "working" ? "working_memory" : "episodic_memory";
	const keyColumn = tierLabel === "working" ? "id" : "rowid";
	const columns = tierLabel === "working" ? WORKING_MEMORY_COLUMNS : EPISODIC_COLUMNS;
	const { where, params } = buildWhere(beam, "m", options);
	const rows = queryAll(
		beam,
		`SELECT ${columns
			.split(", ")
			.map(column => `m.${column}`)
			.join(", ")} FROM ${table} m WHERE m.${keyColumn} IN (${placeholders(idsOrRowids.length)}) AND ${where}`,
		[...idsOrRowids, ...params],
	);
	const out: MemoryCandidate[] = [];
	for (const row of rows) {
		const rowKey = tierLabel === "working" ? asString(row.id) : asNumber(row.rowid);
		const id = asString(row.id);
		const fts = ftsScores.get(rowKey) ?? 0;
		const ftsMatched = ftsScores.has(rowKey);
		const dense = vecScores.get(id) ?? 0;
		out.push({
			row,
			tierLabel,
			signals: {
				fts,
				ftsMatched,
				dense,
				keyword: 0,
				candidateSource: ftsMatched ? "fts" : dense > 0 ? "vec" : "fallback",
			},
		});
	}
	return out;
}

function fallbackCandidates(
	beam: BeamMemoryState,
	tierLabel: TierLabel,
	options: RecallOptionsInternal,
): MemoryCandidate[] {
	const table = tierLabel === "working" ? "working_memory" : "episodic_memory";
	const columns = tierLabel === "working" ? WORKING_MEMORY_COLUMNS : EPISODIC_COLUMNS;
	const { where, params } = buildWhere(beam, "", options);
	const rows = queryAll(beam, `SELECT ${columns} FROM ${table} WHERE ${where} ORDER BY timestamp DESC LIMIT ?`, [
		...params,
		Math.min(DEFAULT_LIMIT, 2000),
	]);
	return rows.map(row => ({
		row,
		tierLabel,
		signals: { fts: 0, ftsMatched: false, dense: 0, keyword: 0, candidateSource: "fallback" },
	}));
}

// HANSE: cross-script recall
const CROSS_SCRIPT_LEXICAL_FLOOR = 0.3;
const E5_DENSE_FLOOR = 0.82;

/** 한글과 라틴 글자 중 한글이 절반 이상이면 true. 둘 다 없으면 false. */
function hangulMajority(text: string): boolean {
	const hangul = text.match(/[\uac00-\ud7af]/g)?.length ?? 0;
	const latin = text.match(/[A-Za-z]/g)?.length ?? 0;
	return hangul + latin > 0 && hangul / (hangul + latin) >= 0.5;
}

function scoreCandidate(
	candidate: MemoryCandidate,
	queryTokens: readonly string[],
	queryGroups: readonly (readonly string[])[],
	weights: readonly [number, number, number],
	trust: TrustWeights,
	options: RecallOptionsInternal,
	denseFloor: number,
): RecallResult | null {
	const content = asString(candidate.row.content);
	const searchableContent = asString(candidate.row.embed_text) || content;
	// HANSE: cross-script lexical floor and e5 dense floor
	let lexical = lexicalGroupRelevance(queryGroups, searchableContent);
	if (
		candidate.tierLabel === "working" &&
		candidate.signals.dense >= denseFloor &&
		options.__queryHangulMajority !== undefined &&
		options.__queryHangulMajority !== hangulMajority(searchableContent)
	)
		lexical = Math.max(lexical, CROSS_SCRIPT_LEXICAL_FLOOR);
	const minRel = minimumRelevance(queryTokens);
	if (lexical < minRel && candidate.signals.dense < denseFloor) return null;
	const [vecWeight, ftsWeight, importanceWeight] = weights;
	const importance = asNumber(candidate.row.importance, 0.5);
	const decay =
		options.queryTime == null
			? recencyDecay(candidate.row.timestamp, 72)
			: temporalBoost(candidate.row.timestamp, parseQueryTime(options.queryTime), 72);
	const keyword = Math.max(lexical, candidate.signals.fts * 0.6);
	let baseScore: number;
	if (candidate.tierLabel === "episodic") {
		baseScore = Math.max(
			candidate.signals.dense * vecWeight + candidate.signals.fts * ftsWeight + importance * importanceWeight,
			lexical * 0.8,
		);
	} else {
		const kwShare = (1 - importanceWeight) * 0.6;
		baseScore = keyword * kwShare + importance * importanceWeight + keyword * keyword * 0.08;
		// HANSE: working dense weight. e5 similarities of related and unrelated texts differ by a few hundredths,
		// so a larger lexical share would decide the order by itself.
		if (candidate.signals.dense > 0)
			baseScore = baseScore * WORKING_LEXICAL_SHARE + candidate.signals.dense * (1 - WORKING_LEXICAL_SHARE);
	}
	// HANSE: no recency multiplier for plain recall
	let score = options.queryTime == null ? baseScore : baseScore * (0.7 + 0.3 * decay);
	const temporalWeight = options.temporalWeight ?? 0;
	let temporalScore = 0;
	if (temporalWeight > 0) {
		temporalScore = temporalBoost(
			candidate.row.timestamp,
			parseQueryTime(options.queryTime),
			options.temporalHalflife ?? temporalHalflifeHours(),
		);
		const eventBoost = temporalBoost(
			candidate.row.event_date,
			parseQueryTime(options.queryTime),
			(options.temporalHalflife ?? temporalHalflifeHours()) * 2,
		);
		temporalScore = Math.max(temporalScore, eventBoost);
		score *= 1 + temporalWeight * temporalScore;
	}
	const veracity = asString(candidate.row.veracity) || "unknown";
	const veracityWeight = trust.veracity[veracity] ?? trust.veracity.unknown;
	const degradationTier = candidate.tierLabel === "episodic" ? asNumber(candidate.row.tier, 1) : undefined;
	if (candidate.tierLabel === "episodic") {
		const [tier1, tier2, tier3] = trust.tiers;
		score *= degradationTier === 1 ? tier1 : degradationTier === 2 ? tier2 : tier3;
	}
	score *= veracityWeight * currentContentAdjustment(searchableContent, options.currentSensitive === true);
	const window = options.__dateWindow;
	if (window) {
		const inWindow = [candidate.row.timestamp, candidate.row.event_date].some(value => {
			const day = asString(value).slice(0, 10);
			return day >= window.from && day <= window.to;
		});
		if (inWindow) {
			score *= NAMED_PERIOD_BOOST;
			temporalScore = 1;
		}
	}
	const preview = clipToQueryGroups(content, options.contentPreviewChars ?? RECALL_CONTENT_PREVIEW_CHARS, queryGroups);
	const result: RecallResult = {
		...candidate.row,
		id: asString(candidate.row.id),
		content: preview.content,
		source: asNullableString(candidate.row.source),
		timestamp: asNullableString(candidate.row.timestamp),
		importance,
		score: round4(score),
		rank: candidate.signals.fts,
		tier: candidate.tierLabel,
		tier_label: candidate.tierLabel,
		degradation_tier: degradationTier,
		keyword_score: round4(lexical),
		dense_score: round4(candidate.signals.dense),
		fts_score: round4(candidate.signals.fts),
		importance_score: round4(importance),
		recency_score: round4(decay),
		temporal_score: round4(temporalScore),
		recall_count: asNumber(candidate.row.recall_count, 0),
		last_recalled: asNullableString(candidate.row.last_recalled),
		explanation: explain(candidate.tierLabel, candidate.signals, lexical, temporalScore),
		voice_scores: {
			vec: round4(candidate.signals.dense),
			fts: round4(candidate.signals.fts),
			keyword: round4(lexical),
			importance: round4(importance),
			recency_decay: round4(decay),
			temporal: round4(temporalScore),
		},
		truncated: preview.truncated,
		full_length: preview.fullLength,
	};
	return result;
}

function explain(tierLabel: TierLabel, signals: CandidateSignals, lexical: number, temporalScore: number): string {
	const parts: string[] = [tierLabel, signals.candidateSource];
	if (lexical > 0) parts.push(`keyword=${round4(lexical)}`);
	if (signals.dense > 0) parts.push(`dense=${round4(signals.dense)}`);
	if (temporalScore > 0) parts.push(`temporal=${round4(temporalScore)}`);
	return parts.join(" ");
}

function dedupeResults(results: readonly RecallResult[]): RecallResult[] {
	const seen = new Set<string>();
	const out: RecallResult[] = [];
	for (const result of results) {
		const key = `${result.tier_label ?? ""}:${result.id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(result);
	}
	return out;
}

function dedupCrossTierSummaryLinks(beam: BeamMemoryState, results: readonly RecallResult[]): RecallResult[] {
	const episodicIds = results
		.filter(result => (result.tier_label ?? result.tier) === "episodic")
		.map(result => result.id)
		.filter(id => id.length > 0);
	if (episodicIds.length === 0) return [...results];

	const workingScores = new Map<string, number>();
	const episodicScores = new Map<string, number>();
	for (const result of results) {
		const tier = result.tier_label ?? result.tier;
		if (tier === "working") workingScores.set(result.id, result.score ?? 0);
		else if (tier === "episodic") episodicScores.set(result.id, result.score ?? 0);
	}
	if (workingScores.size === 0 || episodicScores.size === 0) return [...results];

	const summaryRows = queryAll(
		beam,
		`SELECT id, summary_of FROM episodic_memory WHERE id IN (${placeholders(episodicIds.length)})`,
		episodicIds,
	);
	const dropWorking = new Set<string>();
	const dropEpisodic = new Set<string>();
	for (const row of summaryRows) {
		const episodicId = asString(row.id);
		const episodicScore = episodicScores.get(episodicId);
		if (episodicScore === undefined) continue;
		const covered = asString(row.summary_of)
			.split(",")
			.map(id => id.trim())
			.filter(id => id.length > 0 && workingScores.has(id));
		if (covered.length === 0) continue;
		dropEpisodic.add(episodicId);
	}
	if (dropWorking.size === 0 && dropEpisodic.size === 0) return [...results];
	return results.filter(result => {
		const tier = result.tier_label ?? result.tier;
		if (tier === "working") return !dropWorking.has(result.id);
		if (tier === "episodic") return !dropEpisodic.has(result.id);
		return true;
	});
}

function rerankRecallResults(results: readonly RecallResult[], lambdaParam: number, topK: number): RecallResult[] {
	const items: RecallMmrItem[] = results.map(result => ({
		content: result.content,
		score: result.score,
		result,
	}));
	return mmrRerank(items, lambdaParam, topK).map(item => item.result);
}

function updateRecallCounts(
	beam: BeamMemoryState,
	results: readonly Pick<RecallResult, "id" | "tier_label">[],
	options: RecallOptionsInternal,
): void {
	const timestamp = nowIso();
	writeKeepingVectors(beam, () => {
		for (const tierLabel of ["working", "episodic"] as const) {
			const ids = results.filter(r => r.tier_label === tierLabel).map(r => r.id);
			if (ids.length === 0) continue;
			const table = tierLabel === "working" ? "working_memory" : "episodic_memory";
			const { where, params } = buildWhere(beam, "", options);
			beam.db.run(
				`UPDATE ${table} SET recall_count = COALESCE(recall_count, 0) + 1, last_recalled = ? WHERE id IN (${placeholders(ids.length)}) AND ${where}`,
				[timestamp, ...ids, ...params],
			);
		}
	});
}

function collectMemoryCandidates(
	beam: BeamMemoryState,
	query: string,
	topK: number,
	options: RecallOptionsInternal,
): MemoryCandidate[] {
	const limit = Math.max(topK * 3, 50);
	const useSynonyms = options.useSynonyms !== false;
	const wmFtsRows = options.includeWorking === false ? [] : ftsRows(beam, "fts_working", query, limit, useSynonyms);
	const emFtsRows = ftsRows(beam, "fts_episodes", query, limit, useSynonyms);
	const wmFts = normalizeRanks(wmFtsRows, "id");
	const emFts = normalizeRanks(emFtsRows, "rowid");

	let wmIds = [...wmFts.keys()].filter((id): id is string => typeof id === "string");
	let emRowids = [...emFts.keys()].filter((id): id is number => typeof id === "number");
	const queryEmbedding = options.queryEmbedding ?? null;
	let wmVec = new Map<string, number>();
	let emVec = new Map<string, number>();
	if (queryEmbedding !== null && queryEmbedding.length > 0) {
		const allWmIds = options.includeWorking === false ? [] : allVisibleIds(beam, "working_memory", options);
		const allEmIds = allVisibleIds(beam, "episodic_memory", options);
		const vectors = loadBankVectors(beam);
		wmVec = vectorSimilarities(vectors, allWmIds, queryEmbedding);
		emVec = vectorSimilarities(vectors, allEmIds, queryEmbedding);
		// HANSE: a named period adds its own nearest memories
		const window = options.__dateWindow;
		if (window && options.includeWorking !== false) {
			const inWindow = allVisibleIds(beam, "working_memory", { ...options, fromDate: window.from, toDate: window.to });
			inWindow.sort((a, b) => (wmVec.get(b) ?? 0) - (wmVec.get(a) ?? 0));
			wmIds = wmIds.concat(inWindow.slice(0, limit));
		}
		wmIds = [
			...new Set([
				...wmIds,
				...[...wmVec.entries()]
					.sort((a, b) => b[1] - a[1])
					.slice(0, limit)
					.map(([id]) => id),
			]),
		];
		const emIds = [...emVec.entries()]
			.sort((a, b) => b[1] - a[1])
			.slice(0, limit)
			.map(([id]) => id);
		if (emIds.length > 0) {
			const rows = queryAll(
				beam,
				`SELECT rowid, id FROM episodic_memory WHERE id IN (${placeholders(emIds.length)})`,
				emIds,
			);
			emRowids = [...new Set([...emRowids, ...rows.map(row => asNumber(row.rowid)).filter(n => n > 0)])];
		}
	}

	const candidates: MemoryCandidate[] = [];
	if (wmIds.length > 0) candidates.push(...fetchCandidates(beam, "working", wmIds, wmFts, wmVec, options));
	else if (options.includeWorking !== false) candidates.push(...fallbackCandidates(beam, "working", options));
	if (emRowids.length > 0) candidates.push(...fetchCandidates(beam, "episodic", emRowids, emFts, emVec, options));
	else candidates.push(...fallbackCandidates(beam, "episodic", options));
	if (candidates.length === 0) return candidates;
	void useSynonyms;
	return dropCoveredSleepEpisodes(beam, candidates);
}

// HANSE: skip sleep episodes whose sources are live
function dropCoveredSleepEpisodes(beam: BeamMemoryState, candidates: readonly MemoryCandidate[]): MemoryCandidate[] {
	return candidates.filter(candidate => candidate.tierLabel !== "episodic" || !isCoveredSleepEpisode(beam, candidate.row));
}

function isCoveredSleepEpisode(beam: BeamMemoryState, row: Row): boolean {
	if (asString(row.source) !== "sleep_consolidation") return false;
	const ids = asString(row.summary_of)
		.split(",")
		.map(id => id.trim())
		.filter(id => id.length > 0);
	if (ids.length === 0) return false;
	const live = queryGet(
		beam,
		`SELECT COUNT(*) AS n FROM working_memory WHERE id IN (${placeholders(ids.length)}) AND superseded_by IS NULL`,
		ids,
	);
	return asNumber(live?.n) === ids.length;
}

// HANSE: recall pool for a listwise selection
/** Characters of a memory's own opening a selection reads. */
const POOL_HEADLINE_CHARS = 140;
/** Weight of a memory stored in the period the query names; e5 similarities of related texts differ by a few hundredths. */
const NAMED_PERIOD_BOOST = 1.03;
/** Share of the lexical and importance score in a working memory that also has a similarity. */
const WORKING_LEXICAL_SHARE = 0.1;

/** One memory a selection may pick; {@link recallPicked} turns the picked ones into full results. */
export type RecallPoolEntry = {
	id: string;
	tier_label: RecallTierLabel;
	timestamp: string | null;
	/** The memory's opening on one line. */
	headline: string;
	/** Equal for equal contents: the same memory can sit in two banks. */
	content_hash: string;
	/** Similarity to every view, in the order the views were given. */
	view_scores: number[];
	/** Stored in the period the query names. */
	in_window: boolean;
};

/**
 * The memories nearest to any of `views` (embeddings of the query and of guesses at what a useful memory would
 * say), at most `perView` from each, plus as many from the period the query names. They are not ranked: the
 * caller merges banks and reads them.
 */
export function recallPool(
	beam: BeamMemoryState,
	query: string,
	views: readonly (readonly number[])[],
	perView: number,
	options: RecallOptions = {},
): RecallPoolEntry[] {
	const usable = views.filter(view => view.length > 0);
	if (usable.length === 0 || perView <= 0) return [];
	return withLoopPhase("mnemopi.recall", () => {
		const vectors = loadBankVectors(beam);
		const window = namedDateWindow(query);
		const entries: RecallPoolEntry[] = [];
		for (const [tierLabel, table, columns] of [
			["working", "working_memory", "id, content, timestamp"],
			["episodic", "episodic_memory", "id, content, timestamp, source, summary_of"],
		] as const) {
			if (tierLabel === "working" && options.includeWorking === false) continue;
			const ids = allVisibleIds(beam, table, options);
			const scores = usable.map(view => vectorSimilarities(vectors, ids, view));
			const inWindow = new Set(
				window ? allVisibleIds(beam, table, { ...options, fromDate: window.from, toDate: window.to }) : [],
			);
			const nearest = new Set<string>();
			for (const byId of scores) {
				for (const id of highestScored(byId, perView)) nearest.add(id);
				if (inWindow.size === 0) continue;
				for (const id of highestScored(byId, perView, inWindow)) nearest.add(id);
			}
			if (nearest.size === 0) continue;
			const rows = queryAll(
				beam,
				`SELECT ${columns} FROM ${table} WHERE id IN (${placeholders(nearest.size)})`,
				[...nearest],
			);
			for (const row of rows) {
				if (tierLabel === "episodic" && isCoveredSleepEpisode(beam, row)) continue;
				const id = asString(row.id);
				const content = asString(row.content);
				entries.push({
					id,
					tier_label: tierLabel,
					timestamp: asNullableString(row.timestamp),
					headline: content.slice(0, POOL_HEADLINE_CHARS).replace(/\s+/g, " ").trim(),
					content_hash: Bun.hash(content).toString(36),
					view_scores: scores.map(byId => round4(byId.get(id) ?? 0)),
					in_window: inWindow.has(id),
				});
			}
		}
		return entries;
	});
}

/** Ids of the `count` highest scores, in no order; ties keep the earlier id. Only ids in `within`, when given. */
function highestScored(scores: ReadonlyMap<string, number>, count: number, within?: ReadonlySet<string>): string[] {
	// A heap with the entry to give up next on top: the lowest score, and among equals the latest.
	const heap: { id: string; score: number; at: number }[] = [];
	const givesUpFirst = (a: (typeof heap)[number], b: (typeof heap)[number]) =>
		a.score < b.score || (a.score === b.score && a.at > b.at);
	let at = 0;
	for (const [id, score] of scores) {
		if (within && !within.has(id)) continue;
		const entry = { id, score, at: at++ };
		let index = heap.length;
		if (index < count) {
			heap.push(entry);
			while (index > 0) {
				const parent = (index - 1) >> 1;
				if (!givesUpFirst(entry, heap[parent]!)) break;
				heap[index] = heap[parent]!;
				index = parent;
			}
		} else {
			if (score <= heap[0]!.score) continue;
			index = 0;
			for (;;) {
				let child = index * 2 + 1;
				if (child >= count) break;
				if (child + 1 < count && givesUpFirst(heap[child + 1]!, heap[child]!)) child += 1;
				if (!givesUpFirst(heap[child]!, entry)) break;
				heap[index] = heap[child]!;
				index = child;
			}
		}
		heap[index] = entry;
	}
	return heap.map(({ id }) => id);
}

/**
 * Full results for the entries a caller chose from {@link recallPool}, in their order. One that is gone, or says
 * something else by now, is left out: the caller chose the text it read.
 */
export function recallPicked(
	beam: BeamMemoryState,
	query: string,
	picked: readonly RecallPoolEntry[],
	options: RecallOptions = {},
): RecallResult[] {
	if (picked.length === 0) return [];
	return withLoopPhase("mnemopi.recall", () => {
		const groups = expandedTokenGroups(query);
		const tokens = expandedTokens(query);
		const trust = resolveTrustWeights();
		const weights = normalizedRecallWeights(beam.config.vecWeight, beam.config.ftsWeight, beam.config.importanceWeight);
		const dense = new Map(picked.map(entry => [entry.id, entry.view_scores[0] ?? 0]));
		const chosen = new Map(picked.map(entry => [entry.id, entry.content_hash]));
		const results = new Map<string, RecallResult>();
		for (const tierLabel of ["working", "episodic"] as const) {
			const ids = picked.filter(entry => entry.tier_label === tierLabel).map(entry => entry.id);
			if (ids.length === 0) continue;
			const keys =
				tierLabel === "working"
					? ids
					: queryAll(beam, `SELECT rowid FROM episodic_memory WHERE id IN (${placeholders(ids.length)})`, ids).map(row =>
							asNumber(row.rowid),
						);
			for (const candidate of fetchCandidates(beam, tierLabel, keys, new Map(), dense, options)) {
				if (chosen.get(asString(candidate.row.id)) !== Bun.hash(asString(candidate.row.content)).toString(36)) continue;
				// Floor 0 keeps every candidate: the caller already chose it.
				const result = scoreCandidate(candidate, tokens, groups, weights, trust, options, 0);
				if (result) results.set(result.id, result);
			}
		}
		return picked.map(entry => results.get(entry.id)).filter(result => result !== undefined);
	});
}

/** Counts `results` as recalled, for a caller that chose them from {@link recallPool}. */
export function countRecalled(
	beam: BeamMemoryState,
	results: readonly Pick<RecallResult, "id" | "tier_label">[],
	options: RecallOptions = {},
): void {
	updateRecallCounts(beam, results, options);
}

export async function recall(
	beam: BeamMemoryState,
	query: string,
	topK = 40,
	options: RecallOptionsInternal = {},
): Promise<RecallResult[]> {
	if (topK <= 0) return [];
	// HANSE: a named period is a bounded boost. Recency decay around it outweighed every similarity, and a greeting
	// ("오늘도 잘 부탁해요") or a date quoted in the request was enough to set it off.
	const temporalOptions: RecallOptionsInternal = { ...options, __dateWindow: namedDateWindow(query) };
	if (queryAsksCurrent(query)) {
		temporalOptions.queryTime ??= options.queryTime ?? new Date();
		temporalOptions.temporalWeight ??= 0.45;
		temporalOptions.currentSensitive = true;
	}
	if (temporalOptions.queryEmbedding === undefined) {
		// Honour `null` (explicit "no embedding"); `undefined` means "derive from query text".
		// `embedQuery()` returns null when embeddings are disabled or no provider is configured,
		// so this is a no-op when the user has not wired one up. Float32Array → number[]
		// because RecallOptions exposes the narrower public shape.
		const derived = query.length > 0 ? await embedQuery(query) : null;
		temporalOptions.queryEmbedding = derived === null ? null : Array.from(derived);
	}
	return withLoopPhase("mnemopi.recall", () => {
		let weights = normalizedRecallWeights(
			options.vecWeight ?? beam.config.vecWeight,
			options.ftsWeight ?? beam.config.ftsWeight,
			options.importanceWeight ?? beam.config.importanceWeight,
		);
		if (options.useIntent === true) {
			const intent = classifyIntent(query);
			weights = adjustWeights(weights[0], weights[1], weights[2], intent);
		}
		const useSynonyms = options.useSynonyms !== false;
		const tokens = expandedTokens(query, useSynonyms);
		const tokenGroups = expandedTokenGroups(query, useSynonyms);
		temporalOptions.__queryHangulMajority = hangulMajority(query);
		const candidates = collectMemoryCandidates(beam, query, topK, temporalOptions);
		const trust = resolveTrustWeights();
		const scored: RecallResult[] = [];
		const denseFloor = usesE5Prefix() ? E5_DENSE_FLOOR : effectiveDenseMinCosine(currentEmbeddingModel());
		for (const candidate of candidates) {
			const result = scoreCandidate(candidate, tokens, tokenGroups, weights, trust, temporalOptions, denseFloor);
			if (result !== null) scored.push(result);
		}
		scored.sort((left, right) => (right.score ?? 0) - (left.score ?? 0));
		let finalResults = dedupCrossTierSummaryLinks(beam, dedupeResults(scored));
		// Covering the query's words serves keyword ranking; over similarities it promotes stray matches.
		if (
			temporalOptions.queryEmbedding === null &&
			query.length > 0 &&
			tokens.length >= 4 &&
			finalResults.length > topK
		)
			finalResults = diversifyByCoverage(finalResults, tokens, topK);
		if (options.useMmr === true && finalResults.length > 1) {
			finalResults = rerankRecallResults(finalResults, options.mmrLambda ?? 0.7, topK);
		} else {
			finalResults = finalResults.slice(0, topK);
		}
		if (temporalOptions.updateRecallCounts !== false) updateRecallCounts(beam, finalResults, temporalOptions);
		return finalResults;
	});
}

function diversifyByCoverage(
	results: readonly RecallResult[],
	tokens: readonly string[],
	topK: number,
): RecallResult[] {
	const selected: RecallResult[] = [];
	const uncovered = new Set(tokens);
	const pool = results.map(row => ({ row, matches: tokenize(row.content).filter(uncovered.has, uncovered) }));
	while (pool.length > 0 && selected.length < topK) {
		let bestIdx = 0;
		let bestScore = Number.NEGATIVE_INFINITY;
		for (let i = 0; i < pool.length; i += 1) {
			const candidate = pool[i];
			if (candidate === undefined) continue;
			let additions = 0;
			for (const token of candidate.matches) {
				if (uncovered.has(token)) additions += 1;
			}
			const score = (candidate.row.score ?? 0) + 0.06 * additions;
			if (score > bestScore) {
				bestScore = score;
				bestIdx = i;
			}
		}
		const picked = pool.splice(bestIdx, 1)[0];
		if (picked === undefined) break;
		selected.push(picked.row);
		for (const token of picked.matches) uncovered.delete(token);
	}
	return selected;
}

/** Upper bound on cached `recallEnhanced` rankings per beam. */
const ENHANCED_RECALL_CACHE_MAX_ENTRIES = 256;
/**
 * Rankings also drift with wall-clock time (recency decay, `valid_until` expiry)
 * without any write, so a cached ranking is only trusted briefly.
 */
const ENHANCED_RECALL_CACHE_TTL_SECONDS = 300;

/**
 * Enhanced recall: linear hybrid recall with synonyms, intent weighting and MMR,
 * optionally merged with extracted facts.
 *
 * Two opt-in layers sit on top, each gated per instance (`BeamConfig`) with the
 * `MNEMOPI_POLYPHONIC_RECALL` / `MNEMOPI_ENHANCED_RECALL` env vars winning:
 * - polyphonic recall fuses this ranking with the vector, graph, fact and temporal
 *   voices (see {@link orchestrateRecall});
 * - the enhanced recall cache serves repeated or similar queries whose options all
 *   match, and is dropped by any database write.
 * With both off the linear path runs unchanged.
 */
export async function recallEnhanced(
	beam: BeamMemoryState,
	query: string,
	topK = 40,
	options: RecallEnhancedOptions & RecallOptionsInternal = {},
): Promise<RecallResult[]> {
	const polyphonic = polyphonicRecallEnabled(process.env, beam.config?.polyphonicRecall);
	const cacheEnabled = isQueryCacheEnabled(options.useCache !== false, process.env, beam.config?.enhancedRecall);
	if (!polyphonic && !cacheEnabled) return linearRecallEnhanced(beam, query, topK, options);

	// Derive the query embedding once: it feeds the cache's semantic tiers, the linear
	// ranking and the polyphonic vector voice. Same three-state contract as `recall()`.
	let queryEmbedding = options.queryEmbedding;
	if (queryEmbedding === undefined) {
		const derived = query.length > 0 ? await embedQuery(query) : null;
		queryEmbedding = derived === null ? null : Array.from(derived);
	}
	const runOptions: RecallEnhancedOptions & RecallOptionsInternal = {
		...options,
		queryEmbedding,
		updateRecallCounts: false,
	};
	const countRecalls = options.updateRecallCounts !== false;

	let cache: QueryCache<RecallResult> | null = null;
	let token = "";
	let scope = "";
	pushLoopPhase("mnemopi.recall");
	try {
		if (cacheEnabled) {
			beam.caches.queryCache ??= new QueryCache<RecallResult>({
				maxSize: ENHANCED_RECALL_CACHE_MAX_ENTRIES,
				ttlSeconds: ENHANCED_RECALL_CACHE_TTL_SECONDS,
			});
			cache = beam.caches.queryCache;
			// Explicit hooks invalidate on this beam's own writes; the token also catches writes
			// no hook covers (sleep, graph ingest) and commits from other connections.
			token = databaseWriteToken(beam);
			if (beam.caches.queryCacheToken !== token) {
				cache.invalidate();
				beam.caches.queryCacheToken = token;
			}
			scope = enhancedRecallCacheScope(beam, topK, options, polyphonic);
			const cached = cache.get(query, queryEmbedding, scope);
			if (cached !== null) {
				const results = structuredClone(cached) as RecallResult[];
				if (countRecalls) countRecallsKeepingCache(beam, results, runOptions, token);
				return results;
			}
		}
	} finally {
		popLoopPhase();
	}

	const results = polyphonic
		? await polyphonicRecallEnhanced(beam, query, topK, runOptions)
		: await linearRecallEnhanced(beam, query, topK, runOptions);
	return withLoopPhase("mnemopi.recall", () => {
		// A write committed while recall awaited may be missing from this ranking: skip the
		// put and keep the stale token so the next lookup starts from an empty cache.
		const cacheable = cache !== null && databaseWriteToken(beam) === token;
		if (cacheable) cache?.put(query, structuredClone(results), queryEmbedding, scope);
		if (countRecalls) countRecallsKeepingCache(beam, results, runOptions, cacheable ? token : null);
		return results;
	});
}

async function linearRecallEnhanced(
	beam: BeamMemoryState,
	query: string,
	topK: number,
	options: RecallEnhancedOptions & RecallOptionsInternal,
): Promise<RecallResult[]> {
	const useSynonyms = options.useSynonyms !== false;
	const enhancedOptions: RecallOptionsInternal = {
		...options,
		useSynonyms,
		useIntent: options.useIntent !== false,
		useMmr: options.useMmr !== false,
	};
	const results = await recall(beam, query, Math.max(topK * 2, topK), {
		...enhancedOptions,
		updateRecallCounts: false,
	});
	return withLoopPhase("mnemopi.recall", () => {
		if (options.includeFacts === true) {
			const facts = factRecall(beam, query, factRecallLimit(topK));
			results.push(...facts);
		}
		results.sort((left, right) => (right.score ?? 0) - (left.score ?? 0));
		// HANSE: drop facts whose origin memory is recalled
	const rerankedResults = rerankRecallResults(results, options.mmrLambda ?? 0.7, topK);
	const recalledOrigins = new Set(rerankedResults.filter(result => result.tier !== "fact").map(result => result.id));
	const finalResults = rerankedResults.filter(
		result =>
			result.tier !== "fact" ||
			typeof result.source_memory_id !== "string" ||
			!recalledOrigins.has(result.source_memory_id),
	);
		if (enhancedOptions.updateRecallCounts !== false) updateRecallCounts(beam, finalResults, enhancedOptions);
		return finalResults;
	});
}

/**
 * Polyphonic recall: the linear enhanced ranking becomes the `hybrid` voice and is
 * fused by reciprocal rank with the vector, graph, fact and temporal voices. Scores
 * are rescaled to 0..1 (1 = ranked first by every voice) so they stay comparable
 * across banks; the raw fusion score stays in `combined_score`.
 */
async function polyphonicRecallEnhanced(
	beam: BeamMemoryState,
	query: string,
	topK: number,
	options: RecallEnhancedOptions & RecallOptionsInternal,
): Promise<RecallResult[]> {
	if (topK <= 0) return [];
	// A wider pool than requested so filters applied below still leave `topK` rows.
	const pool = Math.max(topK * 2, topK);
	const baseline = await linearRecallEnhanced(beam, query, pool, options);
	const fused = await orchestrateRecall(beam, query, pool, {
		...options,
		includeFacts: options.includeFacts === true,
		baseline,
		forcePolyphonic: true,
		// `recallEnhanced` promises `topK` rows, not a token budget.
		contextBudget: Number.POSITIVE_INFINITY,
	});
	const previewChars = options.contentPreviewChars ?? RECALL_CONTENT_PREVIEW_CHARS;
	const queryGroups = expandedTokenGroups(query, options.useSynonyms !== false);
	const results: RecallResult[] = [];
	for (const result of fused) {
		if (results.length >= topK) break;
		if (!matchesRecallFilters(result, options)) continue;
		const mapped: RecallResult = {
			...result,
			score: round4((result.combined_score ?? 0) / POLYPHONIC_MAX_COMBINED_SCORE),
		};
		// Rows reached only through the graph/fact/temporal/vector voices are hydrated in full.
		if (typeof mapped.truncated !== "boolean") {
			const preview = clipToQueryGroups(mapped.content, previewChars, queryGroups);
			mapped.content = preview.content;
			mapped.truncated = preview.truncated;
			mapped.full_length = preview.fullLength;
		}
		results.push(mapped);
	}
	return results;
}

/**
 * The polyphonic voices only enforce session/channel visibility; apply the remaining
 * linear-recall filters to the rows they contribute. Fact rows come from the linear
 * ranking and already passed them.
 */
function matchesRecallFilters(result: OrchestratedRecallResult, options: RecallOptionsInternal): boolean {
	if (result.tier_label === "fact") return true;
	if (options.includeWorking === false && result.tier_label === "working") return false;
	const timestamp = result.timestamp ?? "";
	if (options.fromDate && timestamp < `${options.fromDate}T00:00:00`) return false;
	if (options.toDate && timestamp > `${options.toDate}T23:59:59`) return false;
	const required: ReadonlyArray<readonly [unknown, string | null | undefined]> = [
		[result.source, options.source],
		[result.source, options.topic],
		[result.veracity, options.veracity],
		[result.memory_type, options.memoryType],
		[result.author_id, options.authorId],
		[result.author_type, options.authorType],
	];
	return required.every(([actual, wanted]) => !wanted || actual === wanted);
}

/** Changes whenever any connection commits to the database or this connection changes a row. */
function databaseWriteToken(beam: BeamMemoryState): string {
	const version = beam.db.query("PRAGMA data_version").get() as { data_version: number };
	const changes = beam.db.query("SELECT total_changes() AS changes").get() as { changes: number };
	return `${version.data_version}:${changes.changes}`;
}

/**
 * Bump recall counts for results served while the cache is valid against `validToken`,
 * without letting that write invalidate the cache. The stored token only advances past
 * our own UPDATE when nothing else changed: no commit from another connection before it
 * (token still `validToken`) or during it (`data_version` unchanged), so the only
 * `total_changes` delta is ours. Otherwise the stored token stays stale and the next
 * lookup drops the cache. `null` means the cache is already known to be stale.
 */
function countRecallsKeepingCache(
	beam: BeamMemoryState,
	results: readonly RecallResult[],
	options: RecallOptionsInternal,
	validToken: string | null,
): void {
	const before = validToken === null ? null : databaseWriteToken(beam);
	updateRecallCounts(beam, results, options);
	if (before === null || before !== validToken) return;
	const after = databaseWriteToken(beam);
	if (after.split(":")[0] === before.split(":")[0]) beam.caches.queryCacheToken = after;
}

/**
 * Cache scope for one `recallEnhanced` call: every input except the query text, so
 * no cache tier can serve a ranking computed for a different limit, filter,
 * visibility channel, anchor time, bank or ranking mode.
 */
function enhancedRecallCacheScope(
	beam: BeamMemoryState,
	topK: number,
	options: RecallEnhancedOptions & RecallOptionsInternal,
	polyphonic: boolean,
): string {
	const scope: Record<string, unknown> = {
		bank: beam.dbPath ?? null,
		sessionId: beam.sessionId,
		polyphonic,
		topK,
		denseMinCosine: effectiveDenseMinCosine(currentEmbeddingModel()),
	};
	const record = options as Record<string, unknown>;
	for (const key of Object.keys(record).sort()) {
		const value = record[key];
		if (key === "useCache" || key === "queryEmbedding" || value === undefined) continue;
		scope[key] = value instanceof Date ? value.toISOString() : value;
	}
	// A caller-supplied embedding changes the ranking; a derived one is a function of the query.
	if (options.queryEmbedding === null) scope.queryEmbedding = null;
	else if (options.queryEmbedding !== undefined) {
		scope.queryEmbedding = Bun.hash(JSON.stringify(options.queryEmbedding)).toString(36);
	}
	return JSON.stringify(scope);
}

function factRecallLimit(topK: number): number {
	const requested = Math.max(0, Math.floor(topK));
	if (requested === 0) return 0;
	return Math.min(requested, Math.max(3, Math.ceil(requested / 2)));
}

function sandwichOrder(results: readonly RecallResult[]): {
	high: RecallResult[];
	medium: RecallResult[];
	closing: RecallResult[];
} {
	const scored = [...results].sort((left, right) => (right.score ?? 0) - (left.score ?? 0));
	const highLimit = scored.length > 0 && scored.length < 4 ? 1 : 3;
	const high = scored.slice(0, highLimit);
	const medium = scored.slice(high.length, high.length + 5);
	const closing = scored.slice(high.length + medium.length, high.length + medium.length + 3);
	return { high, medium, closing };
}
function factSearchableText(subject: string, predicate: string, object: string): string {
	const objectText = object.trim();
	if (objectText.length === 0) return `${subject} ${predicate}`.trim();
	const structuralParts = [subject, predicate].filter(part => {
		const token = part.trim().toLowerCase();
		return token.length > 0 && FLAT_FACT_SEARCH_NOISE[token] !== true;
	});
	return [...structuralParts, objectText].join(" ").trim();
}

function factLine(result: RecallResult): string {
	const content = clipRecallContent(result.content.trim(), 200).content;
	const ts = typeof result.timestamp === "string" && result.timestamp.length > 0 ? result.timestamp.slice(0, 10) : "?";
	const source = result.source ?? "unknown";
	const score = result.score ?? result.importance ?? 0;
	return `${typeof result.cueloRecallKindPrefix === "string" ? result.cueloRecallKindPrefix : ""}${content} (${ts}, ${source}, c:${score.toFixed(1)})`;
}

export function formatContext(beam: BeamMemoryState, results: readonly RecallResult[], format = "bullet"): string {
	void beam;
	const sandwich = sandwichOrder(results);
	if (format === "json") {
		return JSON.stringify(
			{
				top_facts: sandwich.high.map(factLine),
				supporting_context: sandwich.medium.map(factLine),
				recent_memories: sandwich.closing.map(factLine),
				total_memories: sandwich.high.length + sandwich.medium.length + sandwich.closing.length,
			},
			null,
			2,
		);
	}
	const lines = ["## Top Facts"];
	for (const result of sandwich.high) lines.push(`- ${factLine(result)}`);
	if (sandwich.medium.length > 0) {
		lines.push("", "## Supporting Context");
		for (const result of sandwich.medium) lines.push(`- ${factLine(result)}`);
	}
	if (sandwich.closing.length > 0) {
		lines.push("", "## Recent Signals");
		for (const result of sandwich.closing) lines.push(`- ${factLine(result)}`);
	}
	lines.push(`\n_(${sandwich.high.length + sandwich.medium.length + sandwich.closing.length} memories retrieved)_`);
	return lines.join("\n");
}

export function factRecall(beam: BeamMemoryState, query: string, topK = 30): FactRecallResult[] {
	if (topK <= 0 || !tableExists(beam, "facts")) return [];
	let matched: Row[] = [];
	if (tableExists(beam, "fts_facts")) {
		try {
			const visibility = factVisibilityWhere(beam, "facts");
			matched = queryAll(
				beam,
				`SELECT fts_facts.rowid, fts_facts.rank
				 FROM fts_facts
				 JOIN facts ON facts.rowid = fts_facts.rowid
				 WHERE fts_facts MATCH ? AND ${visibility.where}
				 ORDER BY fts_facts.rank, fts_facts.rowid
				 LIMIT ?`,
				[ftsQuery(query), ...visibility.params, topK * 3],
			);
		} catch {
			matched = [];
		}
	}
	if (matched.length === 0) {
		const seen = new Set<number>();
		for (const token of expandedTokens(query).slice(0, 6)) {
			const visibility = factVisibilityWhere(beam, "");
			const rows = queryAll(
				beam,
				`SELECT rowid
				 FROM facts
				 WHERE (subject LIKE ? OR predicate LIKE ? OR object LIKE ?) AND ${visibility.where}
				 LIMIT ?`,
				[`%${token}%`, `%${token}%`, `%${token}%`, ...visibility.params, topK],
			);
			for (const row of rows) {
				const rowid = asNumber(row.rowid);
				if (rowid > 0 && !seen.has(rowid)) {
					seen.add(rowid);
					matched.push({ rowid, rank: 0 });
				}
			}
		}
	}
	if (matched.length === 0) return [];
	const rowids = matched.map(row => asNumber(row.rowid)).filter(rowid => rowid > 0);
	if (rowids.length === 0) return [];
	const visibility = factVisibilityWhere(beam, "");
	const ranks = normalizeRanks(matched, "rowid");
	const rows = queryAll(
		beam,
		// HANSE: fact origin id
		`SELECT rowid, fact_id, subject, predicate, object, timestamp, confidence, source_msg_id
		 FROM facts
		 WHERE rowid IN (${placeholders(rowids.length)}) AND ${visibility.where}
		 ORDER BY confidence DESC
		 LIMIT ?`,
		[...rowids, ...visibility.params, rowids.length],
	);
	return rows
		.map(row => {
			const subject = asString(row.subject);
			const predicate = asString(row.predicate);
			const object = asString(row.object);
			const confidence = asNumber(row.confidence, 0.5);
			const content = object.length > 0 ? object : `${subject} ${predicate}`.trim();
			const searchable = factSearchableText(subject, predicate, object);
			const queryGroups = factExpandedTokenGroups(query, searchable);
			const lexical = lexicalGroupRelevance(queryGroups, searchable);
			const rank = ranks.get(asNumber(row.rowid)) ?? 0;
			const result: FactRecallResult = {
				id: asString(row.fact_id),
				content,
				score: round4(lexical * (0.7 + confidence * 0.2 + rank * 0.1)),
				fact_id: asString(row.fact_id),
				source_memory_id: asNullableString(row.source_msg_id),
				subject,
				predicate,
				timestamp: asNullableString(row.timestamp),
				tier_label: "fact",
				tier: "fact",
				source: "facts",
				keyword_score: round4(lexical),
				fts_score: round4(rank),
				importance_score: round4(confidence),
				explanation: `fact keyword=${round4(lexical)}`,
				voice_scores: {
					keyword: round4(lexical),
					fts: round4(rank),
					importance: round4(confidence),
				},
			};
			return result;
		})
		.filter(result => (result.score ?? 0) > 0)
		.sort((left, right) => (right.score ?? 0) - (left.score ?? 0))
		.slice(0, topK);
}
