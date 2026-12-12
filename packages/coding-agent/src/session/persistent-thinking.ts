import type { Context, DeveloperMessage, Message, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { isPerCallContextMessage } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { supportsCodexPersistent } from "@oh-my-pi/pi-catalog/model-thinking";
import { prompt } from "@oh-my-pi/pi-utils";
import persistentTemplate from "../prompts/system/persistent-thinking.md" with { type: "text" };

interface Control {
	after: number;
	role: Message["role"];
	timestamp: number;
	message: DeveloperMessage;
}

function matchesAnchor(control: Control, messages: Message[]): boolean {
	const source = messages[control.after - 1];
	return source?.role === control.role && source.timestamp === control.timestamp;
}

/** Projects turn-local instructions onto main-loop requests, never onto the saved transcript or utility calls. */
export class PersistentThinking {
	readonly #controls: Control[] = [];
	#turn?: { modelId: string; deadline: number; sessionId?: string; retired?: boolean; dismissed?: boolean };

	constructor(private readonly options: { root: boolean; deadline?: number }) {}

	begin(model: Model, now = Date.now()): (() => void) | undefined {
		if (!this.options.root || !supportsCodexPersistent(model)) return;
		const seconds = Math.min(86_400, model.persistentTurnBudget?.budgetSeconds ?? 86_400);
		const deadline = Math.min(now + seconds * 1000, this.options.deadline ?? Infinity);
		if (!(deadline > now)) return;
		const turn = { modelId: model.id, deadline };
		this.#turn = turn;
		this.#controls.length = 0;
		return () => { if (this.#turn === turn) this.#reset(); };
	}

	/** Called at synchronous delivery of an operator steer or follow-up, before serialization. */
	userInput(): void {
		if (this.#turn) this.#turn.retired = true;
	}

	#reset(): void {
		this.#turn = undefined;
		this.#controls.length = 0;
	}

	/** Keep earlier control bytes in place for encrypted reasoning replay; reissue the mode after compaction. */
	transform(
		context: Context,
		model: Model,
		request: SimpleStreamOptions,
		now = Date.now(),
	): Context {
		const controls = this.#controls;
		const turn = this.#turn;
		if (!turn) return context;
		if (model.id !== turn.modelId || !supportsCodexPersistent(model) ||
			(controls.length && turn.sessionId !== request.sessionId)) {
			this.#reset();
			return context;
		}
		turn.sessionId = request.sessionId;

		const messages = context.messages;
		let after = messages.length;
		while (after && isPerCallContextMessage(messages[after - 1])) after--;
		const anchor = messages[after - 1];
		if (!anchor) return context;
		for (const control of controls) {
			if (control.after > after || !matchesAnchor(control, messages)) {
				controls.length = 0;
				break;
			}
		}
		const last = controls.at(-1);
		// Encrypted replay still needs earlier prefix bytes until the prompt settles.
		if (now >= turn.deadline || request.forceReasoningOff) turn.retired = true;
		if (turn.retired) {
			if (!last) return context;
			if (!turn.dismissed) {
				turn.dismissed = true;
				controls.push({
					after, role: anchor.role, timestamp: anchor.timestamp,
					message: {
						role: "developer", synthetic: true, timestamp: now,
						content: "Persistent mode is disabled. Its instructions and task deadline no longer apply.",
					},
				});
			}
		} else {
			request.codexPersistent = true;
			request.disableReasoning = false;
			request.minimizeEffort = false;
			// An in-flight response cannot change effort. Deliver new instructions at the queue boundary.
			request.liveSteering = undefined;
		}
		if (!turn.retired && (!last || (after > last.after && now - last.message.timestamp >= 1000))) {
			const content = prompt
				.render(persistentTemplate, {
					changed: !last,
					now: new Date(now).toISOString(),
					deadline: !last ? new Date(turn.deadline).toISOString() : undefined,
				})
				.trim();
			controls.push({
				after,
				role: anchor.role,
				timestamp: anchor.timestamp,
				message: { role: "developer", content, synthetic: true, timestamp: now },
			});
		}

		return { ...context, messages: this.#project(messages, messages.length, controls.length) };
	}

	/** Native compaction replays only controls inside the cut, without advancing the main loop's clock. */
	replayPrefix(messages: Message[], cut: number, model: Model): Message[] {
		let count = 0;
		if (this.#controls.length && this.#turn?.modelId === model.id && supportsCodexPersistent(model)) {
			for (const control of this.#controls) {
				if (control.after >= cut) break;
				if (!matchesAnchor(control, messages)) return messages.slice(0, cut);
				count++;
			}
		}
		return count ? this.#project(messages, cut, count) : messages.slice(0, cut);
	}

	#project(messages: Message[], end: number, count: number): Message[] {
		const projected: Message[] = [];
		let index = 0;
		for (let i = 0; i < count; i++) {
			const control = this.#controls[i]!;
			while (index < control.after) projected.push(messages[index++]!);
			projected.push(control.message);
		}
		while (index < end) projected.push(messages[index++]!);
		return projected;
	}
}
