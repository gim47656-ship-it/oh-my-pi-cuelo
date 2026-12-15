/**
 * Per-prompt difficulty classifier for the `auto` thinking level.
 *
 * Asks a {@link ChoiceQuestion} when multiple supported online tiers exist,
 * short-circuiting without a judge request when zero or one tier is available.
 * For task-spawned turns, it considers the delegator's `solutionSpace` alone.
 * It maps the selected level to a concrete {@link Effort} and clamps it into
 * the active model's supported range (never below {@link Effort.Low}).
 * The judge comes from the live `judge` role chain. A local on-device candidate
 * gets the coarser
 * `trivial|moderate|hard` question (3-class is more reliable
 * than 4-way ordinal on sub-2B models), mapped to `low|high|xhigh`.
 *
 * Throws on any failure (no judge, no key, unparseable output, abort/timeout);
 * the caller falls back to a concrete level and continues the turn.
 */
import type { AgentTelemetryConfig } from "@oh-my-pi/pi-agent-core";
import { type ChoiceQuestion, Effort, judgeQuestions, type Model, renderQuestion } from "@oh-my-pi/pi-ai";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import { type JudgmentUsage, resolveJudge, sharedJudgmentCache } from "../judgment";
import questionFile from "../prompts/judge/auto-thinking.json" with { type: "json" };
import { clampAutoThinkingEffort } from "../thinking/levels";
import { preprocessTinyMessage } from "../tiny/message-preproc";

import { cfgProvidersAutoThinkingMaxEffort } from "../session/settings";

type Level = "low" | "medium" | "high" | "xhigh" | "max";
type Bucket = "trivial" | "moderate" | "hard";

const LEVEL_EFFORT: Record<Level, Effort> = {
	low: Effort.Low,
	medium: Effort.Medium,
	high: Effort.High,
	xhigh: Effort.XHigh,
	max: Effort.Max,
};

const BUCKET_EFFORT: Record<Bucket, Effort> = {
	trivial: Effort.Low,
	moderate: Effort.High,
	hard: Effort.XHigh,
};

/**
 * The on-device bucket question, the effort ladder (levels by how open-ended
 * the problem is, `max` last), and the solution-space instructions, which
 * reuse the ladder's levels.
 */
const QUESTIONS = judgeQuestions(questionFile);

/** Questions for one classification input kind: on-device bucket, full ladder, full ladder with `max`. */
interface QuestionSet {
	bucket: ChoiceQuestion<Bucket>;
	level: ChoiceQuestion<Exclude<Level, "max">>;
	/** Offers `max`; used only when the target model exposes that tier. */
	levelWithMax: ChoiceQuestion<Level>;
}

/**
 * Build the question set for one input kind. Only the instructions differ
 * between kinds; every kind shares the ladder's levels and the bucket criteria.
 */
function buildQuestionSet(instructions: string, bucketInstructions: string): QuestionSet {
	const ladder: ChoiceQuestion<Level> = { ...QUESTIONS.level, instructions };
	const { max: _max, ...levels } = ladder.criteria;
	return {
		bucket: { ...QUESTIONS.bucket, instructions: bucketInstructions },
		level: { ...renderQuestion(ladder, {}), criteria: levels },
		levelWithMax: renderQuestion(ladder, { withMax: true }),
	};
}

function isLevel(label: string): label is Level {
	return Object.hasOwn(LEVEL_EFFORT, label);
}

/** The ladder question narrowed to the levels the target model supports. */
interface SupportedLevelQuestion {
	question: ChoiceQuestion;
	levels: Level[];
}

/** Keep the judge's choices aligned with the effort surface the target can use. */
function filterSupportedLevels(
	question: ChoiceQuestion<Level> | ChoiceQuestion<Exclude<Level, "max">>,
	model: Model,
	xhighAsMax = false,
): SupportedLevelQuestion {
	const supported = getSupportedEfforts(model);
	const criteria: Record<string, string | null> = {};
	const levels: Level[] = [];
	for (const [label, rubric] of Object.entries(question.criteria)) {
		if (!isLevel(label) || !(supported.includes(LEVEL_EFFORT[label]) || (xhighAsMax && label === "xhigh"))) continue;
		criteria[label] = rubric;
		levels.push(label);
	}
	return { question: { ...question, criteria }, levels };
}

const REQUEST_QUESTIONS = buildQuestionSet(QUESTIONS.level.instructions, QUESTIONS.bucket.instructions);
const SOLUTION_SPACE_QUESTIONS = buildQuestionSet(
	QUESTIONS.solutionSpace.instructions,
	renderQuestion(QUESTIONS.solutionSpace, {}).instructions,
);

