/**
 * Model-facing `<task-result>` envelope for a settled subagent run.
 *
 * Rendered by the task tool for spawn results and by the IRC wake-turn relay
 * when a woken subagent re-yields, so a parent reads the same shape (status,
 * preview, `agent://` pointer) regardless of which path delivered it.
 */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { prompt } from "@oh-my-pi/pi-utils";
import taskSummaryTemplate from "../prompts/tools/task-summary.md" with { type: "text" };
import { AgentRegistry, isResumable } from "../registry/agent-registry";
import { ASYNC_INLINE_RESULT_MAX_CHARS } from "../session/async-job-delivery";
import { escapeHarnessTags } from "../session/harness-tags";
import { formatBytes, formatDuration } from "@oh-my-pi/pi-utils";
import type { SingleResult } from "./task-details";

/**
 * Largest output inlined whole. A cut output costs the parent a
 * `read agent://<id>` turn plus the preview it then holds twice, which parents
 * pay for most outputs past ~8k chars. A background task result arrives as an
 * async follow-up, which cuts anything over {@link ASYNC_INLINE_RESULT_MAX_CHARS};
 * an envelope whose `<error>` or `<merge-summary>` would push it over falls back
 * to the preview instead.
 */
export const INLINE_OUTPUT_CHARS = ASYNC_INLINE_RESULT_MAX_CHARS - 500;
/** Head shown for an output over {@link INLINE_OUTPUT_CHARS}, with a pointer to `agent://<id>`. */
const PREVIEW_CHARS = 5000;

/**
 * Preview text for a child result. Falls back to "(no output)" — annotated
 * with the request count when the child actually did work, so the parent can
 * tell a no-op child from one that burned requests before being cancelled.
 */
export function formatResultOutputFallback(result: Pick<SingleResult, "output" | "stderr" | "requests">): string {
	const base = result.output.trim() || result.stderr.trim();
	if (base) return base;
	return result.requests > 0 ? `(no output) after ${result.requests} req` : "(no output)";
}

/**
 * Head of `output` that fits the inline budget. Prefers a line boundary so a
 * markdown preview does not end mid-row, but falls back to a hard cut when the
 * only boundary is near the start (pretty-printed JSON whose second line is
 * one huge string would otherwise preview as a lone `{`).
 */
function previewHead(output: string): string {
	const slice = output.slice(0, PREVIEW_CHARS);
	const lastNewline = slice.lastIndexOf("\n");
	return lastNewline >= PREVIEW_CHARS / 2 ? slice.slice(0, lastNewline) : slice;
}

/** Render the `<task-result>` envelope for a settled run. */
export function formatTaskResultSummary(
	result: SingleResult,
	options: { totalDurationMs: number; mergeSummary?: string },
): string {
	const status = result.aborted
		? "cancelled"
		: result.exitCode === 0 && result.error
			? "merge failed"
			: result.exitCode === 0
				? "completed"
				: `failed (exit ${result.exitCode})`;
	const output = formatResultOutputFallback(result);
	// The preview prefers `output` over `stderr`, so a run that failed after
	// streaming prose (provider stream error, missing yield) would otherwise
	// show only the half-written text and no reason. Aborts carry their own
	// <abort-reason>; an empty output already previews the error itself.
	const error = result.exitCode !== 0 && !result.aborted && result.output.trim().length > 0 ? result.error : undefined;
	const outputCharCount = result.outputMeta?.charCount ?? output.length;
	// A stopped agent stays messageable; tell the parent so it can resume via
	// irc instead of redoing the work. Isolated runs are parked without a
	// reviver (their worktree is gone), so they must not read as resumable.
	const resumable = result.aborted && !result.isolated && isResumable(AgentRegistry.global().get(result.id));
	const render = (truncated: boolean): string =>
		prompt.render(taskSummaryTemplate, {
			agentName: result.agent,
			id: result.id,
			status,
			model: result.resolvedModel,
			fallback: result.resolvedModelIsFallback === true,
			duration: formatDuration(options.totalDurationMs),
			abortReason: result.aborted ? escapeHarnessTags(result.abortReason ?? "") || undefined : undefined,
			error: error === undefined ? undefined : escapeHarnessTags(error),
			resumable,
			preview: escapeHarnessTags(truncated ? previewHead(output) : output),
			truncated,
			meta: result.outputMeta
				? {
						lineCount: result.outputMeta.lineCount,
						charSize: formatBytes(result.outputMeta.charCount),
					}
				: undefined,
			mergeSummary: options.mergeSummary === undefined ? "" : escapeHarnessTags(options.mergeSummary),
			handedOffJobs: result.handedOffJobs?.map(job => ({
				...job,
				label: escapeHarnessTags(job.label),
				deadline: job.deadlineAt !== undefined ? new Date(job.deadlineAt).toISOString() : undefined,
			})),
		});
	if (result.outputPath === undefined) return render(false);
	if (outputCharCount > INLINE_OUTPUT_CHARS) return render(true);
	const whole = render(false);
	return whole.length > ASYNC_INLINE_RESULT_MAX_CHARS && outputCharCount > PREVIEW_CHARS ? render(true) : whole;
}

