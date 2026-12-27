import { instrumentedCompleteSimple, resolveTelemetry } from "@oh-my-pi/pi-agent-core";
import { resolvedApiKeyBearer, seedApiKeyResolver } from "@oh-my-pi/pi-ai/auth-retry";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { sendsImageInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import {
	type Api,
	type AssistantMessage,
	type AudioContent,
	completeSimple,
	type ImageContent,
	type Model,
	type Usage,
} from "@oh-my-pi/pi-ai";
import { prompt } from "@oh-my-pi/pi-utils";
import { extractTextContent } from "../commit/utils";
import { cfgOffline } from "../config/auxiliary-model-policy";
import {
	expandRoleAlias,
	extractExplicitThinkingSelector,
	getModelMatchPreferences,
	resolveModelFromString,
	resolveRoleChain,
} from "../config/model-resolver";
import imageQuestionSystemPromptTemplate from "../prompts/tools/image-question-system.md" with { type: "text" };
import { journalCompletion } from "../session/model-usage-journal";
import { concreteThinkingLevel, resolveThinkingLevelForModel, toReasoningEffort } from "../thinking/levels";
import type { ToolSession } from "../tools";
import { ToolError } from "../tools/tool-errors";
import type { LoadedImageInput } from "./image-loading";

import { cfgImagesBlockImages } from "../modes/settings";
import { cfgImagesQuestionRouting, cfgImagesQuestionTimeoutMs } from "../tools/settings";
import { cfgRetryFallbackChains } from "../session/settings";

/** Model selected to read media for the session. */
export interface ResolvedMediaModel {
	model: Model<Api>;
	selectedPattern: string | undefined;
	/** CUELO: further `?ocr=` candidates asked in order when this model fails (none for `?q=`). */
	fallbacks?: ResolvedMediaModel[];
}

/** Text and accounting returned by one explicit image question. */
export interface ImageQuestionResult {
	text: string;
	model: string;
	usage: Usage;
}

/** One kind of media request: which models can take it, and the words its errors use. */
export interface MediaRequestKind {
	accepts: (model: Model<Api>) => boolean;
	/** What the request is, capitalized: `Image question`. */
	label: string;
	input: "image" | "audio";
	/** Adjective for a model that can take it. */
	capable: string;
	/** What gives the user such a model. */
	remedy: string;
	/** Use only the active model or one the user configured, never another that happens to be available. */
	declaredOnly?: boolean;
}

const IMAGE_QUESTION: MediaRequestKind = {
	accepts: sendsImageInputOnWire,
	label: "Image question",
	input: "image",
	capable: "vision-capable",
	remedy: "Configure a vision-capable model for modelRoles.vision.",
};

/** Resolve the vision model used by `read <image>?q=<question>`; `ocr` marks an `?ocr=` question. */
export function resolveImageQuestionModel(session: ToolSession, ocr = false): ResolvedMediaModel {
	return resolveMediaModel(session, IMAGE_QUESTION, ocr);
}

/**
 * CUELO: `read` tags an `?ocr=` question with this prefix so the question kind travels as one string down to the image
 * call. `#loadImageContent` strips it before the question reaches the model.
 */
export const OCR_QUESTION_MARK = "\u0000ocr:";

/**
 * Resolve the model a media request goes to. Offline mode (`models.offline`)
 * keeps every candidate on the active model's provider;
 * `images.questionRouting: active` allows only the active model. A `declaredOnly`
 * kind goes to the active model, else to one set in `modelRoles` or
 * `retry.fallbackChains` for the vision or default role.
 * CUELO: `ocr` (an `?ocr=` question) tries `modelRoles.ocr` first and falls back to the `?q=` order when that role is
 * unset, unavailable or cannot take images.
 */
export function resolveMediaModel(session: ToolSession, kind: MediaRequestKind, ocr = false): ResolvedMediaModel {
	const { accepts, input } = kind;
	const requests = `${kind.label.toLowerCase()}s`;
	const activeModelPattern = session.getActiveModelString?.() ?? session.getModelString?.();
	if (cfgImagesQuestionRouting.get(session.settings) === "active") {
		const active = session.getActiveModel?.();
		if (!active) {
			throw new ToolError(
				`${kind.label}s are limited to the active model (images.questionRouting=active), and it could not be resolved.`,
			);
		}
		if (!accepts(active)) {
			throw new ToolError(
				`Active model ${active.provider}/${active.id} does not support ${input} input, and images.questionRouting=active keeps ${requests} on the active model.`,
			);
		}
		return { model: active, selectedPattern: activeModelPattern };
	}

	const modelRegistry = session.modelRegistry;
	if (!modelRegistry) {
		throw new ToolError(`Model registry is unavailable for ${requests}.`);
	}

	// Offline mode reads only the active provider's catalog; an empty one reaches the offline error below.
	const offline = cfgOffline.get(session.settings);
	const offlineProvider = offline ? session.getActiveModel?.()?.provider : undefined;
	let availableModels: Model<Api>[] = [];
	if (!offline) {
		availableModels = modelRegistry.getAvailable();
		if (availableModels.length === 0) {
			throw new ToolError(`No models available for ${requests}.`);
		}
	} else if (offlineProvider) {
		availableModels = modelRegistry.getAvailableForProviders(new Set([offlineProvider]));
	}

	if (kind.declaredOnly) {
		const active = session.getActiveModel?.();
		if (active && accepts(active)) return { model: active, selectedPattern: activeModelPattern };
		for (const role of ["vision", "default"]) {
			const declared = resolveRoleChain(role, session.settings, availableModels).find(
				candidate => candidate.explicit && accepts(candidate.model),
			);
			if (!declared) continue;
			const { model, thinkingLevel } = declared;
			return {
				model,
				selectedPattern: thinkingLevel && `${model.provider}/${model.id}:${thinkingLevel}`,
			};
		}
		const limit = offline ? " Offline mode (models.offline) allows only the active model's provider." : "";
		throw new ToolError(
			`The active model does not support ${input} input, and no model configured for the vision or default role does. ${kind.remedy}${limit}`,
		);
	}

	const matchPreferences = getModelMatchPreferences(session.settings);
	const resolvePattern = (pattern: string | undefined): Model<Api> | undefined => {
		if (!pattern) return undefined;
		const expanded = expandRoleAlias(pattern, session.settings);
		return resolveModelFromString(expanded, availableModels, matchPreferences);
	};

	const pinnedOcrFallback = ocr && session.settings.getModelRole("ocrFallback");
	if (pinnedOcrFallback) {
		const candidates: ResolvedMediaModel[] = [];
		for (const pattern of ["@ocr", "@ocrFallback"]) {
			const selector = session.settings.getModelRole(pattern.slice(1));
			if (!selector) continue;
			const model = availableModels.find(m => selector === m.provider + "/" + m.id || selector.replace(/:(off|minimal|low|medium|high|xhigh|max|auto)$/, "") === m.provider + "/" + m.id);
			if (model && sendsImageInputOnWire(model) && !candidates.some(c => c.model === model)) candidates.push({ model, selectedPattern: pattern });
		}
		const [first, ...fallbacks] = candidates;
		if (!first) throw new ToolError("Neither configured OCR model is available for images.");
		return { ...first, fallbacks };
	}
	let model: Model<Api> | undefined;
	let selectedPattern: string | undefined;
	// CUELO: `?ocr=` asks the OCR role, then `retry.fallbackChains.ocr` in order; unset or unusable entries fall through to
	// the `?q=` order.
	const ocrChain = ocr ? cfgRetryFallbackChains.get(session.settings).ocr : undefined;
	const ocrPatterns = ocr ? ["@ocr", ...(Array.isArray(ocrChain) ? ocrChain : [])] : [];
	for (const pattern of [...ocrPatterns, "@vision", "@default", activeModelPattern]) {
		const resolved = resolvePattern(pattern);
		if (resolved && accepts(resolved)) {
			model = resolved;
			selectedPattern = pattern;
			break;
		}
	}

	const activeProvider = resolvePattern(activeModelPattern)?.provider;
	model ??= availableModels.find(candidate => candidate.provider === activeProvider && accepts(candidate));
	model ??= availableModels.find(accepts);
	if (!model && offline) {
		throw new ToolError(
			offlineProvider
				? `Offline mode (models.offline) keeps ${requests} on the active model's provider (${offlineProvider}), which has no ${input}-capable model.`
				: `Offline mode (models.offline) keeps ${requests} on the active model's provider, and there is no active model.`,
		);
	}
	if (!model) {
		const unable = resolvePattern("@vision") ?? resolvePattern("@default") ?? resolvePattern(activeModelPattern);
		if (!unable) throw new ToolError(`Unable to resolve a model for ${requests}.`);
		throw new ToolError(
			`Resolved model ${unable.provider}/${unable.id} does not support ${input} input. ${kind.remedy}`,
		);
	}

	// CUELO: an `?ocr=` question keeps the other usable OCR candidates, then the `?q=` model, as fallbacks asked in order
	// when the chosen model fails (askImageQuestion). `?q=` has none.
	const fallbacks: ResolvedMediaModel[] = [];
	if (ocr) {
		const seen = new Set([`${model.provider}/${model.id}`]);
		for (const pattern of [...ocrPatterns, "@vision"]) {
			const candidate = resolvePattern(pattern);
			if (!candidate || !sendsImageInputOnWire(candidate)) continue;
			const key = `${candidate.provider}/${candidate.id}`;
			if (seen.has(key)) continue;
			seen.add(key);
			fallbacks.push({ model: candidate, selectedPattern: pattern });
		}
	}
	return { model, selectedPattern, fallbacks };
}

/**
 * Ask the resolved vision model a question about an already-loaded image. CUELO: when that model fails and
 * `resolved.fallbacks` (an `?ocr=` question) holds more candidates, the next one is asked and the answer names the models
 * that failed. A caller abort is never retried.
 */
export async function askImageQuestion(
	session: ToolSession,
	resolved: ResolvedMediaModel,
	image: LoadedImageInput,
	question: string,
	signal: AbortSignal | undefined,
	completeImpl: typeof completeSimple = completeSimple,
): Promise<ImageQuestionResult> {
	const attempts = [resolved, ...(resolved.fallbacks ?? [])];
	const failures: string[] = [];
	for (const [index, attempt] of attempts.entries()) {
		try {
			const answer = await askImageQuestionOnce(session, attempt, image, question, signal, completeImpl);
			if (failures.length === 0) return answer;
			return { ...answer, text: `[OCR fallback: ${failures.join("; ")}; answered by ${answer.model}]\n${answer.text}` };
		} catch (error) {
			if (signal?.aborted) throw error;
			// Provider errors can span lines; the notice above the answer stays one line.
			const reason = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ");
			// Only operational OCR failures may forward an image to an explicit alternate provider, and a refusal never does.
			const status = error instanceof ToolError ? error.context?.providerStatus : undefined;
			const operational = typeof status === "number"
				? status === 408 || status === 429 || status >= 500
				: /^(?:No API key available for |Image question timed out after |(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN):|fetch failed$|Failed to fetch$)/i.test(reason);
			// Providers also report a content refusal as a 400, so the classified verdict counts beside the status.
			const refused =
				status === 403 ||
				status === 451 ||
				(error instanceof ToolError && error.context?.contentRefused === true) ||
				AIError.is(AIError.classify(error), AIError.Flag.ContentBlocked) ||
				/\bcontent[ _-]?policy|\bpolicy[ _-](?:refusal|violation)/i.test(reason);
			if (refused || (session.settings.getModelRole("ocrFallback") && !operational)) throw error;
			failures.push(`${attempt.model.provider}/${attempt.model.id} failed (${reason.slice(0, 200)})`);
			if (index < attempts.length - 1) continue;
			if (failures.length === 1) throw error;
			throw new ToolError(`Every OCR candidate failed: ${failures.join("; ")}`);
		}
	}
	throw new ToolError("Image question has no model to ask.");
}

/** One image question against one model; see {@link askImageQuestion}. */
async function askImageQuestionOnce(
	session: ToolSession,
	resolved: ResolvedMediaModel,
	image: LoadedImageInput,
	question: string,
	signal: AbortSignal | undefined,
	completeImpl: typeof completeSimple = completeSimple,
): Promise<ImageQuestionResult> {
	if (cfgImagesBlockImages.get(session.settings)) {
		throw new ToolError(
			"Image submission is disabled by settings (images.blockImages=true). Disable it to ask about images.",
		);
	}

	const response = await completeMediaRequest(
		session,
		resolved,
		{
			kind: IMAGE_QUESTION,
			media: { type: "image", data: image.data, mimeType: image.mimeType },
			systemPrompt: prompt.render(imageQuestionSystemPromptTemplate),
			question,
			journal: { purpose: "image-question", prompt: question },
			oneshotKind: "image_question",
		},
		signal,
		completeImpl,
	);

	const text = extractTextContent(response);
	if (!text) {
		throw new ToolError("Vision model returned no text output.");
	}

	return {
		text,
		model: `${resolved.model.provider}/${resolved.model.id}`,
		usage: response.usage,
	};
}

/** Send one media block and a question to the resolved model, under the session's cost cap and usage journal. */
export async function completeMediaRequest(
	session: ToolSession,
	{ model, selectedPattern }: ResolvedMediaModel,
	request: {
		kind: MediaRequestKind;
		media: ImageContent | AudioContent;
		systemPrompt: string;
		question: string;
		/** `prompt` is the caller's own text; a static prompt is named by `purpose` alone. */
		journal: { purpose: string; prompt?: string };
		oneshotKind: string;
	},
	signal: AbortSignal | undefined,
	completeImpl: typeof completeSimple,
): Promise<AssistantMessage> {
	const { label, capable } = request.kind;
	const useSessionKey = cfgImagesQuestionRouting.get(session.settings) === "active" && session.getApiKey;
	if (!useSessionKey && !session.modelRegistry) {
		throw new ToolError(`Model registry is unavailable for ${label.toLowerCase()}s.`);
	}
	const apiKey = useSessionKey
		? await useSessionKey(model)
		: session.modelRegistry?.resolver(model, session.getSessionId?.() ?? undefined);
	const initialKey =
		typeof apiKey === "function" ? await apiKey({ lastChance: false, error: undefined, signal }) : apiKey;
	if (!resolvedApiKeyBearer(initialKey)) {
		throw new ToolError(
			`No API key available for ${model.provider}/${model.id}. Configure credentials for this provider or choose another ${capable} model.`,
		);
	}

	const telemetry = resolveTelemetry(session.getTelemetry?.(), session.getSessionId?.() ?? undefined);
	const timeoutMs = cfgImagesQuestionTimeoutMs.get(session.settings);
	const hasTimeout = typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0;
	const timeoutSignal = hasTimeout ? AbortSignal.timeout(timeoutMs) : undefined;
	const effectiveSignal = timeoutSignal ? (signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal) : signal;
	const timedOut = (): boolean => Boolean(timeoutSignal?.aborted) && !signal?.aborted;
	const formatTimeoutMessage = (): string => {
		const seconds = timeoutMs % 1000 === 0 ? `${timeoutMs / 1000}` : (timeoutMs / 1000).toFixed(1);
		return `${label} timed out after ${seconds}s. Increase images.questionTimeoutMs (currently ${timeoutMs}ms; 0 disables) or check the ${model.provider} provider.`;
	};

	const configuredThinking = concreteThinkingLevel(
		extractExplicitThinkingSelector(selectedPattern, session.settings, {
			isLiteralModelId: (provider, id) =>
				provider !== undefined
					? model.provider === provider && model.id === id
					: model.id.toLowerCase() === id.toLowerCase(),
		}),
	);
	const reasoning = toReasoningEffort(resolveThinkingLevelForModel(model, configuredThinking));

	session.costGate?.admit();
	const journal = journalCompletion(session.sessionManager, { purpose: request.journal.purpose });
	let response: AssistantMessage;
	try {
		response = await instrumentedCompleteSimple(
			model,
			{
				systemPrompt: [request.systemPrompt],
				messages: [
					{
						role: "user",
						content: [request.media, { type: "text", text: request.question }],
						timestamp: Date.now(),
					},
				],
			},
			{
				apiKey: typeof apiKey === "function" ? seedApiKeyResolver(initialKey, apiKey) : apiKey,
				signal: effectiveSignal,
				reasoning,
			},
			{ telemetry, oneshotKind: request.oneshotKind, completeImpl },
		);
		session.costGate?.record(response.usage.cost.total);
		journal?.(response, request.journal.prompt);
	} catch (error) {
		if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
			if (timedOut()) throw new ToolError(formatTimeoutMessage());
		}
		throw error;
	}

	if (response.stopReason === "error") {
		const stopType = response.stopDetails?.type;
		throw new ToolError(response.errorMessage ?? `${label} request failed.`, {
			providerStatus: response.errorStatus,
			contentRefused: stopType === "refusal" || stopType === "sensitive",
		});
	}
	if (response.stopReason === "aborted") {
		if (timedOut()) throw new ToolError(formatTimeoutMessage());
		throw new ToolError(`${label} request aborted.`);
	}
	return response;
}