/** The turn to classify. */
export interface DifficultyInput {
	/** The prompt text the agent is about to act on. */
	request: string;
	/**
	 * Delegator's description of how open-ended the subtask is (task `solutionSpace` field).
	 * When non-blank it replaces `request` as the sole classification input.
	 */
	solutionSpace?: string;
	context?: { user?: string; assistant?: string };
}

export interface ClassifyDifficultyDeps {
	raiseAt?: number;
	onDecision?: (decision: { probabilities: Record<string, number> | null; argmax: string; chosen: string; raiseAt: number; contextUsed: boolean }) => void;
	xhighAsMax?: boolean;
	settings: Settings;
	registry: ModelRegistry;
	model: Model;
	sessionId?: string;
	signal?: AbortSignal;
	metadataResolver?: (provider: string) => Record<string, unknown> | undefined;
	onUsage?: (usage: JudgmentUsage) => void;
	telemetry?: AgentTelemetryConfig;
	/** CUELO answer route: asked in the same judge request as the effort question. */
	answerQuestion?: ChoiceQuestion;
	onAnswer?: (answer: AnswerTurnChoice) => void;
}

/** CUELO answer route: the judge's answer-or-work label for one human Main turn. */
export interface AnswerTurnChoice {
	choice: string;
	probability: number | null;
}

function answerChoice(answers: Record<string, unknown>): AnswerTurnChoice | undefined {
	const answer = answers.answer as { choice?: unknown; probabilities?: Record<string, number> | null } | undefined;
	if (typeof answer?.choice !== "string") return undefined;
	const probability = answer.probabilities?.answer;
	return { choice: answer.choice, probability: typeof probability === "number" && Number.isFinite(probability) ? probability : null };
}

function judgeState(input: DifficultyInput): Record<string, unknown> {
	const solutionSpace = input.solutionSpace?.trim();
	const state: Record<string, unknown> = solutionSpace
		? { solution_space: preprocessTinyMessage(solutionSpace) }
		: { request: preprocessTinyMessage(input.request) };
	if (!solutionSpace && input.context) {
		const context = Object.fromEntries(Object.entries(input.context)
			.map(([key, text]) => [key, preprocessTinyMessage(text).slice(0, 400)])
			.filter(([, text]) => text.length > 0));
		if (Object.keys(context).length) state.context = context;
	}
	return state;
}

/**
 * Highest effort this turn's classification may resolve to: the configured
 * ceiling, further limited by what the target model actually exposes. The
 * default keeps `auto` one tier below the top, so only an explicit
 * `ultrathink` reaches {@link Effort.Max}.
 */
function autoEffortCeiling(deps: ClassifyDifficultyDeps): Effort {
	if (cfgProvidersAutoThinkingMaxEffort.get(deps.settings) !== Effort.Max) return Effort.XHigh;
	return getSupportedEfforts(deps.model).includes(Effort.Max) ? Effort.Max : Effort.XHigh;
}

/**
 * Classify `input` and return a concrete effort clamped to `deps.model`,
 * or `undefined` when the model has no controllable effort surface or no
 * supported effort under the active ceiling (auto has nothing to pick — the
 * caller falls back to its provisional auto level).
 * @throws when the backend cannot produce a usable classification.
 */
