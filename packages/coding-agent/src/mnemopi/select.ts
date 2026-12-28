// HANSE: listwise memory selection
/**
 * Listwise memory selection (`mnemopi.recallRelevance: select`). Embedding similarity alone misses a memory that
 * words the matter differently and lets in ones that only share a product name. Two small requests to the judge
 * role fix both: the first guesses what a useful memory would say, and those guesses are searched next to the
 * request itself; the second reads the merged candidates' openings and keeps the relevant ones.
 *
 * Every failure throws or yields nothing, and the caller then ranks as if selection were off.
 */
import type { RecallPoolEntry } from "@oh-my-pi/pi-mnemopi";
import guessPrompt from "../prompts/system/memory-guess.md" with { type: "text" };
import pickPrompt from "../prompts/system/memory-pick.md" with { type: "text" };

/** One small completion: static instructions, then the text that changes. `onText` receives the reply so far. */
export type SelectionRequest = (
	request: { step: "guess" | "pick"; systemPrompt: string; prompt: string; maxTokens: number },
	signal: AbortSignal,
	onText?: (text: string) => void,
) => Promise<string>;

/** Longest request text sent; a pasted log adds cost, not meaning. */
const QUERY_CHARS = 3_000;
/**
 * Longest request text embedded. The local encoder takes over a second for a full window and handles one text at a
 * time, so a longer view would hold up the guesses, which carry most of the search.
 */
const VIEW_CHARS = 240;
const MAX_GUESSES = 4;
const MAX_PICKS = 6;
/** Candidates one bank returns per view, and the merged list the second request reads. */
export const POOL_SIZE = 150;
/** Rank offset of reciprocal rank fusion. */
const FUSION_OFFSET = 20;
/** `3, 12`, `[3, 12]` or `[3], [12]`; a list cut off in the middle does not match. */
const PICK_REPLY = /^\s*(?:\d+(?:\s*,\s*\d+)*|\[\s*\d+(?:\s*,\s*\d+)*\s*\]|\[\d+\](?:\s*,\s*\[\d+\])*)\s*\.?\s*$/;

/** Head and tail of a long request: the ask often follows pasted material. */
function headAndTail(query: string, chars: number): string {
	if (query.length <= chars) return query;
	const half = Math.floor(chars / 2);
	return `${query.slice(0, half)}\n…\n${query.slice(-half)}`;
}

/** The part of a request that stands for it in the embedding search. */
export function requestView(query: string): string {
	return headAndTail(query, VIEW_CHARS);
}

function guessLines(reply: string): string[] {
	return reply
		.split("\n")
		.map(line => line.replace(/^\s*(?:[-*]|\d+[.)])\s*/, "").trim())
		.filter(line => line.length >= 8)
		.slice(0, MAX_GUESSES);
}

/**
 * Phrases a useful memory might contain, in several readings of `query`. `onGuess` receives each one as soon as its
 * line is complete, so searching for it can start while the model still writes the next.
 */
export async function guessMemories(
	query: string,
	request: SelectionRequest,
	signal: AbortSignal,
	onGuess?: (guess: string) => void,
): Promise<string[]> {
	// A retry on another model starts the reply over, so lines are told apart by their text, not their position.
	const reported = new Set<string>();
	const reply = await request(
		{ step: "guess", systemPrompt: guessPrompt, prompt: headAndTail(query, QUERY_CHARS), maxTokens: 240 },
		signal,
		onGuess &&
			(text => {
				for (const guess of guessLines(text.slice(0, text.lastIndexOf("\n") + 1))) {
					if (reported.has(guess)) continue;
					reported.add(guess);
					onGuess(guess);
				}
			}),
	);
	return guessLines(reply);
}

function ranksBy(candidates: readonly RecallPoolEntry[], score: (candidate: RecallPoolEntry) => number): number[] {
	const order = candidates.map((candidate, index) => ({ index, score: score(candidate) }));
	order.sort((a, b) => b.score - a.score);
	const ranks: number[] = [];
	order.forEach(({ index }, rank) => {
		ranks[index] = rank;
	});
	return ranks;
}

/**
 * Merges the banks' pools into one list, best first: reciprocal rank fusion of the similarity to the request and
 * to the closest guess, and, when the request names a period, of the memories stored in it.
 */
export function fusePools<T extends RecallPoolEntry>(candidates: readonly T[], limit = POOL_SIZE): T[] {
	const byRequest = ranksBy(candidates, candidate => candidate.view_scores[0] ?? 0);
	const byGuess = ranksBy(candidates, candidate => Math.max(0, ...candidate.view_scores.slice(1)));
	// A memory outside the named period sorts after every one inside it.
	const byPeriod = candidates.some(candidate => candidate.in_window)
		? ranksBy(candidates, candidate => (candidate.in_window ? Math.max(0, ...candidate.view_scores) : -1))
		: undefined;
	const fused = candidates.map((candidate, index) => {
		let score = 1 / (FUSION_OFFSET + 1 + byRequest[index]) + 1 / (FUSION_OFFSET + 1 + byGuess[index]);
		if (byPeriod && candidate.in_window) score += 2 / (FUSION_OFFSET + 1 + byPeriod[index]);
		return { candidate, score };
	});
	fused.sort((a, b) => b.score - a.score);
	const seen = new Set<string>();
	const merged: T[] = [];
	for (const { candidate } of fused) {
		// The same memory can sit in a project bank and the shared one.
		if (seen.has(candidate.id) || seen.has(candidate.content_hash)) continue;
		seen.add(candidate.id).add(candidate.content_hash);
		merged.push(candidate);
		if (merged.length === limit) break;
	}
	return merged;
}

/**
 * The candidates the model keeps, most useful first; empty when it finds none. Throws on a reply that is not just
 * their numbers: a digit inside an apology is no choice.
 */
export async function pickMemories<T extends RecallPoolEntry>(
	query: string,
	candidates: readonly T[],
	request: SelectionRequest,
	signal: AbortSignal,
): Promise<T[]> {
	if (candidates.length === 0) throw new Error("memory selection: no stored memory has a comparable embedding");
	const list = candidates
		.map(({ timestamp, headline }, index) => `[${index}] ${(timestamp ?? "").slice(0, 10)} ${headline}`)
		.join("\n");
	const reply = await request(
		{
			step: "pick",
			systemPrompt: pickPrompt,
			prompt: `요청: ${headAndTail(query, QUERY_CHARS)}\n\n기억:\n${list}`,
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
