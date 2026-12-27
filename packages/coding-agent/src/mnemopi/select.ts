// HANSE: listwise memory selection
/**
 * Listwise memory selection (`mnemopi.recallRelevance: select`). Embedding similarity alone misses a memory that
 * words the matter differently and lets in ones that only share a product name. Two small requests to the judge
 * role fix both: the first guesses what a useful memory would say, and those guesses are searched next to the
 * request itself; the second reads the merged candidates' openings and keeps the relevant ones.
 *
 * Every failure throws or yields nothing, and the caller then ranks as if selection were off.
 */
import type { RecallResult } from "@oh-my-pi/pi-mnemopi";
import guessPrompt from "../prompts/system/memory-guess.md" with { type: "text" };
import pickPrompt from "../prompts/system/memory-pick.md" with { type: "text" };

/** One small completion: static instructions, then the text that changes. */
export type SelectionRequest = (
	request: { step: "guess" | "pick"; systemPrompt: string; prompt: string; maxTokens: number },
	signal: AbortSignal,
) => Promise<string>;

/** Longest request text sent; a pasted log adds cost, not meaning. */
const QUERY_CHARS = 3_000;
const MAX_GUESSES = 4;
const MAX_PICKS = 6;
/** Candidates one bank returns per view, and the merged list the second request reads. */
export const POOL_SIZE = 150;
/** Rank offset of reciprocal rank fusion. */
const FUSION_OFFSET = 20;
/** `3, 12`, `[3, 12]` or `[3], [12]`; a list cut off in the middle does not match. */
const PICK_REPLY = /^\s*(?:\d+(?:\s*,\s*\d+)*|\[\s*\d+(?:\s*,\s*\d+)*\s*\]|\[\d+\](?:\s*,\s*\[\d+\])*)\s*\.?\s*$/;

/** Head and tail of a long request: the ask often follows pasted material. */
function boundedQuery(query: string): string {
	if (query.length <= QUERY_CHARS) return query;
	const half = Math.floor(QUERY_CHARS / 2);
	return `${query.slice(0, half)}\n…\n${query.slice(-half)}`;
}

/** Sentences a useful memory might contain, in several readings of `query`. */
export async function guessMemories(query: string, request: SelectionRequest, signal: AbortSignal): Promise<string[]> {
	const reply = await request(
		{ step: "guess", systemPrompt: guessPrompt, prompt: boundedQuery(query), maxTokens: 600 },
		signal,
	);
	return reply
		.split("\n")
		.map(line => line.replace(/^\s*(?:[-*]|\d+[.)])\s*/, "").trim())
		.filter(line => line.length >= 8)
		.slice(0, MAX_GUESSES);
}

function ranksBy(candidates: readonly RecallResult[], score: (candidate: RecallResult) => number): number[] {
	const order = candidates.map((candidate, index) => ({ index, score: score(candidate) }));
	order.sort((a, b) => b.score - a.score);
	const ranks: number[] = [];
	order.forEach(({ index }, rank) => {
		ranks[index] = rank;
	});
	return ranks;
}

function viewScores(candidate: RecallResult): readonly number[] {
	return Array.isArray(candidate.view_scores) ? (candidate.view_scores as number[]) : [];
}

/**
 * Merges the banks' pools into one list, best first: reciprocal rank fusion of the similarity to the request and
 * to the closest guess, and, when the request names a period, of the memories stored in it.
 */
export function fusePools(candidates: readonly RecallResult[], limit = POOL_SIZE): RecallResult[] {
	const closestGuess = (candidate: RecallResult) => Math.max(0, ...viewScores(candidate).slice(1));
	const byRequest = ranksBy(candidates, candidate => viewScores(candidate)[0] ?? 0);
	const byGuess = ranksBy(candidates, closestGuess);
	// A memory outside the named period sorts after every one inside it.
	const byPeriod = candidates.some(candidate => candidate.in_window === true)
		? ranksBy(candidates, candidate => (candidate.in_window === true ? Math.max(0, ...viewScores(candidate)) : -1))
		: undefined;
	const fused = candidates.map((candidate, index) => {
		let score = 1 / (FUSION_OFFSET + 1 + byRequest[index]) + 1 / (FUSION_OFFSET + 1 + byGuess[index]);
		if (byPeriod && candidate.in_window === true) score += 2 / (FUSION_OFFSET + 1 + byPeriod[index]);
		return { candidate, score };
	});
	fused.sort((a, b) => b.score - a.score);
	const seen = new Set<string>();
	const merged: RecallResult[] = [];
	for (const { candidate } of fused) {
		// The same memory can sit in a project bank and the shared one.
		if (seen.has(candidate.id) || seen.has(candidate.content)) continue;
		seen.add(candidate.id).add(candidate.content);
		merged.push(candidate);
		if (merged.length === limit) break;
	}
	return merged;
}

/**
 * The candidates the model keeps, most useful first; empty when it finds none. Throws on a reply that is not just
 * their numbers: a digit inside an apology is no choice.
 */
export async function pickMemories(
	query: string,
	candidates: readonly RecallResult[],
	request: SelectionRequest,
	signal: AbortSignal,
): Promise<RecallResult[]> {
	if (candidates.length === 0) throw new Error("memory selection: no stored memory has a comparable embedding");
	const list = candidates
		.map(
			(candidate, index) =>
				`[${index}] ${(candidate.timestamp ?? "").slice(0, 10)} ${String(candidate.headline ?? "")}`,
		)
		.join("\n");
	const reply = await request(
		{
			step: "pick",
			systemPrompt: pickPrompt,
			prompt: `요청: ${boundedQuery(query)}\n\n기억:\n${list}`,
			maxTokens: 100,
		},
		signal,
	);
	if (/^\s*(?:없음|\[\s*\])[\s.]*$/.test(reply)) return [];
	if (!PICK_REPLY.test(reply)) throw new Error("memory selection: the reply is not a complete list of numbers");
	const numbers = [...new Set(reply.match(/\d+/g)?.map(Number))];
	const picked = numbers.map(index => candidates[index]).filter(candidate => candidate !== undefined);
	if (picked.length === 0) throw new Error("memory selection: the reply names no listed candidate");
	return picked.slice(0, MAX_PICKS);
}