export async function classifyDifficulty(
	input: DifficultyInput,
	deps: ClassifyDifficultyDeps,
): Promise<Effort | undefined> {
	const judge = resolveJudge({
		settings: deps.settings,
		registry: deps.registry,
		sessionModel: deps.model,
		sessionId: deps.sessionId,
		metadataResolver: deps.metadataResolver,
		purpose: "auto-thinking",
		onUsage: deps.onUsage,
		telemetry: deps.telemetry,
		cache: sharedJudgmentCache(),
	});
	const solutionSpace = input.solutionSpace?.trim();
	const state: Record<string, unknown> = solutionSpace
		? { solution_space: preprocessTinyMessage(solutionSpace) }
		: { request: preprocessTinyMessage(input.request) };
	if (!solutionSpace && input.context) {
		const context = Object.fromEntries(Object.entries(input.context)
			.map(([key, text]) => [key, preprocessTinyMessage(text).slice(0, 400)])
			.filter(([, text]) => text.length > 0));
		if (Object.keys(context).length) state.context = context;
	}
	const answerQuestions = deps.answerQuestion && !solutionSpace ? { answer: deps.answerQuestion } : {};
	const reportAnswer = (answers: Record<string, unknown>) => {
		const answer = answerChoice(answers);
		if (answer) deps.onAnswer?.(answer);
	};
	const questions = solutionSpace ? SOLUTION_SPACE_QUESTIONS : REQUEST_QUESTIONS;
	const options = { signal: deps.signal };
	const supported = getSupportedEfforts(deps.model);
	const xhighAsMax = deps.xhighAsMax === true && supported.includes(Effort.Max) && !supported.includes(Effort.XHigh);
	const levelEffort = (label: Level): Effort => xhighAsMax && label === "xhigh" ? Effort.Max : LEVEL_EFFORT[label];
	const ceiling = xhighAsMax ? Effort.Max : autoEffortCeiling(deps);
	const level = filterSupportedLevels(
		xhighAsMax ? questions.level : ceiling === Effort.Max ? questions.levelWithMax : questions.level,
		deps.model, xhighAsMax,
	);
	const [onlyLevel, ...otherLevels] = level.levels;
	// One eligible tier below Max is the answer every candidate reaches (the local
	// bucket clamps into the same pool), so it needs no judge and no judge credential.
	if (onlyLevel !== undefined && otherLevels.length === 0 && onlyLevel !== "max") return levelEffort(onlyLevel);
	// With no online tier, every candidate lands in the same place: the local
	// bucket's XHigh-capped pool, which is empty (`["max"]`) or holds only a
	// sub-Low tier (`["minimal"]`).
	if (onlyLevel === undefined) return clampAutoThinkingEffort(deps.model, Effort.Low, Effort.XHigh);
	const classified = await judge.withCandidate(async (candidate, kind) => {
		// The 3-bucket local question cannot select `max`, so its ceiling stays at
		// XHigh whatever the setting says — otherwise a sparse ladder would snap its
		// `hard` bucket up to a tier it never chose.
		if (kind === "local") {
			const { answers } = await candidate.judge({ state, questions: { bucket: questions.bucket, ...answerQuestions } }, options);
			reportAnswer(answers);
			deps.onDecision?.({
				probabilities: null, argmax: answers.bucket.choice,
				chosen: xhighAsMax && answers.bucket.choice === "hard" ? Effort.Max : BUCKET_EFFORT[answers.bucket.choice],
				raiseAt: deps.raiseAt ?? 0.5, contextUsed: state.context !== undefined,
			});
			return {
				effort: xhighAsMax && answers.bucket.choice === "hard" ? Effort.Max : BUCKET_EFFORT[answers.bucket.choice],
				ceiling: xhighAsMax ? Effort.Max : Effort.XHigh,
			};
		}
		if (otherLevels.length === 0) return { effort: levelEffort(onlyLevel), ceiling };
		const { answers } = await candidate.judge({ state, questions: { level: level.question, ...answerQuestions } }, options);
		reportAnswer(answers);
		const argmax = level.levels.find(label => label === answers.level.choice);
		let chosen = argmax;
		const raiseAt = deps.raiseAt ?? 0.5;
		const probabilities = answers.level.probabilities;
		// Old/custom candidates may omit probabilities; retain their ordinary choice.
		if (probabilities && level.levels.every(label => Number.isFinite(probabilities[label]) && probabilities[label] >= 0 && probabilities[label] <= 1)) {
			let tail = 0;
			for (let index = level.levels.length - 1; index >= 0; index--) {
				const label = level.levels[index];
				tail += probabilities[label];
				if (tail >= raiseAt) { chosen = label; break; }
			}
		}
		if (chosen === undefined) {
			throw new Error(`auto-thinking: judge chose unsupported level "${answers.level.choice}"`);
		}
		deps.onDecision?.({ probabilities: probabilities ?? null, argmax: answers.level.choice, chosen, raiseAt, contextUsed: state.context !== undefined });
		return { effort: levelEffort(chosen), ceiling };
	}, options);
	// Local bucket choices are unfiltered and may fall below every supported tier.
	// Passing the ceiling prevents snapping upward into an excluded tier.
	return clampAutoThinkingEffort(deps.model, classified.effort, classified.ceiling);
}

/** CUELO answer route: ask only the answer label when auto-thinking did not classify this human turn. */
export async function classifyAnswerTurn(
	input: DifficultyInput,
	question: ChoiceQuestion,
	deps: ClassifyDifficultyDeps,
): Promise<AnswerTurnChoice> {
	const judge = resolveJudge({
		settings: deps.settings,
		registry: deps.registry,
		sessionModel: deps.model,
		sessionId: deps.sessionId,
		metadataResolver: deps.metadataResolver,
		purpose: "answer-route",
		onUsage: deps.onUsage,
		telemetry: deps.telemetry,
		cache: sharedJudgmentCache(),
	});
	const options = { signal: deps.signal };
	return judge.withCandidate(async candidate => {
		const { answers } = await candidate.judge({ state: judgeState(input), questions: { answer: question } }, options);
		const answer = answerChoice(answers);
		if (!answer) throw new Error("answer-route: the judge returned no label");
		return answer;
	}, options);
}