// CUELO: summary-first task delivery with protected evidence and findings.
const DELIVERY_ORIGINAL_MAX_BYTES = 2 * 1024 * 1024;
const DELIVERY_SUMMARY_CHARS = 600;
const DELIVERY_PROTECTED_KEY = /status|state|verdict|outcome|decision|resolution|success|^ok$|^result$|passed|complet(?:e|ion)|verifi(?:ed|cation)|finding|issue|problem|concern|obstacle|block|unresolved|remaining|pending|incomplete|limit|error|fail|risk|review|evidence|proof|locator|path|file|artifact|attach|modified|changed|director(?:y|ies)|revision|command/i;
const DELIVERY_CAUTION_TEXT = /[?]|\breview[_ -]?ids?\b|\bR\d+[-_](?:ADV[-_])?\d+\b|\b(?:findings?|blockers?|blocked|partial|failed|failure|unverified|pending|unresolved|remaining|limitations?|errors?|approval|permission|cannot|credentials?|question|needs?|required|waiting|aborted|timeout|crashed|rejected|missing|unavailable|skipped|not (?:run|executed|verified))\b|\uC9C0\uC801|\uCC28\uB2E8|\uB9C9\uD798|\uBBF8\uAC80\uC99D|\uC2E4\uD328|\uBCF4\uB958|\uC2B9\uC778|\uAD8C\uD55C|\uC624\uB958|\uBB38\uC81C|\uB300\uAE30|\uD544\uC694/iu;
const DELIVERY_LOCATOR_TEXT = /[\/\\]|(?<![\p{L}\p{N}_.-])[\p{L}\p{N}_.-]+\.[\p{L}\p{N}]{1,16}(?![\p{L}\p{N}_])/iu;
const DELIVERY_PROTECTED_TEXT = new RegExp(DELIVERY_CAUTION_TEXT.source + "|" + DELIVERY_LOCATOR_TEXT.source, "iu");

