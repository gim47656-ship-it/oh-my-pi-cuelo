import { type Agent, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model, ProviderSessionState, ServiceTier, ServiceTierByFamily, ServiceTierFamily } from "@oh-my-pi/pi-ai";
import {
	Effort,
	anthropicForcesFastMode,
	realizesPriorityServiceTier,
	resolveModelServiceTier,
	serviceTierFamily,
	shouldSendServiceTier,
} from "@oh-my-pi/pi-ai";
import {
	clearAnthropicFastModeFallback,
	isAnthropicFastModeFallbackDisabled,
} from "@oh-my-pi/pi-ai/providers/anthropic-state";
import { isFireworksFastModelId } from "@oh-my-pi/pi-catalog/fireworks-model-id";
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedEfforts, minimumSupportedEffort } from "@oh-my-pi/pi-catalog/model-thinking";
import { modelsAreEqual, routedModelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import { logger } from "@oh-my-pi/pi-utils";
import { type AnswerTurnChoice, classifyAnswerTurn, classifyDifficulty } from "../auto-thinking/classifier";
import { cfgOffline } from "../config/auxiliary-model-policy";
import type { ModelRegistry } from "../config/model-registry";
import {
	disabledProviderIds,
	filterAvailableModelsByEnabledPatterns,
	findScopedModelIndex,
	formatModelStringWithRouting,
	getModelMatchPreferences,
	pickDefaultAvailableModel,
	type ResolvedModelRoleValue,
	resolveImplicitDefaultRole,
	resolveModelOverride,
	resolveModelRoleValue,
} from "../config/model-resolver";
import {
	type FastServiceTier,
	MODEL_SPEED_TIERS,
	type ModelSpeed,
	modelSpeedError,
	realizesServiceTierSetting,
	serviceTierSettingToTier,
	supportedModelSpeeds,
} from "../config/service-tier";
import type { Settings } from "../config/settings";
import { containsMagicKeyword } from "./magic-keywords";
import type { ModelRoleLookup } from "../modes/view-model/overlays/model-browser";
import type { MagicKeywordId } from "../modes/magic-keywords";
import {
	AUTO_THINKING,
	automaticThinkingLevel,
	clampAutoThinkingEffort,
	clampThinkingLevelToCeiling,
	canTurnThinkingOff,
	effortCeilingFor,
	modelSupportsEffortCeiling,
	resolveProvisionalAutoLevel,
	resolveThinkingLevelForModel,
	shouldDisableReasoning,
	takesPerMessageEffort,
	type ThinkingLevelCeiling,
	toReasoningEffort,
} from "../thinking/levels";
import { type ConfiguredThinkingLevel } from "../utils/render-utils";
import type { AgentSessionEvent } from "./agent-session-events";
import type { AgentKindModelChange, TemporaryModelOptions } from "./agent-session-handle";
import type { ModelCycleResult, ResolvedRoleModel, RoleModelCycle, RoleModelCycleResult } from "./agent-session-types";
import { formatRoleModelValue, resolveRoleModelFull } from "./role-models";
import { EPHEMERAL_MODEL_CHANGE_ROLE, PREWALK_MODEL_CHANGE_ROLE, TEMPORARY_MODEL_CHANGE_ROLE } from "./session-entries";
import type { SessionManager } from "./session-manager";

import {
	cfgDefaultThinkingLevel,
	cfgProvidersAutoThinkingMaxEffort,
	cfgProvidersAutoThinkingMinEffort,
	cfgProvidersFireworksTier,
	cfgTiers,
} from "./settings";
import { cfgDisabledProviders, cfgEnabledModels } from "../config/model-settings";

/**
 * Raise an auto-resolved effort to `providers.autoThinkingMinEffort`: the lowest
 * supported effort at or above the floor that the auto ceiling
 * (`providers.autoThinkingMaxEffort`) still allows. A level already at the floor,
 * no level, or a ladder without such an effort stays unchanged, so a sparse ladder
 * never snaps up to a tier auto may not pick. The caller's session ceiling still wins.
 */
function raiseToAutoThinkingFloor(model: Model, level: Effort | undefined, settings: Settings, policyFloor?: Effort, policyMax = false): Effort | undefined {
	if (level === undefined) return undefined;
	const floor = policyFloor ?? cfgProvidersAutoThinkingMinEffort.get(settings);
	const floorIndex = THINKING_EFFORTS.findIndex(effort => effort === floor);
	if (THINKING_EFFORTS.indexOf(level) >= floorIndex) return level;
	const ceiling = policyMax || cfgProvidersAutoThinkingMaxEffort.get(settings) === Effort.Max ? Effort.Max : Effort.XHigh;
	const ceilingIndex = THINKING_EFFORTS.indexOf(ceiling);
	return (
		getSupportedEfforts(model).find(effort => {
			const index = THINKING_EFFORTS.indexOf(effort);
			return index >= floorIndex && index <= ceilingIndex;
		}) ?? level
	);
}

/**
 * Role-model cycle in `roleOrder` for a session running `currentModel` whose
 * newest recorded model change used `lastRole`; see {@link ModelControls.getRoleModelCycle}.
 */
export function resolveRoleModelCycle(
	settings: Settings,
	availableModels: Model[],
	currentModel: Model | undefined,
	lastRole: string | undefined,
	roleOrder: readonly string[],
): RoleModelCycle | undefined {
	if (availableModels.length === 0 || !currentModel) return undefined;
	const matchPreferences = getModelMatchPreferences(settings);
	const models: ResolvedRoleModel[] = [];
	for (const role of roleOrder) {
		const configuredRole = settings.getModelRole(role);
		const resolved =
			role === "default" && !configuredRole
				? resolveImplicitDefaultRole(currentModel, availableModels, matchPreferences)
				: resolveModelRoleValue(configuredRole, availableModels, { settings, matchPreferences });
		if (!resolved.model) continue;
		models.push({
			role,
			model: resolved.model,
			thinkingLevel: resolved.thinkingLevel,
			explicitThinkingLevel: resolved.explicitThinkingLevel,
		});
	}
	if (models.length === 0) return undefined;

	// Trust the recorded role only while its resolved model still IS the
	// active model. A model switch through another surface (alt+m, retry
	// fallback, /model) or a role re-configuration leaves the recorded role
	// pointing at a model the session no longer runs; cycling from that
	// stale slot lands on the wrong neighbor and reads as a skipped entry.
	let currentIndex = lastRole ? models.findIndex(entry => entry.role === lastRole) : -1;
	if (currentIndex !== -1 && !routedModelsAreEqual(models[currentIndex].model, currentModel)) {
		currentIndex = -1;
	}
	if (currentIndex === -1) {
		currentIndex = models.findIndex(entry => routedModelsAreEqual(entry.model, currentModel));
	}
	if (currentIndex === -1) currentIndex = 0;
	return { models, currentIndex };
}

/**
 * Effective wire service tier for a request to `model` under the per-family
 * `tiers`. Fireworks models take the Priority serving path only when the
 * Providers › Fireworks Tier setting is `"priority"` (and never for `-fast`
 * variants, whose Fast serving path is mutually exclusive with Priority).
 * The same setting covers Fireworks Nexus models that have a Priority lane.
 */
export function serviceTierForModel(
	settings: Settings,
	model: Model,
	tiers: ServiceTierByFamily,
): ServiceTier | undefined {
	if (model.provider === "fireworks" || model.provider === "fireworks-nexus") {
		return cfgProvidersFireworksTier.get(settings) === "priority" &&
			!isFireworksFastModelId(model.id) &&
			shouldSendServiceTier("priority", model)
			? "priority"
			: undefined;
	}
	return resolveModelServiceTier(tiers, model);
}

/** Capabilities borrowed from the owning AgentSession. */
export interface ModelControlsHost {
	agent: Agent;
	settings: Settings;
	modelRegistry: ModelRegistry;
	sessionManager: SessionManager;
	providerSessionState: Map<string, ProviderSessionState>;
	assertDispatchModel?: (model: Model) => void;
	model(): Model | undefined;
	sessionId(): string;
	promptGeneration(): number;
	/** Makes the new model's request head current after a switch (see `SessionTools.reconcileHead`). */
	reconcileHead(): Promise<void>;
	setModelWithProviderSessionReset(model: Model, selection?: "explicit" | "automatic"): Promise<void>;
	clearActiveRetryFallback(): void;
	/** Called before a thinking change lands; the next model call decides whether the inherited prompt-cache key still fits. */
	notePromptShapeChanging(): void;
	magicKeywordEnabled(keyword: MagicKeywordId): boolean;
	emit(event: AgentSessionEvent): void;
	emitSessionEvent(event: AgentSessionEvent): Promise<void>;
}

type LocalEffortContext = import("@oh-my-pi/pi-agent-core").AgentTurnEndContext;
type LocalEffortMessage = import("@oh-my-pi/pi-agent-core").AgentMessage;
type LocalEffortVerdict = { effort: Effort; raw: Effort; probabilities: readonly number[] };
type LocalEffortBounds = { floor: Effort; cap: Effort; supported: Effort[] };
type LocalEffortPolicy = {
	localJudge: true; ceiling: Effort; xhighAsMax?: true;
	hold?: boolean; holdSource?: string;
};
type LocalEffortRuntime = {
	warmup(): Promise<boolean>;
	hasWeights(): boolean;
	judge(input: unknown, bounds: LocalEffortBounds): Promise<LocalEffortVerdict | null>;
	startStep(build: () => unknown, bounds: LocalEffortBounds, signal: AbortSignal): Promise<LocalEffortVerdict | null> | undefined;
	visibleText(content: string | readonly { type: string; text?: string }[], limit: number, tail?: boolean): string;
	stepInput(request: string, step: number, content: readonly unknown[], results: LocalEffortContext["toolResults"]): unknown;
};
let localEffortRuntime: LocalEffortRuntime | undefined;
let loadingLocalEffort: Promise<void> | undefined;
function loadLocalEffort(): LocalEffortRuntime | undefined {
	// Resolve next to the installed CUELO package, not from a task workspace.
	loadingLocalEffort ??= import(new URL("../../../../../Tools/OMP_Global_Config/effort-judge/session.ts", import.meta.url).href)
		.then((runtime: LocalEffortRuntime) => { localEffortRuntime = runtime; void runtime.warmup(); }, () => {});
	return localEffortRuntime;
}

/** Share the installed local judge with the stateless code reviewer. */
export async function judgeLocalReviewerEffort(request: string): Promise<Effort> {
	loadLocalEffort();
	await loadingLocalEffort;
	try {
		// judge() is opportunistic, unlike startStep(): it never replaces a session waiter.
		return (await localEffortRuntime?.judge({ request }, { floor: Effort.Low, cap: Effort.XHigh }))?.effort ?? Effort.Medium;
	} catch {
		return Effort.Medium;
	}
}

function localEffortRoute(model: Model): "responses" | "anthropic" | "message" | undefined {
	if (!model.reasoning || getSupportedEfforts(model).length === 0) return undefined;
	if (!takesPerMessageEffort(model)) return "message";
	if (model.api === "anthropic-messages" && model.provider === "anthropic" &&
		/^https:\/\/api\.anthropic\.com(?:\/|$)/i.test(model.baseUrl) && model.compat.supportsPerMessageEffort) return "anthropic";
	if (model.reasoningMode === "pro" || !/^gpt-6(?:[.\-]|$)/i.test(model.id)) return "message";
	if ((model.api === "openai-codex-responses" && model.provider === "openai-codex" && /^https:\/\/chatgpt\.com(?:\/|$)/i.test(model.baseUrl)) ||
		(model.api === "openai-responses" && model.provider === "openai" && /^https:\/\/api\.openai\.com(?:\/|$)/i.test(model.baseUrl))) {
		return model.compat.supportsConfigurationUpdate ? "responses" : "message";
	}
	return "message";
}

type LocalEffortStep = {
	model: Model; session: string; generation: number; revision: number; result: LocalEffortContext["toolResults"][number];
	call: string; branch: string | null; cancel: AbortController; request: string;
	providerState: Map<string, ProviderSessionState>; providerSession: string;
	operation?: Promise<LocalEffortVerdict | null>; verdict?: LocalEffortVerdict | null;
};

/** Owns model selection, thinking effort, role cycling, and service tiers. */
export class ModelControls {
	readonly #host: ModelControlsHost;
	#scopedModels: Array<{ model: Model; thinkingLevel?: ThinkingLevel }>;
	#thinkingLevel: ThinkingLevel | undefined;
	/** Hard per-session effort ceiling (e.g. a task spawn's `task.maxEffort` cap); recovery paths re-clamp to it. */
	readonly #thinkingLevelCeiling: ThinkingLevelCeiling | undefined;
	/** CUELO: the user cap can only lower the per-model spawn cap. */
	#userThinkingLevelCeiling: Effort | undefined;
	/** CUELO: auto's last resolution before the ceiling, so a raised ceiling can restore it. */
	#autoUncappedLevel: Effort | undefined;
	#autoThinking = false;
	#autoResolvedLevel: Effort | undefined;
	#serviceTierByFamily: ServiceTierByFamily;
	/** Families whose latest turn ran without its tier because the serving account does not offer it. */
	#withheldTierFamilies = new Set<ServiceTierFamily>();

	constructor(
		host: ModelControlsHost,
		options: {
			scopedModels?: Array<{ model: Model; thinkingLevel?: ThinkingLevel }>;
			thinkingLevel?: ConfiguredThinkingLevel;
			thinkingLevelCeiling?: ThinkingLevelCeiling;
			serviceTierByFamily?: ServiceTierByFamily;
		},
	) {
		this.#host = host;
		this.#scopedModels = options.scopedModels ?? [];
		this.#serviceTierByFamily = options.serviceTierByFamily ?? {};
		this.#thinkingLevelCeiling = options.thinkingLevelCeiling;
		this.restoreThinkingLevel(options.thinkingLevel);
		const model = this.#model;
		if (this.#autoThinking && model && this.#localEffortPolicy(model, "", this.#host.promptGeneration(), undefined, true)) {
			const makerEffort = Reflect.get(this.#host.settings, Symbol.for("cuelo.makerEffort")) as
				{ start: Effort.Medium | Effort.High; max: Effort.XHigh } | undefined;
			// Before the first verdict, expose the profile's initial value without settling Auto.
			if (makerEffort) {
				this.#thinkingLevel = clampThinkingLevelToCeiling(
					model, clampAutoThinkingEffort(model, makerEffort.start), this.thinkingLevelCeilingFor(model),
				) ?? this.#thinkingLevel;
				this.#applyThinkingLevelToAgent(this.#thinkingLevel);
			}
			loadLocalEffort();
		}
		Reflect.set(this.#host.providerSessionState, Symbol.for("cuelo.localEffortJournal"), (model: Model) => this.#localWireJournal(model));
		Reflect.set(this.#host.providerSessionState, Symbol.for("cuelo.localEffortRejected"), (model: Model) => this.#localEffortRejected(model));
	}

	get #model(): Model | undefined {
		return this.#host.model();
	}

	/** Effective metadata-clamped thinking level applied to the agent. */
	get thinkingLevel(): ThinkingLevel | undefined {
		return this.#thinkingLevel;
	}

	/** Hard per-session effort ceiling on `model`; every thinking-level change is clamped to the active model's. */
	thinkingLevelCeilingFor(model: Model | undefined): Effort | undefined {
		const spawn = effortCeilingFor(this.#thinkingLevelCeiling, model);
		const user = this.#userThinkingLevelCeiling;
		return user !== undefined &&
			(spawn === undefined || THINKING_EFFORTS.indexOf(user) < THINKING_EFFORTS.indexOf(spawn))
			? user
			: spawn;
	}

	get thinkingLevelCeiling(): Effort | undefined {
		return this.thinkingLevelCeilingFor(this.#model);
	}

	/**
	 * CUELO: replace the user effort ceiling ("auto, but at most X"); `undefined` clears it.
	 * The construction-time (task spawn) ceiling stays a hard bound: the effective ceiling is the
	 * lower of the two, so this path never widens a spawn cap. The current level is re-clamped;
	 * while `auto` is configured the resolved level is re-clamped from its pre-ceiling
	 * resolution and `auto` stays configured. `record: false` (startup restore) applies the
	 * ceiling without appending a transcript entry.
	 */
	setThinkingLevelCeiling(ceiling: Effort | undefined, record: boolean = true): void {
		this.#userThinkingLevelCeiling = ceiling;
		const model = this.#model;
		const effective = this.thinkingLevelCeilingFor(model);
		const previous = this.#thinkingLevel;
		let next: ThinkingLevel | undefined;
		if (this.#autoThinking) {
			const base =
				this.#autoResolvedLevel === undefined
					? resolveProvisionalAutoLevel(model)
					: (this.#autoUncappedLevel ?? this.#autoResolvedLevel);
			const capped = clampThinkingLevelToCeiling(model, base, effective);
			if (capped === undefined) return;
			if (this.#autoResolvedLevel !== undefined) this.#autoResolvedLevel = capped;
			next = capped;
		} else {
			next = resolveThinkingLevelForModel(
				model,
				clampThinkingLevelToCeiling(model, previous, effective),
			);
		}
		if (next === previous) return;
		this.#host.notePromptShapeChanging();
		this.#thinkingLevel = next;
		this.#applyThinkingLevelToAgent(next);
		if (record) {
			this.#host.sessionManager.appendThinkingLevelChange(next, this.configuredThinkingLevel());
		}
		this.#host.emit(
			this.#autoThinking
				? { type: "thinking_level_changed", thinkingLevel: next, configured: AUTO_THINKING }
				: { type: "thinking_level_changed", thinkingLevel: next },
		);
	}

	/** Configured selector, preserving `auto` while classification is active. */
	configuredThinkingLevel(): ConfiguredThinkingLevel | undefined {
		return this.#autoThinking ? AUTO_THINKING : this.#thinkingLevel;
	}

	/** Whether per-turn automatic thinking classification is enabled. */
	get isAutoThinking(): boolean {
		return this.#autoThinking;
	}

	/** Last concrete effort selected by automatic classification. */
	get autoResolvedThinkingLevel(): Effort | undefined {
		return this.#autoResolvedLevel;
	}

	/** Models explicitly scoped to the session's cycle command, minus currently disabled providers. */
	get scopedModels(): ReadonlyArray<{ model: Model; thinkingLevel?: ThinkingLevel }> {
		const disabledProviders = cfgDisabledProviders.get(this.#host.settings);
		if (disabledProviders.length === 0) return this.#scopedModels;
		return this.#scopedModels.filter(scoped => !disabledProviders.includes(scoped.model.provider));
	}

	/**
	 * Replace the Ctrl+P cycle scope. Startup resolves the scope before background
	 * provider discovery runs; the CLI re-pushes the fuller list here once discovery
	 * completes so a newly-discovered `enabledModels` model joins the cycle and the
	 * scoped `/models` picker (issue #9220).
	 */
	setScopedModels(scopedModels: Array<{ model: Model; thinkingLevel?: ThinkingLevel }>): void {
		this.#scopedModels = scopedModels;
	}

	/** Live per-provider-family service-tier selection. */
	get serviceTierByFamily(): ServiceTierByFamily {
		return this.#serviceTierByFamily;
	}

	#effortRevision = 0;
	#rejectedLocalEffort = new Set<string>();
	#rejectionSession?: string;
	#holdLocalStepGeneration?: number;
	#turnLocalEffort?: { model: Model; previous: Effort; effort: Effort; revision: number };
	#sentLocalEffort?: { model: Model; previous: Effort; effort: Effort; revision: number; call?: string };
	#makerTask?: { generation: number; request: string };
	#localAnswer?: { generation: number; model: Model; pending: Promise<AnswerTurnChoice | undefined> };
	#pendingLocalEffort?: LocalEffortStep;

	#localEffortPolicy(model: Model, request: string, generation: number, input?: {
		added?: string; solutionSpace?: string; child?: boolean; raiseOnly?: boolean; agentOrigin?: boolean;
	}, preload = false): LocalEffortPolicy | undefined {
		// Message verdicts need no provider state; the step path and wire journal check it themselves.
		if (!localEffortRoute(model) || (!preload && generation !== this.#host.promptGeneration())) return undefined;
		const policy = Reflect.get(globalThis, Symbol.for("cuelo.autoThinkingPolicy"));
		if (typeof policy !== "function") return undefined;
		const makerEffort = Reflect.get(this.#host.settings, Symbol.for("cuelo.makerEffort"));
		try {
			const decision = policy({ provider: model.provider, modelId: model.id, supportedEfforts: getSupportedEfforts(model),
				request, ...input, localRoute: true, child: input?.child || makerEffort !== undefined,
				makerEffort, current: this.#autoResolvedLevel, raiseOnly: input?.raiseOnly === true });
			return decision?.localJudge === true ? decision : undefined;
		} catch { return undefined; }
	}

	#localEffortBounds(model: Model, policy: LocalEffortPolicy): LocalEffortBounds {
		const levels = getSupportedEfforts(model);
		const cap = policy.ceiling ?? Effort.XHigh;
		const maxAlias = policy.xhighAsMax && cap === Effort.XHigh && !levels.includes(Effort.XHigh);
		const supported: Effort[] = [];
		const ceiling = this.thinkingLevelCeilingFor(model) ?? Effort.Max;
		for (const level of levels) {
			if (THINKING_EFFORTS.indexOf(level) > THINKING_EFFORTS.indexOf(ceiling)) continue;
			const mapped = maxAlias && level === Effort.Max ? Effort.XHigh : level;
			const index = THINKING_EFFORTS.indexOf(mapped);
			if (index >= THINKING_EFFORTS.indexOf(Effort.Low) && index <= THINKING_EFFORTS.indexOf(Effort.XHigh)) supported.push(mapped);
		}
		return { floor: Effort.Low, cap, supported };
	}

	#localWireEffort(model: Model, effort: Effort): Effort {
		return effort === Effort.XHigh && !getSupportedEfforts(model).includes(Effort.XHigh) ? Effort.Max : effort;
	}

	#localEffortKey(model: Model): string {
		return model.provider + "/" + model.id + "@" + model.baseUrl;
	}

	#localEffortRejected(model: Model): boolean {
		const manager = this.#host.sessionManager;
		const id = manager.getSessionId();
		if (this.#rejectionSession !== id) {
			this.#rejectionSession = id;
			this.#rejectedLocalEffort.clear();
			for (const entry of manager.getEntriesView()) {
				if (entry.type !== "custom" || entry.customType !== "auto-thinking-decision") continue;
				const data = entry.data as { phase?: unknown; model?: unknown } | undefined;
				if (data?.phase === "local-rejection" && typeof data.model === "string") this.#rejectedLocalEffort.add(data.model);
			}
		}
		return this.#rejectedLocalEffort.has(this.#localEffortKey(model));
	}

	#localEffortLog(data: Record<string, unknown>): boolean {
		try { this.#host.sessionManager.appendCustomEntry("auto-thinking-decision", data); return true; }
		catch (error) { logger.warn("auto-thinking: local decision record failed", { error: String(error) }); return false; }
	}

	#savedLocalEffort(model: Model): Effort | undefined {
		const branch = this.#host.sessionManager.getBranchView();
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i]!;
			if (entry.type === "reset_boundary" || entry.type === "model_change") break;
			if (entry.type === "thinking_level_change" && entry.configured !== AUTO_THINKING) break;
			if (entry.type !== "custom" || entry.customType !== "auto-thinking-decision") continue;
			const data = entry.data as { model?: string; applied?: Effort } | undefined;
			if (data?.model === this.#localEffortKey(model) && data.applied && getSupportedEfforts(model).includes(data.applied)) {
				return clampThinkingLevelToCeiling(model, data.applied, this.thinkingLevelCeilingFor(model));
			}
		}
		return undefined;
	}

	async #applyLocalEffortTurn(model: Model, request: string, generation: number, policy: LocalEffortPolicy, steering: boolean, agentOrigin: boolean, makerTask: boolean): Promise<void> {
		const revision = ++this.#effortRevision;
		this.#clearLocalEffortStep();
		this.#turnLocalEffort = undefined;
		this.#autoEscalateTools = this.#autoEscalateErrors = 0;
		const bounds = this.#localEffortBounds(model, policy);
		const wasResolved = this.#autoResolvedLevel;
		if (makerTask) this.#makerTask = { generation, request: request.slice(0, 600) };
		const capped = bounds.supported.filter(level => THINKING_EFFORTS.indexOf(level) <= THINKING_EFFORTS.indexOf(bounds.cap));
		const start = capped.includes(Effort.Medium) ? Effort.Medium : capped[0];
		const fallback = start === undefined ? toReasoningEffort(this.#thinkingLevel) : this.#localWireEffort(model, start);
		const previous = wasResolved ?? this.#savedLocalEffort(model);
		const current = previous ?? fallback;
		const key = this.#localEffortKey(model);
		const runtime = loadLocalEffort();
		const skip = this.#localEffortRejected(model) ? "rejected" : agentOrigin ? "agent" :
			policy.hold ? policy.holdSource ?? "hold" : undefined;
		if (!steering && !agentOrigin && !makerTask && !policy.hold) {
			const route = this.#answerRouteFor(model, request);
			if (route) this.#localAnswer = { generation, model, pending: this.#judgeAnswerOnly(model, request, route.question) };
		}
		let verdict: LocalEffortVerdict | null = null;
		if (!skip && runtime) {
			try {
				const branch = this.#host.sessionManager.getBranchView();
				let prev = "";
				for (let i = branch.length - 1; i >= 0; i--) {
					const entry = branch[i]!;
					if (entry.type === "reset_boundary") break;
					if (entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason !== "error") {
						prev = runtime.visibleText(entry.message.content, 1000, true);
						if (prev) break;
					}
				}
				verdict = await runtime.judge({ request, prev }, bounds);
			} catch { /* A failed local judgment never fails the turn. */ }
		}
		if (revision !== this.#effortRevision || generation !== this.#host.promptGeneration() || !this.#autoThinking || this.#model !== model) return;
		const effort = verdict ? this.#localWireEffort(model, verdict.effort) :
			(!skip && previous !== undefined && runtime?.hasWeights() === false) ? fallback : current;
		if (effort !== undefined && (!skip || wasResolved === undefined)) {
			this.#autoUncappedLevel = effort;
			this.#resolveAutoThinkingLevel(effort);
		}
		if (current && effort && current !== effort) this.#turnLocalEffort = { model, previous: current, effort, revision };
		this.#localEffortLog({
			path: verdict ? "classifier" : skip ? "hold" : "fallback", phase: "local-turn", model: key,
			classifier: verdict?.raw ?? null, applied: this.#thinkingLevel ?? null, changed: current !== effort,
			raw: verdict?.raw ?? null, probabilities: verdict?.probabilities ?? null, skipped: skip ?? (verdict ? null : "unavailable"),
			clamped: verdict ? verdict.raw !== verdict.effort : false, steering, agentOrigin,
		});
	}

	/** Responses routes, plus Main Opus: live runs kept its prompt cache across per-message effort changes. */
	#localStepRoute(model: Model): boolean {
		const route = localEffortRoute(model);
		return route === "responses" || (route === "anthropic" && model.id.startsWith("claude-opus-") &&
			!this.#autoLoad.child && !Reflect.has(this.#host.settings, Symbol.for("cuelo.makerEffort")));
	}

	startLocalEffortStep(messages: readonly LocalEffortMessage[], context: LocalEffortContext): void {
		this.#clearLocalEffortStep();
		const model = this.#model;
		const result = context.toolResults.at(-1);
		if (!this.#autoThinking || !model || !result || context.message.role !== "assistant" ||
			!this.#localStepRoute(model) || this.#localEffortRejected(model) ||
			this.#holdLocalStepGeneration === this.#host.promptGeneration()) return;
		// A replayed assistant tail can yield a new tool result. Its durable
		// decision, if any, wins over inference, even when it originally skipped.
		const call = result.toolCallId;
		const anchor = this.#localStepAnchor(call);
		const generation = this.#host.promptGeneration();
		let request = "";
		let stepNumber = 0;
		const runtime = loadLocalEffort();
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i]!;
			if (message.role === "assistant") stepNumber++;
			if (message.role !== "user") continue;
			if (message.synthetic) return;
			if ("attribution" in message && message.attribution === "agent") {
				const makerTask = this.#makerTask;
				if (makerTask?.generation !== generation || !makerTask.request ||
					runtime?.visibleText(message.content, 600) !== makerTask.request) return;
				request = makerTask.request;
			} else {
				request = runtime?.visibleText(message.content, 600) ?? (typeof message.content === "string" ? message.content.slice(0, 600) : "");
			}
			break;
		}
		if (!request) return;
		const policy = this.#localEffortPolicy(model, request, generation);
		if (!policy || policy.hold) return;
		const providerState = this.#host.agent.providerSessionState;
		const providerSession = this.#host.agent.sessionId;
		if (!providerState || !providerSession) return;
		const pending: LocalEffortStep = this.#pendingLocalEffort = {
			model, session: this.#host.sessionId(), generation, revision: this.#effortRevision, result,
			call, branch: anchor, cancel: new AbortController(), request, providerState, providerSession,
		};
		if (this.#localStepReplay(model, call, anchor) || !runtime) {
			pending.verdict = null;
			return;
		}
		const content = context.message.content;
		try {
			pending.operation = runtime.startStep(
				() => runtime.stepInput(request, stepNumber, content, context.toolResults),
				this.#localEffortBounds(model, policy), pending.cancel.signal,
			)?.then(verdict => pending.verdict = verdict, () => pending.verdict = null);
		} catch { pending.verdict = null; }
		if (!pending.operation) pending.verdict = null;
	}

	#localStepReplay(model: Model, call: string, anchor: string | null): { applied?: Effort } | undefined {
		if (anchor === null) return undefined;
		const key = this.#localEffortKey(model);
		const branch = this.#host.sessionManager.getBranchView();
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i]!;
			if (entry.type === "custom" && entry.customType === "auto-thinking-decision") {
				const data = entry.data as { phase?: string; model?: string; call?: string; branch?: string | null; applied?: Effort } | undefined;
				if (data?.phase === "local-step" && data.model === key && data.call === call && data.branch === anchor) return data;
			}
			if (entry.type === "reset_boundary" || (entry.type === "message" && entry.message.role === "user")) break;
		}
		return undefined;
	}

	#clearLocalEffortStep(): void {
		const pending = this.#pendingLocalEffort;
		this.#pendingLocalEffort = undefined;
		pending?.cancel.abort();
	}

	consumeLocalEffortStep(messages: readonly LocalEffortMessage[], model: Model, signal?: AbortSignal): void | (() => void) | Promise<() => void> {
		const pending = this.#pendingLocalEffort;
		const turn = this.#turnLocalEffort;
		this.#turnLocalEffort = undefined;
		this.#sentLocalEffort = turn?.model === model && turn.revision === this.#effortRevision ? turn : undefined;
		if (!pending) return;
		const valid = () => {
			if (signal?.aborted || pending.cancel.signal.aborted || this.#pendingLocalEffort !== pending ||
				!this.#autoThinking || this.#model !== model || pending.model !== model ||
				pending.session !== this.#host.sessionId() || pending.generation !== this.#host.promptGeneration() ||
				pending.revision !== this.#effortRevision || this.#localEffortRejected(model) ||
				pending.providerState !== this.#host.agent.providerSessionState || pending.providerSession !== this.#host.agent.sessionId) return false;
			const policy = this.#localEffortPolicy(model, pending.request, pending.generation);
			return policy !== undefined && !policy.hold;
		};
		if (!valid()) { this.#clearLocalEffortStep(); return; }
		let matches = false;
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i]!;
			if (message.role === "toolResult") { matches = message === pending.result; break; }
			if (message.role === "user" || message.role === "assistant") break;
		}
		const anchor = matches ? this.#localStepAnchor(pending.call) : null;
		if (!anchor || (pending.branch && anchor !== pending.branch)) { this.#clearLocalEffortStep(); return; }
		const replay = this.#localStepReplay(model, pending.call, anchor);
		// Awaiting the verdict must not change session or wire state. The
		// provider loop calls this closure synchronously at actual dispatch.
		const commit = (verdict: LocalEffortVerdict | null | undefined, waitMs: number) => () => {
			try {
				if (valid() && this.#localStepAnchor(pending.call) === anchor) {
					this.#finishLocalEffortStep(model, pending.call, anchor, replay, verdict, waitMs);
				}
			} finally {
				if (this.#pendingLocalEffort === pending) this.#clearLocalEffortStep();
			}
		};
		if (replay || pending.verdict !== undefined || !pending.operation) {
			return commit(pending.verdict ?? null, 0);
		}
		const started = performance.now();
		const deadline = started + 300;
		const canceled = signal ? AbortSignal.any([signal, pending.cancel.signal]) : pending.cancel.signal;
		return new Promise(resolve => {
			let settled = false;
			const done = (verdict: LocalEffortVerdict | null | undefined) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				canceled.removeEventListener("abort", abort);
				const now = performance.now();
				resolve(commit(now >= deadline ? undefined : verdict, now - started));
			};
			const abort = () => done(undefined);
			// One absolute deadline races the whole operation, including queued
			// work, warmup and inference. Timer delivery can lag the deadline.
			const timer = setTimeout(() => done(undefined), Math.max(0, Math.ceil(deadline - performance.now())));
			canceled.addEventListener("abort", abort, { once: true });
			void pending.operation!.then(verdict => {
				if (!canceled.aborted) done(verdict);
			});
		});
	}

	#finishLocalEffortStep(model: Model, call: string, anchor: string, replay: { applied?: Effort } | undefined,
		verdict: LocalEffortVerdict | null | undefined, waitMs: number): void {
		const previous = toReasoningEffort(this.#thinkingLevel);
		const effort = replay ? replay.applied : verdict ? this.#localWireEffort(model, verdict.effort) : previous;
		const applied = clampThinkingLevelToCeiling(model, effort, this.thinkingLevelCeilingFor(model));
		if (!replay && !this.#localEffortLog({
			path: verdict ? "classifier" : "fallback", phase: "local-step", model: this.#localEffortKey(model),
			call, branch: anchor, classifier: verdict?.raw ?? null, raw: verdict?.raw ?? null,
			probabilities: verdict?.probabilities ?? null, previous: previous ?? null, applied: applied ?? null, changed: previous !== applied,
			skipped: verdict ? null : verdict === undefined ? "late" : "unavailable", late: verdict === undefined,
			clamped: verdict ? verdict.raw !== verdict.effort : false, waitMs,
		})) return;
		if (applied !== undefined && applied !== previous) {
			this.#autoUncappedLevel = applied;
			this.#resolveAutoThinkingLevel(applied);
			if (previous) this.#sentLocalEffort = { model, previous, effort: applied, revision: this.#effortRevision, call };
		}
	}

	recordLocalEffortResponse(message: LocalEffortMessage): void {
		const sent = this.#sentLocalEffort;
		if (!sent || message.role !== "assistant" || message.provider !== sent.model.provider || message.model !== sent.model.id) return;
		this.#sentLocalEffort = undefined;
		if (message.stopReason !== "error" ||
			!/configuration_update|output_config|(?:reasoning[. _-])?effort.{0,50}(?:unsupported|invalid|not supported)|(?:unsupported|invalid).{0,50}effort/i.test(message.errorMessage ?? "")) return;
		this.#rejectedLocalEffort.add(this.#localEffortKey(sent.model));
		if (this.#autoThinking && this.#model === sent.model && this.#thinkingLevel === sent.effort && this.#effortRevision === sent.revision) {
			this.#autoUncappedLevel = sent.previous;
			this.#resolveAutoThinkingLevel(sent.previous);
		}
		this.#localEffortLog({ path: "fallback", phase: "local-rejection", model: this.#localEffortKey(sent.model),
			call: sent.call ?? null, raw: sent.effort, applied: this.#thinkingLevel ?? null, skipped: "rejected" });
	}

	#localStepAnchor(call: string): string | null {
		const branch = this.#host.sessionManager.getBranchView();
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i]!;
			if (entry.type !== "message") continue;
			if (entry.message.role === "toolResult") return entry.message.toolCallId === call ? entry.id : null;
			if (entry.message.role === "user" || entry.message.role === "assistant") break;
		}
		return null;
	}

	#localWireJournal(model: Model) {
		if (localEffortRoute(model) !== "responses" || !this.#localEffortPolicy(model, "", this.#host.promptGeneration())) return undefined;
		const manager = this.#host.sessionManager;
		const key = this.#localEffortKey(model);
		return {
			read: () => {
				const branch = manager.getBranchView();
				for (let i = branch.length - 1; i >= 0; i--) {
					const entry = branch[i]!;
					if (entry.type === "reset_boundary") break;
					if (entry.type !== "custom" || entry.customType !== "auto-effort-wire-state") continue;
					const data = entry.data as { model?: string; state?: unknown } | undefined;
					if (data?.model === key) return data.state;
				}
				return undefined;
			},
			write: (state: unknown) => {
				try { manager.appendCustomEntry("auto-effort-wire-state", { model: key, state: structuredClone(state) }); }
				catch (error) { logger.warn("auto-thinking: wire state record failed", { error: String(error) }); }
			},
		};
	}

	/** Restores thinking state from a transcript without persisting a new entry. */
	restoreThinkingLevel(level: ConfiguredThinkingLevel | undefined): void {
		this.#effortRevision++;
		this.#clearLocalEffortStep();
		this.#autoThinking = level === AUTO_THINKING;
		this.#autoResolvedLevel = undefined;
		this.#thinkingLevel =
			level === AUTO_THINKING
				? clampThinkingLevelToCeiling(
						this.#model,
						resolveProvisionalAutoLevel(this.#model),
						this.thinkingLevelCeilingFor(this.#model),
					)
				: resolveThinkingLevelForModel(
						this.#model,
						clampThinkingLevelToCeiling(this.#model, level, this.thinkingLevelCeilingFor(this.#model)),
					);
		this.#applyThinkingLevelToAgent(this.#thinkingLevel);
	}

	/** Restores an exact thinking snapshot after a failed session switch. */
	restoreThinkingSnapshot(level: ThinkingLevel | undefined, auto: boolean, resolved: Effort | undefined): void {
		this.#effortRevision++;
		this.#clearLocalEffortStep();
		this.#thinkingLevel = level;
		this.#autoThinking = auto;
		this.#autoResolvedLevel = resolved;
		this.#applyThinkingLevelToAgent(level);
	}

	/** Restores service tiers without persisting a duplicate transcript entry. */
	restoreServiceTiers(tiers: ServiceTierByFamily): void {
		this.#serviceTierByFamily = tiers;
	}
	resolveRoleModel(role: string): Model | undefined {
		return resolveRoleModelFull(this.#host.settings, role, this.#host.modelRegistry.getAvailable(), this.#model)
			.model;
	}

	resolveRoleModelWithThinking(role: string): ResolvedModelRoleValue {
		return resolveRoleModelFull(this.#host.settings, role, this.#host.modelRegistry.getAvailable(), this.#model);
	}

	async setModel(
		model: Model,
		role: string = "default",
		options?: {
			selector?: string;
			thinkingLevel?: ThinkingLevel;
			persist?: boolean;
		},
	): Promise<{ switched: boolean }> {
		if (!this.#host.modelRegistry.hasConfiguredAuth(model)) {
			throw new Error(`No API key for ${model.provider}/${model.id}`);
		}

		const targetModel = await this.#host.modelRegistry.refreshSelectedModelMetadata(model);

		this.#host.modelRegistry.clearSuppressedSelector(formatModelStringWithRouting(targetModel));
		this.#host.clearActiveRetryFallback();
		await this.#host.setModelWithProviderSessionReset(targetModel);
		this.#host.sessionManager.appendModelChange(formatModelStringWithRouting(targetModel), role);
		if (options?.persist) {
			this.#host.settings.setModelRole(
				role,
				formatRoleModelValue(
					this.#host.settings,
					this.#host.modelRegistry,
					role,
					targetModel,
					options.selector,
					options.thinkingLevel,
				),
			);
		}
		this.#host.settings.getStorage()?.recordModelUsage(`${targetModel.provider}/${targetModel.id}`);

		this.#reapplyThinkingLevel(targetModel.thinking?.defaultLevel);
		await this.#host.reconcileHead();
		return { switched: true };
	}

	/**
	 * Set model temporarily (for this session only).
	 * Validates that a credential source is configured (synchronously, without
	 * refreshing OAuth or running command-backed key programs), saves to session
	 * log but NOT to settings.
	 * @throws Error if no API key available for the model
	 */
	async setModelTemporary(
		model: Model,
		thinkingLevel?: ConfiguredThinkingLevel,
		options?: TemporaryModelOptions & { prewalk?: boolean; metadataResolved?: boolean },
		selection: "explicit" | "automatic" = "explicit",
		isCurrent?: () => boolean,
	): Promise<boolean> {
		if (!this.#host.modelRegistry.hasConfiguredAuth(model)) {
			throw new Error(`No API key for ${model.provider}/${model.id}`);
		}

		// A caller that loaded the metadata ahead of time (auto-prewalk, while its judge ran) skips the second probe.
		const targetModel = options?.metadataResolved
			? model
			: await this.#host.modelRegistry.refreshSelectedModelMetadata(model);
		if (isCurrent?.() === false) return false;
		const speed = options?.speed;
		if (speed) {
			const error = modelSpeedError(targetModel, speed);
			if (error) throw new Error(error);
		}

		this.#host.modelRegistry.clearSuppressedSelector(formatModelStringWithRouting(targetModel));
		this.#host.clearActiveRetryFallback();
		await this.#host.setModelWithProviderSessionReset(targetModel, selection);
		// Identity, not object equality: the agent's resolver and metadata rebinds swap in refitted rows of the
		// same model. Only a different model means another selection replaced this one during reconciliation.
		const landed = routedModelsAreEqual(this.#model, targetModel);
		if (landed) {
			this.#host.sessionManager.appendModelChange(
				formatModelStringWithRouting(targetModel),
				options?.prewalk
					? PREWALK_MODEL_CHANGE_ROLE
					: options?.ephemeral
						? EPHEMERAL_MODEL_CHANGE_ROLE
						: TEMPORARY_MODEL_CHANGE_ROLE,
			);
			this.#host.settings.getStorage()?.recordModelUsage(`${targetModel.provider}/${targetModel.id}`);
		}

		// A user selection during the switch owns effort, even on the same model.
		if (isCurrent?.() === false || !landed) {
			this.#reapplyThinkingLevel();
		} else {
			if (thinkingLevel !== undefined) this.setThinkingLevel(thinkingLevel);
			else this.#reapplyThinkingLevel(targetModel.thinking?.defaultLevel);
			if (speed) this.setModelSpeed(speed);
		}
		await this.#host.reconcileHead();
		return isCurrent?.() !== false && landed;
	}

	/** Select the first usable configured model for an authorized agent kind. */
	async selectAgentModel(change: AgentKindModelChange, isCurrent: () => boolean): Promise<void> {
		const { settings, modelRegistry, assertDispatchModel } = this.#host;
		const offline = cfgOffline.get(settings);
		const provider = this.#model?.provider;
		const disabled = disabledProviderIds(settings);
		const models = modelRegistry.getAvailable().filter(model => {
			if (disabled.has(model.provider) || (offline && model.provider !== provider)) return false;
			const ceiling = this.thinkingLevelCeilingFor(model);
			return ceiling === undefined || modelSupportsEffortCeiling(model, ceiling);
		});
		const lookup = { getAvailable: () => models };
		let refused: unknown;
		for (const pattern of change.patterns) {
			const selection = resolveModelOverride([pattern], lookup, settings);
			if (!selection.model) continue;
			try {
				assertDispatchModel?.(selection.model);
			} catch (error) {
				refused ??= error;
				continue;
			}
			const level =
				change.thinkingLevel ??
				(selection.explicitThinkingLevel ? selection.thinkingLevel : change.defaultThinkingLevel);
			if (!(await this.setModelTemporary(selection.model, level, undefined, "explicit", isCurrent))) {
				throw new Error("Agent model change was superseded.");
			}
			return;
		}
		if (refused) throw refused;
		throw new Error(`Agent kind "${change.kind}" has no available model for this session.`);
	}

	/**
	 * Cycle to next/previous model.
	 * Uses scoped models (from --models flag) if available, otherwise all available models.
	 * @param direction - "forward" (default) or "backward"
	 * @returns The new model info, or undefined if only one model available
	 */
	async cycleModel(direction: "forward" | "backward" = "forward"): Promise<ModelCycleResult | undefined> {
		if (this.scopedModels.length > 0) {
			return this.#cycleScopedModel(direction);
		}
		return this.#cycleAvailableModel(direction);
	}

	/**
	 * Resolve the configured role models in the given order plus the index of
	 * the currently active one. Roles that have no configured model, or whose
	 * configured model is not currently available, are skipped. The `default`
	 * role falls back to the active model when no explicit assignment exists.
	 *
	 * Returns `undefined` only when there is no current model or no available
	 * models at all; an empty `models` array is never returned (callers should
	 * still guard on `models.length`).
	 */
	getRoleModelCycle(roleOrder: readonly string[]): RoleModelCycle | undefined {
		const availableModels = this.#host.modelRegistry.getAvailable();
		if (availableModels.length === 0 || !this.#model) return undefined;
		return resolveRoleModelCycle(
			this.#host.settings,
			availableModels,
			this.#model,
			this.#host.sessionManager.getLastModelChangeRole(),
			roleOrder,
		);
	}

	/**
	 * Apply a resolved role model as the active model without changing global
	 * settings. Shared with role cycling and the plan-approval model slider.
	 */
	async applyRoleModel(entry: ResolvedRoleModel): Promise<void> {
		await this.setModel(entry.model, entry.role);
		if (entry.explicitThinkingLevel && entry.thinkingLevel !== undefined) {
			this.setThinkingLevel(entry.thinkingLevel);
		}
	}

	/**
	 * Cycle through configured role models in a fixed order.
	 * Skips missing roles and changes only the active session model.
	 * @param roleOrder - Order of roles to cycle through (e.g., ["slow", "default", "smol"])
	 * @param direction - "forward" (default) or "backward"
	 */
	async cycleRoleModels(
		roleOrder: readonly string[],
		direction: "forward" | "backward" = "forward",
	): Promise<RoleModelCycleResult | undefined> {
		const cycle = this.getRoleModelCycle(roleOrder);
		if (!cycle || cycle.models.length <= 1) return undefined;

		const step = direction === "backward" ? -1 : 1;
		const next = cycle.models[(cycle.currentIndex + step + cycle.models.length) % cycle.models.length];

		await this.applyRoleModel(next);

		return { model: next.model, thinkingLevel: this.thinkingLevel, role: next.role };
	}

	async #getScopedModelsWithApiKey(): Promise<Array<{ model: Model; thinkingLevel?: ThinkingLevel }>> {
		const apiKeysByProvider = new Map<string, string | undefined>();
		const result: Array<{ model: Model; thinkingLevel?: ThinkingLevel }> = [];

		for (const scoped of this.scopedModels) {
			const provider = scoped.model.provider;
			let apiKey: string | undefined;
			if (apiKeysByProvider.has(provider)) {
				apiKey = apiKeysByProvider.get(provider);
			} else {
				apiKey = await this.#host.modelRegistry.getApiKeyForProvider(provider, this.#host.sessionId());
				apiKeysByProvider.set(provider, apiKey);
			}

			if (apiKey) {
				result.push(scoped);
			}
		}

		return result;
	}

	async #cycleScopedModel(direction: "forward" | "backward"): Promise<ModelCycleResult | undefined> {
		const scopedModels = await this.#getScopedModelsWithApiKey();
		if (scopedModels.length <= 1) return undefined;

		let currentIndex = findScopedModelIndex(scopedModels, this.#model);

		if (currentIndex === -1) currentIndex = 0;
		const len = scopedModels.length;
		const nextIndex = direction === "forward" ? (currentIndex + 1) % len : (currentIndex - 1 + len) % len;
		const next = scopedModels[nextIndex];

		// Apply model
		this.#host.modelRegistry.clearSuppressedSelector(formatModelStringWithRouting(next.model));
		this.#host.clearActiveRetryFallback();
		await this.#host.setModelWithProviderSessionReset(next.model);
		this.#host.sessionManager.appendModelChange(formatModelStringWithRouting(next.model));
		this.#host.settings.getStorage()?.recordModelUsage(`${next.model.provider}/${next.model.id}`);

		// Apply the scoped model's configured thinking level, preserving auto.
		this.setThinkingLevel(this.#autoThinking ? AUTO_THINKING : next.thinkingLevel);
		await this.#host.reconcileHead();

		return { model: next.model, thinkingLevel: this.thinkingLevel, isScoped: true };
	}

	async #cycleAvailableModel(direction: "forward" | "backward"): Promise<ModelCycleResult | undefined> {
		const availableModels = this.#host.modelRegistry.getAvailable();
		if (availableModels.length <= 1) return undefined;

		const currentModel = this.#model;
		let currentIndex = availableModels.findIndex(m => modelsAreEqual(m, currentModel));

		if (currentIndex === -1) currentIndex = 0;
		const len = availableModels.length;
		const nextIndex = direction === "forward" ? (currentIndex + 1) % len : (currentIndex - 1 + len) % len;
		const nextModel = availableModels[nextIndex];

		const apiKey = await this.#host.modelRegistry.getApiKey(nextModel, this.#host.sessionId());
		if (!apiKey) {
			throw new Error(`No API key for ${nextModel.provider}/${nextModel.id}`);
		}

		this.#host.modelRegistry.clearSuppressedSelector(formatModelStringWithRouting(nextModel));
		this.#host.clearActiveRetryFallback();
		await this.#host.setModelWithProviderSessionReset(nextModel);
		this.#host.sessionManager.appendModelChange(formatModelStringWithRouting(nextModel));
		this.#host.settings.getStorage()?.recordModelUsage(`${nextModel.provider}/${nextModel.id}`);
		// Re-apply the current thinking level (or auto) for the newly selected model
		this.#reapplyThinkingLevel();
		await this.#host.reconcileHead();

		return { model: nextModel, thinkingLevel: this.thinkingLevel, isScoped: false };
	}

	/**
	 * Get all available models with valid API keys, filtered by `enabledModels` when configured.
	 * `roleLookup` resolves role aliases in the patterns (default: the current roles).
	 * See {@link filterAvailableModelsByEnabledPatterns} for supported pattern forms and limitations.
	 */
	getAvailableModels(roleLookup?: ModelRoleLookup): Model[] {
		const all = this.#host.modelRegistry.getAvailable();
		const patterns = cfgEnabledModels.get(this.#host.settings);
		if (!patterns || patterns.length === 0) return all;
		return filterAvailableModelsByEnabledPatterns(all, patterns, this.#host.settings, roleLookup);
	}

	/**
	 * The `default` role resolved within `candidates`; without one, `preferred.scoped` (the cycling
	 * scope's first entry, as startup takes it) at its own level while still a candidate, else the
	 * first credentialed model, of `preferred.provider` when it has one.
	 */
	resolveDefaultSelection(
		candidates: Model[],
		preferred: { provider?: string; scoped?: { model: Model; thinkingLevel?: ThinkingLevel } } = {},
	): ResolvedModelRoleValue {
		const role = resolveModelRoleValue(this.#host.settings.getModelRole("default"), candidates, {
			settings: this.#host.settings,
			matchPreferences: getModelMatchPreferences(this.#host.settings),
		});
		if (role.model) return role;
		const scoped = preferred.scoped;
		if (scoped && candidates.some(candidate => routedModelsAreEqual(candidate, scoped.model))) {
			return {
				model: scoped.model,
				thinkingLevel: scoped.thinkingLevel,
				explicitThinkingLevel: scoped.thinkingLevel !== undefined,
				warning: role.warning,
			};
		}
		const preferredProvider = preferred.provider;
		const preferredModels = preferredProvider
			? candidates.filter(candidate => candidate.provider === preferredProvider)
			: [];
		const pool = preferredModels.length > 0 ? preferredModels : candidates;
		const model = pickDefaultAvailableModel(
			pool.filter(candidate => this.#host.modelRegistry.hasConfiguredAuth(candidate)),
			provider => this.#host.modelRegistry.hasConcreteAuth(provider),
		);
		return { model, explicitThinkingLevel: false, warning: role.warning };
	}

	/**
	 * Adopt a default model when the session has none: the configured `default`
	 * role resolved within the `enabledModels` scope, else the first credentialed
	 * available model — preferring `preferredProvider`'s models so a fresh sign-in
	 * lands on the provider just authenticated rather than an ambient one (an
	 * `amazon-bedrock`/`google-vertex` transport self-resolving stray credentials,
	 * issue #9967). No-op when a model is already selected or nothing usable is
	 * available. Applies session-only (never persists).
	 */
	async adoptDefaultModel(preferredProvider?: string): Promise<Model | undefined> {
		if (this.#model) return undefined;
		const role = this.resolveDefaultSelection(this.getAvailableModels(), { provider: preferredProvider });
		const pick = role.model;
		if (!pick) return undefined;
		try {
			await this.setModel(pick, "default");
			if (role.explicitThinkingLevel && role.thinkingLevel !== undefined) {
				this.setThinkingLevel(role.thinkingLevel);
			}
			return pick;
		} catch (error) {
			logger.warn("Default model adoption failed after sign-in", { error: String(error) });
			return undefined;
		}
	}

	// =========================================================================
	// Thinking Level Management
	// =========================================================================

	#applyThinkingLevelToAgent(level: ThinkingLevel | undefined): void {
		this.#host.agent.setThinkingLevel(toReasoningEffort(level));
		this.#host.agent.setDisableReasoning(shouldDisableReasoning(level));
	}

	/**
	 * Set the thinking level. `auto` enables per-turn classification. Entering
	 * auto writes its provisional level plus `configured: "auto"` immediately,
	 * giving external readers an authoritative selection receipt before the next
	 * user turn. Later classifications persist only changed concrete resolutions.
	 */
	setThinkingLevel(level: ConfiguredThinkingLevel | undefined, persist: boolean = false): void {
		this.#effortRevision++;
		this.#clearLocalEffortStep();
		if (level === AUTO_THINKING) {
			const provisional = clampThinkingLevelToCeiling(
				this.#model,
				resolveProvisionalAutoLevel(this.#model),
				this.thinkingLevelCeilingFor(this.#model),
			);
			const wasAuto = this.#autoThinking;
			const previousLevel = this.#thinkingLevel;
			if (!wasAuto) this.#host.notePromptShapeChanging();
			this.#autoThinking = true;
			this.#autoResolvedLevel = undefined;
			this.#thinkingLevel = provisional;
			this.#applyThinkingLevelToAgent(provisional);
			if (persist) {
				cfgDefaultThinkingLevel.set(this.#host.settings, AUTO_THINKING);
			}
			const isChanging = !wasAuto || previousLevel !== provisional;
			if (isChanging) {
				this.#host.sessionManager.appendThinkingLevelChange(provisional, AUTO_THINKING);
				this.#host.emit({ type: "thinking_level_changed", thinkingLevel: provisional, configured: AUTO_THINKING });
			}
			return;
		}

		const wasAuto = this.#autoThinking;
		if (wasAuto) this.#host.notePromptShapeChanging();
		this.#autoThinking = false;
		this.#autoResolvedLevel = undefined;
		const model = this.#model;
		const ceiling = this.thinkingLevelCeilingFor(model);
		const resolved = resolveThinkingLevelForModel(model, clampThinkingLevelToCeiling(model, level, ceiling));
		const effectiveLevel =
			resolved === ThinkingLevel.Off ? resolved : clampThinkingLevelToCeiling(model, resolved, ceiling);
		// Leaving auto must persist even when the resolved effort is unchanged (e.g.
		// auto resolved to medium, then the user pins medium): otherwise the latest
		// session entry keeps `configured: "auto"` and resume re-enables auto.
		const isChanging = wasAuto || effectiveLevel !== this.#thinkingLevel;
		if (isChanging) this.#host.notePromptShapeChanging();

		this.#thinkingLevel = effectiveLevel;
		this.#applyThinkingLevelToAgent(effectiveLevel);

		if (isChanging) {
			this.#host.sessionManager.appendThinkingLevelChange(effectiveLevel, effectiveLevel);
			if (persist && effectiveLevel !== undefined && effectiveLevel !== ThinkingLevel.Off) {
				cfgDefaultThinkingLevel.set(this.#host.settings, effectiveLevel);
			}
			this.#host.emit({ type: "thinking_level_changed", thinkingLevel: effectiveLevel });
		}
	}

	/**
	 * Re-apply the active thinking selection after a model change. Preserves `auto`
	 * (re-clamping the provisional level to the new model); otherwise carries the
	 * current level, clamped to the nearest effort the new model supports.
	 * `fallback` (the new model's own default) applies only when no level is set.
	 */
	#reapplyThinkingLevel(fallback?: ThinkingLevel): void {
		this.setThinkingLevel(
			this.#autoThinking ? AUTO_THINKING : automaticThinkingLevel(this.#model, this.#thinkingLevel ?? fallback),
		);
	}

	/** All selectable effort selectors for the active model, in cycle order. */
	getAvailableEffortSelectors(): ConfiguredThinkingLevel[] {
		if (!this.#model?.reasoning) return [];
		const efforts = this.getAvailableThinkingLevels();
		const ceiling = this.thinkingLevelCeilingFor(this.#model);
		const selectable =
			ceiling === undefined
				? efforts
				: efforts.filter(level => THINKING_EFFORTS.indexOf(level) <= THINKING_EFFORTS.indexOf(ceiling));
		return canTurnThinkingOff(this.#model)
			? [ThinkingLevel.Off, AUTO_THINKING, ...selectable]
			: [AUTO_THINKING, ...selectable];
	}

	/**
	 * Cycle through off, auto, and the model's explicit selectors.
	 * @returns New selector, or undefined if model doesn't support thinking
	 */
	cycleThinkingLevel(): ConfiguredThinkingLevel | undefined {
		const levels = this.getAvailableEffortSelectors();
		if (levels.length === 0) return undefined;
		const configured = this.configuredThinkingLevel();
		const currentLevel = configured === ThinkingLevel.Inherit ? ThinkingLevel.Off : configured;
		const currentIndex = currentLevel ? levels.indexOf(currentLevel) : -1;
		const nextIndex = (currentIndex + 1) % levels.length;
		const nextLevel = levels[nextIndex];
		if (!nextLevel) return undefined;

		this.setThinkingLevel(nextLevel);
		return nextLevel;
	}

	#autoLoad = { started: false, child: false, repeat: false, tools: 0, errors: 0, escalated: false, ultrathink: false };
	#autoEscalateTools = 0;
	#autoEscalateErrors = 0;

	/** Count actual tool executions, not model steps; never re-judge load. */
	recordAutoThinkingToolEvent(event: { type: string; isError?: boolean }, generation: number): void {
		const load = this.#autoLoad;
		if (!this.#autoThinking || !load.started || (!load.repeat && load.escalated) || load.ultrathink) return;
		const tools = event.type === "tool_execution_start";
		const errors = event.type === "tool_execution_end" && event.isError;
		if (tools) load.tools++;
		else if (errors) load.errors++;
		else return;
		if (load.repeat
			? (tools && this.#autoEscalateTools > 0 && load.tools % this.#autoEscalateTools === 0) ||
				(errors && this.#autoEscalateErrors > 0 && load.errors % this.#autoEscalateErrors === 0)
			: (this.#autoEscalateTools > 0 && load.tools >= this.#autoEscalateTools) ||
				(this.#autoEscalateErrors > 0 && load.errors >= this.#autoEscalateErrors)) {
			load.escalated = true;
			void this.applyAutoThinkingLevel("", generation, undefined, { raiseOnly: true, escalate: { tools: load.tools, errors: load.errors } });
		}
	}

	/** Previous visible exchange only: no tools, thinking, or agent coordination. */
	#autoThinkingContext(): { user?: string; assistant?: string } | undefined {
		let user: string | undefined;
		let assistant: string | undefined;
		const branch = this.#host.sessionManager.getBranch();
		for (let index = branch.length - 1; index >= 0; index--) {
			const entry = branch[index];
			if (entry.type !== "message") continue;
			const message = entry.message;
			if ("attribution" in message && message.attribution === "agent") continue;
			if (message.role !== "user" && message.role !== "assistant") continue;
			const text = typeof message.content === "string" ? message.content : message.content
				.filter(block => block.type === "text").map(block => block.text).join("\n");
			if (message.role === "assistant" && assistant === undefined && text.trim()) assistant = text;
			if (message.role === "user" && user === undefined && !message.synthetic && text.trim()) user = text;
			if (user !== undefined && assistant !== undefined) break;
		}
		return user || assistant ? { ...(user ? { user } : {}), ...(assistant ? { assistant } : {}) } : undefined;
	}

	/** Timeout (ms) for per-turn auto-thinking classification before falling back. */
	static readonly #AUTO_THINKING_TIMEOUT_MS = 4000;
	// CUELO answer route: this generation's batched judge label, and the model a routed turn replaced.
	#answerChoice: (AnswerTurnChoice & { generation: number }) | undefined;
	#answerRoute: { previous: Model; previousLevel: ThinkingLevel | undefined; target: Model } | undefined;

	/**
	 * Classify the current user turn and set the effective thinking level for it.
	 * `solutionSpace` is a delegator's open-endedness description (task-spawned turns
	 * only); when non-blank it is classified instead of `promptText`.
	 * Bounded by a timeout + abort; on failure it preserves the last classified
	 * level, or uses the provisional concrete level before the first resolution.
	 * Never throws into the turn, and never clears `#autoThinking`.
	 */
	async applyAutoThinkingLevel(
		promptText: string,
		generation: number,
		solutionSpace?: string,
		// CUELO: 실행 중 사용자 steering·follow-up 재판정은 같은 턴 안에서 강도를 올리기만 한다.
		options?: { raiseOnly?: boolean; added?: string; agentOrigin?: boolean; child?: boolean; escalate?: { tools: number; errors: number } },
	): Promise<void> {
		const model = this.#model;
		if (!model?.reasoning) return;
		// Models with reasoning but no controllable effort surface (devin-agent
		// Cascade routes effort via sibling model ids, not a wire param) have
		// nothing to pick — skip classification rather than discard its result.
		if (minimumSupportedEffort(model) === undefined) return;
		const localPolicy = this.#localEffortPolicy(model, promptText, generation, { ...options, solutionSpace });
		const explicitMaximum = !options?.agentOrigin && this.#host.magicKeywordEnabled("ultrathink") && containsMagicKeyword(promptText, "ultrathink");
		if (explicitMaximum) this.#holdLocalStepGeneration = generation;
		if (localPolicy && options?.escalate) return;
		if (localPolicy && !explicitMaximum) {
			await this.#applyLocalEffortTurn(model, options?.added ?? promptText, generation, localPolicy, options?.raiseOnly === true, options?.agentOrigin === true, options?.child === true && !options?.raiseOnly);
			return;
		}

		const makerEffort = Reflect.get(this.#host.settings, Symbol.for("cuelo.makerEffort")) as
			{ start: Effort.Medium | Effort.High; max: Effort.XHigh } | undefined;
		const initializeRoutedLoad = makerEffort !== undefined && !this.#autoLoad.started;
		const makerHistory = initializeRoutedLoad ? this.#host.sessionManager.getBranch() : undefined;
		const firstRouted = makerHistory !== undefined && !makerHistory.some(entry => entry.type === "message" && entry.message.role === "assistant");
		const agentHold = options?.agentOrigin === true && !initializeRoutedLoad;
		const ultrathink = !makerEffort && !options?.agentOrigin && this.#host.magicKeywordEnabled("ultrathink") && containsMagicKeyword(promptText, "ultrathink");
		const beginTurn = !options?.raiseOnly && !agentHold && (!(options?.child || makerEffort) || !this.#autoLoad.started);
		const previousLoad = this.#autoLoad;
		if (beginTurn) {
			this.#autoLoad = { started: true, child: options?.child === true || makerEffort !== undefined, repeat: makerEffort !== undefined, tools: 0, errors: 0, escalated: false, ultrathink };
			if (makerHistory && !firstRouted) {
				for (const entry of makerHistory) {
					if (entry.type === "custom" && entry.customType === "tool_execution_start") this.#autoLoad.tools++;
					if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.isError) this.#autoLoad.errors++;
				}
			}
		} else if (ultrathink) this.#autoLoad.ultrathink = true;
		let raiseAt = 0.5;
		let holdSource: string | undefined;
		let classifierDecision: { probabilities: Record<string, number> | null; argmax: string; chosen: string; raiseAt: number; contextUsed: boolean } | undefined;
		let policyFloor: Effort | undefined;
		let policyCeiling: Effort | undefined;
		let policyHold = false;
		let policyXhighAsMax = false;
		// The explicit maximum keyword bypasses the optional harness policy too.
		if (!ultrathink) {
			this.#autoEscalateTools = this.#autoEscalateErrors = 0;
			try {
				const autoPolicy = Reflect.get(globalThis, Symbol.for("cuelo.autoThinkingPolicy"));
				if (typeof autoPolicy === "function") {
					const decision = autoPolicy({
						provider: model.provider, modelId: model.id,
						supportedEfforts: getSupportedEfforts(model),
						request: promptText, added: options?.added, solutionSpace,
						raiseOnly: options?.raiseOnly === true, current: this.#autoResolvedLevel,
						child: this.#autoLoad.child, ...(makerEffort === undefined ? {} : { makerEffort }), agentOrigin: options?.agentOrigin === true,
					});
					if (decision !== undefined) {
						if (decision === null || typeof decision !== "object") {
							logger.debug("auto-thinking: ignoring invalid policy result");
						} else {
							const { floor, ceiling, hold, xhighAsMax } = decision;
							if (Number.isFinite(decision.raiseAt) && decision.raiseAt > 0 && decision.raiseAt <= 1) raiseAt = decision.raiseAt;
							if (decision.holdSource === "agent" || decision.holdSource === "prefix" || decision.holdSource === "notice") holdSource = decision.holdSource;
							this.#autoEscalateTools = Number.isSafeInteger(decision.escalateTools) && decision.escalateTools >= 0 ? decision.escalateTools : 0;
							this.#autoEscalateErrors = Number.isSafeInteger(decision.escalateErrors) && decision.escalateErrors >= 0 ? decision.escalateErrors : 0;
							if (floor === Effort.Low || floor === Effort.Medium || floor === Effort.High || floor === Effort.XHigh) {
								policyFloor = floor;
							} else if (floor !== undefined) {
								logger.debug("auto-thinking: ignoring invalid policy floor");
							}
							if (ceiling === Effort.Low || ceiling === Effort.Medium || ceiling === Effort.High || ceiling === Effort.XHigh) {
								policyCeiling = ceiling;
							} else if (ceiling !== undefined) {
								logger.debug("auto-thinking: ignoring invalid policy ceiling");
							}
							if (typeof hold === "boolean") policyHold = hold;
							else if (hold !== undefined) logger.debug("auto-thinking: ignoring invalid policy hold");
							if (xhighAsMax === true) policyXhighAsMax = true;
							else if (xhighAsMax !== undefined) logger.debug("auto-thinking: ignoring invalid policy xhighAsMax");
						}
					}
				} else if (autoPolicy !== undefined) {
					logger.debug("auto-thinking: ignoring non-function policy");
				}
			} catch (error) {
				raiseAt = 0.5;
				this.#autoEscalateTools = this.#autoEscalateErrors = 0;
				policyFloor = undefined;
				policyCeiling = undefined;
				policyHold = false;
				policyXhighAsMax = false;
				logger.debug("auto-thinking: policy failed; using core policy", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		const policyMax = policyXhighAsMax && getSupportedEfforts(model).includes(Effort.Max) &&
			!getSupportedEfforts(model).includes(Effort.XHigh);
		if (beginTurn && previousLoad.started && (holdSource === "prefix" || holdSource === "notice")) this.#autoLoad = previousLoad;
		if (makerEffort) {
			policyFloor = makerEffort.start;
			const supported = getSupportedEfforts(model);
			const promoteMax = policyXhighAsMax && supported.includes(Effort.Max) && !supported.includes(Effort.XHigh);
			policyCeiling = promoteMax ? undefined : makerEffort.max;
		}
		policyHold ||= firstRouted || options?.agentOrigin === true;
		let resolved: Effort | undefined;
		if (agentHold) {
			resolved = this.#thinkingLevel as Effort | undefined;
		} else if (options?.escalate) {
			const ceiling = policyCeiling ?? (policyMax || cfgProvidersAutoThinkingMaxEffort.get(this.#host.settings) === Effort.Max ? Effort.Max : Effort.XHigh);
			const current = THINKING_EFFORTS.indexOf(this.#thinkingLevel as Effort);
			resolved = getSupportedEfforts(model).find(effort => THINKING_EFFORTS.indexOf(effort) > current &&
				THINKING_EFFORTS.indexOf(effort) <= THINKING_EFFORTS.indexOf(ceiling));
			if (resolved === undefined) return;
		} else if (ultrathink) {
			// The user explicitly asked for maximum thinking; bypass the classifier
			// (and the `providers.autoThinkingMaxEffort` ceiling) and jump straight
			// to the highest supported level for this model.
			resolved = clampAutoThinkingEffort(model, Effort.Max);
		} else if (policyHold) {
			const autoCeiling = policyCeiling ?? (policyMax || cfgProvidersAutoThinkingMaxEffort.get(this.#host.settings) === Effort.Max ? Effort.Max : Effort.XHigh);
			const floorIndex = THINKING_EFFORTS.indexOf(policyFloor ?? cfgProvidersAutoThinkingMinEffort.get(this.#host.settings));
			const ceilingIndex = THINKING_EFFORTS.indexOf(autoCeiling);
			const firstHeld = getSupportedEfforts(model).find(effort => {
				const index = THINKING_EFFORTS.indexOf(effort);
				return index >= floorIndex && index <= ceilingIndex;
			}) ?? resolveProvisionalAutoLevel(model);
			// A session loaded from its file has no in-memory resolution. Once it has a user turn,
			// the level it was working at is the last auto level its transcript recorded, or the
			// provisional level when no change was ever recorded. A new session starts at the floor.
			let recorded: Effort | undefined;
			if (this.#autoResolvedLevel === undefined) {
				let hasUserTurn = false;
				let change: { level?: string | null; auto: boolean } | undefined;
				const branch = this.#host.sessionManager.getBranch();
				for (let index = branch.length - 1; index >= 0 && !(hasUserTurn && change !== undefined); index--) {
					const entry = branch[index];
					if (entry.type === "message" && entry.message.role === "user") hasUserTurn = true;
					else if (change === undefined && entry.type === "thinking_level_change") {
						change = { level: entry.thinkingLevel, auto: entry.configured === AUTO_THINKING };
					}
				}
				if (hasUserTurn) {
					const level = change?.auto ? change.level : undefined;
					recorded = change === undefined
						? resolveProvisionalAutoLevel(model)
						: THINKING_EFFORTS.find(effort => effort === level);
				}
			}
			// A keyword's maximum bypass applies to that turn, not later holds.
			resolved = raiseToAutoThinkingFloor(
				model,
				this.#autoResolvedLevel === undefined
					? recorded === undefined ? firstHeld : clampAutoThinkingEffort(model, recorded, autoCeiling)
					: clampAutoThinkingEffort(model, this.#autoUncappedLevel ?? this.#autoResolvedLevel, autoCeiling),
				this.#host.settings,
				policyFloor,
				policyMax,
			);
		} else {
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), ModelControls.#AUTO_THINKING_TIMEOUT_MS);
			const usageOwner = {
				sessionId: this.#host.sessionManager.getSessionId(),
				parentId: this.#host.sessionManager.getLeafId(),
			};
			try {
				resolved = await classifyDifficulty(
					{ request: promptText, solutionSpace, context: !options?.raiseOnly && !options?.child && !solutionSpace?.trim() ? this.#autoThinkingContext() : undefined },
					{
						settings: this.#host.settings,
						registry: this.#host.modelRegistry,
						raiseAt,
						onDecision: decision => { classifierDecision = decision; },
						xhighAsMax: policyMax,
						model,
						sessionId: this.#host.sessionId(),
						signal: controller.signal,
						metadataResolver: provider => this.#host.agent.metadataForProvider(provider),
						onUsage: usage => {
							const entryId = this.#host.sessionManager.appendModelUsage(usage, usageOwner);
							if (entryId) usageOwner.parentId = entryId;
						},
						telemetry: this.#host.agent.telemetry,
						...(beginTurn && !options?.child && !options?.agentOrigin && makerEffort === undefined && !solutionSpace?.trim()
							? this.#answerJudgeDeps(model, promptText, generation)
							: {}),
					},
				);
			} catch (error) {
				logger.debug("auto-thinking: classification failed; using fallback level", {
					error: error instanceof Error ? error.message : String(error),
				});
			} finally {
				clearTimeout(timer);
			}
		}

		// Drop the result if the turn was aborted/superseded while classifying, or if another model was
		// selected meanwhile: the classifier chose from this model's levels.
		if (this.#host.promptGeneration() !== generation || !this.#autoThinking || !modelsAreEqual(this.#model, model)) {
			return;
		}
		// CUELO: Auto 판정 기록용 — 확정 직전의 강도.
		const decisionBefore = this.#thinkingLevel;

		const effort = agentHold ? this.#thinkingLevel as Effort | undefined : clampThinkingLevelToCeiling(
			model,
			clampThinkingLevelToCeiling(model, raiseToAutoThinkingFloor(
				model,
				resolved ?? this.#autoResolvedLevel ?? resolveProvisionalAutoLevel(model),
				this.#host.settings,
				policyFloor,
				policyMax,
			), policyCeiling),
			this.thinkingLevelCeilingFor(model),
		);
		if (effort === undefined) return;
		// CUELO: raise-only — 같은 턴의 재판정은 현재보다 높을 때만 반영한다(상태·기록·이벤트 모두 그대로).
		if (
			options?.raiseOnly &&
			this.#thinkingLevel !== undefined &&
			THINKING_EFFORTS.indexOf(effort) <= THINKING_EFFORTS.indexOf(this.#thinkingLevel as Effort)
		) {
			if (policyCeiling !== undefined) {
				this.#autoUncappedLevel = clampThinkingLevelToCeiling(model, this.#autoUncappedLevel ?? this.#autoResolvedLevel, policyCeiling);
			}
			return;
		}
		// CUELO: remember the pre-ceiling resolution so raising the ceiling can restore it.
		if (!agentHold) this.#autoUncappedLevel = clampThinkingLevelToCeiling(model, raiseToAutoThinkingFloor(
			model,
			resolved ??
				(this.#autoResolvedLevel === undefined ? undefined : (this.#autoUncappedLevel ?? this.#autoResolvedLevel)) ??
				resolveProvisionalAutoLevel(model),
			this.#host.settings,
			policyFloor,
			policyMax,
		), policyCeiling);
		if (!agentHold) this.#resolveAutoThinkingLevel(effort);
		// CUELO: Auto 판정 기록 — 분류 결과와 적용 강도를 컨텍스트 밖 custom 항목으로 남긴다.
		try {
			this.#host.sessionManager.appendCustomEntry("auto-thinking-decision", {
				path: options?.escalate ? "escalate" : ultrathink ? "ultrathink" : policyHold ? "hold" : resolved === undefined ? "fallback" : "classifier",
				classifier: ultrathink || policyHold ? null : (resolved ?? null),
				floor: policyFloor ?? null,
				ceiling: policyCeiling ?? null,
				sessionCeiling: this.thinkingLevelCeilingFor(model) ?? null,
				applied: effort,
				changed: decisionBefore !== effort,
				raiseOnly: options?.raiseOnly === true,
				probabilities: classifierDecision?.probabilities ?? null,
				argmax: classifierDecision?.argmax ?? null,
				raiseAt,
				chosen: classifierDecision?.chosen ?? null,
				contextUsed: classifierDecision?.contextUsed ?? false,
				agentOrigin: options?.agentOrigin === true || holdSource === "agent",
				...(holdSource === "prefix" || holdSource === "notice" ? { holdSource } : {}),
				...(options?.escalate ? { counters: options.escalate } : {}),
			});
		} catch (error) {
			logger.warn("auto-thinking: decision record failed", { error: error instanceof Error ? error.message : String(error) });
		}
	}

	/**
	 * Apply a `chillax` keyword in `promptText`: drop effort to the model's
	 * lowest supported level from the next request on. Only models that take
	 * per-message effort qualify — they switch effort between steps without
	 * rewriting the cached prefix, so a steer relaxes the running turn. In auto
	 * mode the floor is this turn's resolution (later prompts reclassify); a
	 * pinned level is re-pinned lower, never raised, and off stays off.
	 * @returns Whether the keyword applied, so auto classification must not run for the turn.
	 */
	applyChillax(promptText: string): boolean {
		if (this.#autoThinking && Reflect.has(this.#host.settings, Symbol.for("cuelo.makerEffort"))) return false;
		if (!this.#host.magicKeywordEnabled("chillax") || !containsMagicKeyword(promptText, "chillax")) return false;
		const model = this.#model;
		if (!model?.reasoning || !takesPerMessageEffort(model)) return false;
		const floor = minimumSupportedEffort(model);
		if (floor === undefined) return false;
		this.#holdLocalStepGeneration = this.#host.promptGeneration();
		this.#effortRevision++;
		this.#clearLocalEffortStep();
		if (this.#autoThinking) {
			// CUELO: chillax is this turn's pre-ceiling auto resolution.
			this.#autoUncappedLevel = floor;
			this.#resolveAutoThinkingLevel(floor);
			return true;
		}
		const current = toReasoningEffort(this.#thinkingLevel);
		if (current !== undefined && THINKING_EFFORTS.indexOf(floor) < THINKING_EFFORTS.indexOf(current)) {
			this.setThinkingLevel(floor);
		}
		return true;
	}

	/** CUELO answer route: the configured route for a human Main turn on the session's default-role model. */
	#answerRouteFor(model: Model, request: string): { model: string; question: Parameters<typeof classifyAnswerTurn>[1] } | undefined {
		try {
			const policy = Reflect.get(globalThis, Symbol.for("cuelo.answerRoute"));
			if (typeof policy !== "function") return undefined;
			const route = policy({ provider: model.provider, modelId: model.id, request });
			if (!route || typeof route.model !== "string" || route.question?.type !== "choice") return undefined;
			// A model the user switched this session to is theirs; only the default-role model is routed.
			const defaultModel = this.resolveRoleModel("default");
			return defaultModel && modelsAreEqual(defaultModel, model) ? route : undefined;
		} catch (error) {
			logger.debug("answer-route: ignoring failed route policy", { error: error instanceof Error ? error.message : String(error) });
			return undefined;
		}
	}

	#answerJudgeDeps(model: Model, request: string, generation: number): { answerQuestion?: Parameters<typeof classifyAnswerTurn>[1]; onAnswer?: (answer: AnswerTurnChoice) => void } {
		const route = this.#answerRouteFor(model, request);
		return route ? { answerQuestion: route.question, onAnswer: answer => { this.#answerChoice = { ...answer, generation }; } } : {};
	}

	/** CUELO answer route: true while a routed turn's model is live; the session then refuses model fallback. */
	get answerRouteActive(): boolean {
		return this.#answerRoute !== undefined && modelsAreEqual(this.#model, this.#answerRoute.target);
	}

	/** CUELO answer route: every assistant message the routed run appended must carry the routed model's identity. */
	answerRouteIdentityFailure(messages: readonly { role: string; provider?: string; model?: string }[], prior: ReadonlySet<object>): string | undefined {
		const route = this.#answerRoute;
		if (!route) return undefined;
		const target = route.target.provider + "/" + route.target.id;
		for (const message of messages) {
			if (message.role !== "assistant" || prior.has(message)) continue;
			const answered = message.provider + "/" + message.model;
			if (answered !== target) return "Answer route: " + target + " had to answer this question, but " + answered + " answered. Treat that answer as unverified.";
		}
		return undefined;
	}

	/**
	 * CUELO answer route: move a human Main turn the judge labels `answer` to the configured model. Uses the label
	 * batched into this turn's auto-thinking request; a pinned-effort session asks one standalone judge question. An
	 * auto session whose classification gave no label is not routed. Returns a
	 * user-visible error when the configured model cannot take the turn; it never answers on another model.
	 */
	async routeAnswerTurn(promptText: string, generation: number, signal?: AbortSignal): Promise<string | undefined> {
		const batched = this.#answerChoice?.generation === generation ? this.#answerChoice : undefined;
		this.#answerChoice = undefined;
		const model = this.#model;
		const route = model ? this.#answerRouteFor(model, promptText) : undefined;
		if (!model || !route) return undefined;
		let answer: AnswerTurnChoice | undefined = batched;
		const local = this.#localAnswer;
		this.#localAnswer = undefined;
		if (!answer && local?.generation === generation && local.model === model) answer = await local.pending;
		const usedLocalEffort = local?.generation === generation && local.model === model;
		if (!answer && !this.#autoThinking) answer = await this.#judgeAnswerOnly(model, promptText, route.question, signal);
		if (this.#host.promptGeneration() !== generation || !modelsAreEqual(this.#model, model) || answer?.choice !== "answer") return undefined;
		const failure = (reason: string) =>
			"Answer route: " + route.model + " must answer this question, but " + reason + ". The question was not sent to another model.";
		const slash = route.model.indexOf("/");
		const target = this.#host.modelRegistry.find(route.model.slice(0, slash), route.model.slice(slash + 1));
		if (!target) return failure("it is not in the model registry");
		const auto = this.#autoThinking;
		const previousLevel = auto ? undefined : this.#thinkingLevel;
		const classified = this.#autoUncappedLevel ?? this.#autoResolvedLevel;
		try {
			await this.setModelTemporary(target, undefined, { ephemeral: true }, "automatic");
		} catch (error) {
			return failure(error instanceof Error ? error.message : String(error));
		}
		if (!modelsAreEqual(this.#model, target)) return failure("the model switch did not land");
		this.#answerRoute = { previous: model, previousLevel, target };
		if (auto && (!usedLocalEffort || localEffortRoute(target)) && target.reasoning && getSupportedEfforts(target).length > 0) {
			// Keep this turn's classification and apply the routed model's own floor and cap.
			const levels: readonly string[] = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh];
			let floor: Effort | undefined;
			let ceiling: Effort | undefined;
			try {
				const policy = Reflect.get(globalThis, Symbol.for("cuelo.autoThinkingPolicy"));
				const decision = typeof policy === "function"
					? policy({ provider: target.provider, modelId: target.id, supportedEfforts: getSupportedEfforts(target), localRoute: localEffortRoute(target) !== undefined, request: promptText, raiseOnly: false, child: false, agentOrigin: false })
					: undefined;
				if (levels.includes(decision?.floor)) floor = decision.floor;
				if (levels.includes(decision?.ceiling)) ceiling = decision.ceiling;
			} catch (error) {
				logger.debug("answer-route: effort policy failed", { error: error instanceof Error ? error.message : String(error) });
			}
			const effort = clampThinkingLevelToCeiling(
				target,
				clampThinkingLevelToCeiling(target, raiseToAutoThinkingFloor(
					target,
					classified === undefined ? resolveProvisionalAutoLevel(target) : clampAutoThinkingEffort(target, classified),
					this.#host.settings,
					floor,
				), ceiling),
				this.thinkingLevelCeilingFor(target),
			);
			if (effort !== undefined) {
				this.#autoUncappedLevel = effort;
				this.#resolveAutoThinkingLevel(effort);
			}
		}
		try {
			this.#host.sessionManager.appendCustomEntry("answer-route", {
				from: model.provider + "/" + model.id,
				model: route.model,
				path: batched ? "batched" : "standalone",
				probability: answer.probability,
				thinkingLevel: this.#thinkingLevel ?? null,
			});
		} catch (error) {
			logger.warn("answer-route: record failed", { error: error instanceof Error ? error.message : String(error) });
		}
		return undefined;
	}

	async #judgeAnswerOnly(model: Model, promptText: string, question: Parameters<typeof classifyAnswerTurn>[1], signal?: AbortSignal): Promise<AnswerTurnChoice | undefined> {
		const controller = new AbortController();
		const abort = () => controller.abort();
		signal?.addEventListener("abort", abort, { once: true });
		const timer = setTimeout(abort, ModelControls.#AUTO_THINKING_TIMEOUT_MS);
		const usageOwner = { sessionId: this.#host.sessionManager.getSessionId(), parentId: this.#host.sessionManager.getLeafId() };
		try {
			return await classifyAnswerTurn({ request: promptText, context: this.#autoThinkingContext() }, question, {
				settings: this.#host.settings,
				registry: this.#host.modelRegistry,
				model,
				sessionId: this.#host.sessionId(),
				signal: controller.signal,
				metadataResolver: provider => this.#host.agent.metadataForProvider(provider),
				onUsage: usage => {
					const entryId = this.#host.sessionManager.appendModelUsage(usage, usageOwner);
					if (entryId) usageOwner.parentId = entryId;
				},
				telemetry: this.#host.agent.telemetry,
			});
		} catch (error) {
			logger.debug("answer-route: classification failed; the turn stays on the session model", {
				error: error instanceof Error ? error.message : String(error),
			});
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", abort);
		}
		return undefined;
	}

	/** CUELO answer route: give the next prompt back to the model a routed turn replaced. */
	async restoreAnswerRoute(): Promise<void> {
		const route = this.#answerRoute;
		this.#answerChoice = undefined;
		if (!route) return;
		// Keep the record until the switch lands, so a failed restore is retried by the next prompt.
		if (modelsAreEqual(this.#model, route.target)) {
			await this.setModelTemporary(route.previous, route.previousLevel, { ephemeral: true }, "automatic");
		}
		this.#answerRoute = undefined;
	}

	/**
	 * Settle auto on the level a starting run thinks at when no classification
	 * resolved it (IRC wakes, resumed runs, agent-originated and synthetic turns),
	 * so readers stop showing auto as pending while the agent runs at a concrete
	 * level. The next user turn still reclassifies.
	 */
	settleAutoThinkingLevel(): void {
		if (!this.#autoThinking || this.#autoResolvedLevel !== undefined) return;
		const model = this.#model;
		const saved = model && localEffortRoute(model) ? this.#savedLocalEffort(model) : undefined;
		const effort = saved ?? toReasoningEffort(this.#thinkingLevel);
		if (effort !== undefined) this.#resolveAutoThinkingLevel(effort);
	}

	/** Publish `effort` as the turn's auto resolution; the transcript records only a changed level. */
	#resolveAutoThinkingLevel(effort: Effort): void {
		const shouldPersistResolution = this.#thinkingLevel !== effort;
		this.#autoResolvedLevel = effort;
		this.#thinkingLevel = effort;
		this.#applyThinkingLevelToAgent(effort);
		if (shouldPersistResolution) {
			this.#host.sessionManager.appendThinkingLevelChange(effort, AUTO_THINKING);
		}
		this.#host.emit({
			type: "thinking_level_changed",
			thinkingLevel: effort,
			configured: AUTO_THINKING,
			resolved: effort,
		});
	}

	/**
	 * True when the active model's family has selected `priority` or `ultrafast`.
	 * Returns false when there is no model or service-tier family, e.g. Fireworks
	 * (which has its own Providers › Fireworks Tier toggle).
	 *
	 * For "is a fast tier actually applied to the next request?" use
	 * {@link isFastModeActive} instead.
	 */
	isFastModeEnabled(): boolean {
		const model = this.#model;
		if (!model) return false;
		const family = serviceTierFamily(model);
		const tier = family ? this.#serviceTierByFamily[family] : undefined;
		if (model.provider === "stencil" && !shouldSendServiceTier(tier, model)) return false;
		return tier === "priority" || tier === "ultrafast";
	}

	/**
	 * True when `setFastMode(true)` can select `priority` for the active model and
	 * that tier reaches its requests, by the same rule as the `:fast` speed suffix.
	 * Turning Fast off does not depend on it.
	 */
	isFastModeSupported(): boolean {
		return this.#model !== undefined && realizesServiceTierSetting("priority", this.#model);
	}

	/** True when the active model's OpenAI family is set to `ultrafast`. */
	isUltrafastModeEnabled(): boolean {
		const model = this.#model;
		return (
			model !== undefined &&
			serviceTierFamily(model) === "openai" &&
			this.#serviceTierByFamily.openai === "ultrafast" &&
			(model.provider !== "stencil" || shouldSendServiceTier("ultrafast", model))
		);
	}

	/**
	 * True when a fast tier is actually realized on the wire for the currently
	 * selected model: `priority` (OpenAI/Google `service_tier`, direct Anthropic
	 * fast mode, or Fireworks priority), or `ultrafast` where the model offers
	 * it. Returns false for tiers the active model can't realize and when no
	 * model is selected.
	 */
	isFastModeActive(): boolean {
		const model = this.#model;
		if (!model) return false;
		// A fast-mode SKU sends Fast whatever the tier, so only the endpoint's fallback latch turns it off.
		if (!anthropicForcesFastMode(model)) {
			if (!this.#realizedFastTier(model, this.#serviceTierByFamily)) return false;
			const family = serviceTierFamily(model);
			if (family && this.#withheldTierFamilies.has(family)) return false;
		}
		return !isAnthropicFastModeFallbackDisabled(this.#host.providerSessionState, model);
	}

	/**
	 * The fast tier a fresh session on `model` would realize from `tier.*` settings,
	 * ignoring live session toggles. Feeds the next launch's startup status prepaint.
	 */
	configuredFastTier(model: Model): FastServiceTier | undefined {
		return this.#realizedFastTier(model, cfgTiers.get(this.#host.settings));
	}

	#realizedFastTier(model: Model, tiers: ServiceTierByFamily): FastServiceTier | undefined {
		const tier = serviceTierForModel(this.#host.settings, model, tiers);
		if (tier === "ultrafast") return shouldSendServiceTier(tier, model) ? tier : undefined;
		return realizesPriorityServiceTier(tier, model) ? "priority" : undefined;
	}

	/**
	 * Effective wire service-tier for a request to `model`. Fireworks models take
	 * the Priority serving path only when the Providers › Fireworks Tier setting
	 * is `"priority"` (and never for `-fast` variants, whose Fast serving path is
	 * mutually exclusive with Priority). Every other model resolves the live
	 * per-family tier map down to the entry for its family.
	 */
	effectiveServiceTier(model: Model | undefined = this.#model): ServiceTier | undefined {
		return model ? serviceTierForModel(this.#host.settings, model, this.#serviceTierByFamily) : undefined;
	}

	/** The live per-family tier map, or `null` when empty (for session persistence). */
	serviceTierEntry(): ServiceTierByFamily | null {
		return Object.keys(this.#serviceTierByFamily).length > 0 ? this.#serviceTierByFamily : null;
	}

	/**
	 * Record whether the latest turn on `model` ran without its service tier
	 * because the account that served it does not offer one. Returns whether
	 * that is a change, so the session announces each transition once.
	 */
	noteServiceTierWithheld(model: Model, withheld: boolean): boolean {
		const family = serviceTierFamily(model);
		if (!family || this.#withheldTierFamilies.has(family) === withheld) return false;
		if (withheld) this.#withheldTierFamilies.add(family);
		else this.#withheldTierFamilies.delete(family);
		return true;
	}

	/**
	 * Forget the provider refusals recorded for `tier` on `model`, so turning a
	 * fast tier on again probes every credential afresh instead of waiting out
	 * a cooldown the user may have just fixed (usage credits enabled, plan
	 * upgraded).
	 */
	#rearmServiceTier(model: Model, tier: ServiceTier): void {
		void this.#host.modelRegistry.authStorage.limits.rearmServiceTier(model.provider, tier, model.id).catch(error => {
			logger.debug("Service tier re-arm failed", { provider: model.provider, tier, error: String(error) });
		});
	}

	/** Set one family's tier (or clear it with `undefined`); persists the change. */
	setServiceTierFamily(family: ServiceTierFamily, tier: ServiceTier | undefined): void {
		this.#withheldTierFamilies.delete(family);
		if (this.#serviceTierByFamily[family] === tier) return;
		const next: ServiceTierByFamily = { ...this.#serviceTierByFamily };
		if (tier) next[family] = tier;
		else delete next[family];
		this.#applyServiceTierByFamily(next);
	}

	/** Replace the whole per-family tier map; persists + re-arms Anthropic fast mode. */
	#applyServiceTierByFamily(next: ServiceTierByFamily): void {
		// Re-arming Anthropic priority clears the per-session fast-mode auto-disable
		// so the next request actually carries `speed: "fast"` again.
		if (next.anthropic === "priority" && this.#serviceTierByFamily.anthropic !== "priority") {
			clearAnthropicFastModeFallback(this.#host.providerSessionState);
		}
		this.#serviceTierByFamily = next;
		this.#host.sessionManager.appendServiceTierChange(this.serviceTierEntry());
	}

	/**
	 * Sets the active model family's tier to `priority`, or clears its fast tier
	 * (`priority` or `ultrafast`) when disabling.
	 * Returns `false` when the model has no service-tier family, or when enabling
	 * would not change its requests ({@link isFastModeSupported}), so callers can
	 * report that fast mode is unavailable instead of claiming success.
	 */
	setFastMode(enabled: boolean): boolean {
		const model = this.#model;
		const family = model ? serviceTierFamily(model) : undefined;
		if (!model || !family) return false;
		if (!enabled) {
			const tier = this.#serviceTierByFamily[family];
			if (tier === "priority" || tier === "ultrafast") this.setServiceTierFamily(family, undefined);
			return true;
		}
		if (!this.isFastModeSupported()) return false;
		if (family === "anthropic" && this.#serviceTierByFamily.anthropic === "priority") {
			clearAnthropicFastModeFallback(this.#host.providerSessionState);
		}
		this.#rearmServiceTier(model, "priority");
		this.setServiceTierFamily(family, "priority");
		return true;
	}

	/**
	 * Sets the OpenAI family to `ultrafast`. Enabling requires the active model
	 * to realize the tier (first-party OpenAI, or a Codex model whose discovery
	 * advertises it) or at least the `priority` fallback the selection resolves
	 * to on a model without Ultrafast; otherwise the tier is left unchanged and
	 * `false` is returned. Disabling clears only an `ultrafast` selection.
	 */
	setUltrafastMode(enabled: boolean): boolean {
		const model = this.#model;
		if (!enabled) {
			if (this.#serviceTierByFamily.openai === "ultrafast") this.setServiceTierFamily("openai", undefined);
			return true;
		}
		if (!model || !realizesServiceTierSetting("ultrafast", model)) return false;
		this.#rearmServiceTier(model, shouldSendServiceTier("ultrafast", model) ? "ultrafast" : "priority");
		this.setServiceTierFamily("openai", "ultrafast");
		return true;
	}

	/**
	 * Set the active model family's tier from a `:<speed>` suffix (`/model opus:fast`); `std` clears it.
	 * Returns false, leaving tiers unchanged, when the model cannot run the speed.
	 */
	setModelSpeed(speed: ModelSpeed): boolean {
		const model = this.#model;
		const family = model ? serviceTierFamily(model) : undefined;
		if (!model || !family || !supportedModelSpeeds(model).includes(speed)) return false;
		if (speed === "fast") return this.setFastMode(true);
		if (speed === "ultrafast") return this.setUltrafastMode(true);
		this.setServiceTierFamily(family, serviceTierSettingToTier(MODEL_SPEED_TIERS[speed]));
		return true;
	}

	toggleFastMode(): boolean {
		if (!this.setFastMode(!this.isFastModeEnabled())) return false;
		return this.isFastModeEnabled();
	}

	/**
	 * Get available thinking levels for current model.
	 */
	getAvailableThinkingLevels(): ReadonlyArray<Effort> {
		if (!this.#model) return [];
		return getSupportedEfforts(this.#model);
	}
}