/** Summarize prose only; protected structured values and prose blocks are never clipped. */
export function summarizeTaskDeliveryOutput(output: string, structured?: unknown): string {
	// Small reports already fit the summary budget; do not filter their questions or caveats.
	if (output.length <= 2_000) return output;
	let payload = structured;
	if (payload === undefined) {
		try { payload = JSON.parse(output); } catch { /* Ordinary prose is handled below. */ }
	}
	if (payload !== null && typeof payload === "object") {
		const selected: Record<string, unknown> = {};
		let summary = "";
		const visit = (value: unknown, prefix: string): void => {
			if (typeof value === "string") {
				if (DELIVERY_PROTECTED_TEXT.test(value)) selected[prefix] = value;
				return;
			}
			if (Array.isArray(value)) {
				// Scalar arrays stay arrays: flattening their indices can multiply a raw data payload.
				if (value.every(item => item === null || typeof item !== "object")) {
					if (/(?:^|\.)(?:narrative|prose|body|log|steps)$/i.test(prefix)) {
						const lines: unknown[] = [];
						let budget = DELIVERY_SUMMARY_CHARS;
						let omitted = false;
						for (const item of value) {
							if (typeof item !== "string" || DELIVERY_PROTECTED_TEXT.test(item)) { lines.push(item); continue; }
							const part = item.slice(0, budget);
							budget -= part.length;
							if (part.length < item.length) omitted = true;
							if (part) lines.push(part);
						}
						if (omitted) lines.push("[prose omitted; full original linked below]");
						selected[prefix] = lines;
					} else selected[prefix] = value;
					return;
				}
				value.forEach((item, index) => visit(item, prefix + "[" + index + "]"));
				return;
			}
			if (!value || typeof value !== "object") { selected[prefix] = value; return; }
			for (const [key, item] of Object.entries(value)) {
				const name = prefix ? prefix + "." + key : key;
				if (typeof item === "string" && /summary|behavior|behaviour/i.test(key) && !summary) summary = item.slice(0, DELIVERY_SUMMARY_CHARS);
				// Evidence and proof values stay whole for every status. Do not infer success from
				// arbitrary report field names in order to shorten potentially negative evidence.
				if (DELIVERY_PROTECTED_KEY.test(key) || typeof item === "string" && /validation|tests?|checks?/i.test(key)) selected[name] = item;
				else visit(item, name);
			}
		};
		visit(payload, "");
		if (summary) {
			for (const name of Object.keys(selected)) {
				if (selected[name] === summary && /summary|behavior|behaviour/i.test(name)) return JSON.stringify(selected);
			}
		}
		return (summary || "Structured report; inspect the retained original for other prose.") +
			(Object.keys(selected).length ? "\n" + JSON.stringify(selected) : "");
	}
	const rendered: string[] = [];
	let protectedDepth: number | undefined;
	for (const block of output.split(/\n\s*\n/)) {
		const markdown = /^(#{1,6})\s/.exec(block);
		const level = markdown?.[1]?.length;
		if (level !== undefined && (protectedDepth === undefined || level <= protectedDepth)) {
			protectedDepth = DELIVERY_PROTECTED_TEXT.test(block) ? level : undefined;
		} else if (protectedDepth === undefined && /^(?:[A-Z][A-Za-z /_-]+:|\*\*[^*]+\*\*:?)/.test(block) && DELIVERY_PROTECTED_TEXT.test(block)) {
			// A label/bold heading opens protection but never closes a containing markdown section.
			protectedDepth = 7;
		}
		rendered.push(protectedDepth !== undefined || block.length <= DELIVERY_SUMMARY_CHARS || DELIVERY_PROTECTED_TEXT.test(block)
			? block : block.slice(0, DELIVERY_SUMMARY_CHARS));
	}
	return rendered.join("\n\n");
}

/** Async-only: keep sync results unchanged and fall back if the full report is not retained. */
export function formatTaskDeliverySummary(
	result: SingleResult,
	options: { totalDurationMs: number; mergeSummary?: string },
): string {
	const fallback = (): string => formatTaskResultSummary(result, options);
	if (!result.outputPath) return fallback();
	let original: string;
	let fd: number | undefined;
	try {
		fd = openSync(result.outputPath, "r");
		const size = fstatSync(fd).size;
		if (size > DELIVERY_ORIGINAL_MAX_BYTES) return fallback();
		const buffer = Buffer.alloc(size + 1);
		let count = 0;
		while (count < buffer.length) {
			const read = readSync(fd, buffer, count, buffer.length - count, count);
			if (!read) break;
			count += read;
		}
		// A growing/replaced artifact is not the settled original that was measured.
		if (count !== size) return fallback();
		original = buffer.subarray(0, count).toString("utf8");
		if (!original.trim() || result.outputMeta && original.length !== result.outputMeta.charCount) return fallback();
	} catch {
		return fallback();
	} finally {
		if (fd !== undefined) {
			try { closeSync(fd); } catch { return fallback(); }
		}
	}
	const data = result.structuredOutput?.data;
	const summary = summarizeTaskDeliveryOutput(original, data);
	const linked = summary + "\n\nFull original: agent://" + result.id + "\nOutput path: " + result.outputPath;
	// All protected values have already been selected from the original. Do not apply the head preview again.
	return formatTaskResultSummary({ ...result, output: linked, outputPath: undefined }, options);
}
