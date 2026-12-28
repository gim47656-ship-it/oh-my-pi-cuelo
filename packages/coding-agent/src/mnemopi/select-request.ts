// HANSE: listwise memory selection
/** Sends one memory selection request to the `judge` role under the session's credentials and cost gate. */
import { withCredentialRedaction } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { extractTextContent } from "../commit/utils";
import { cfgSecretsEnabled, isSecretsScannerEnabled } from "../secrets/settings";
import type { AgentSession } from "../session/agent-session";
import { journalCompletion } from "../session/model-usage-journal";
import { completeSideRequest } from "../session/side-request";
import type { SelectionRequest } from "./select";

const ROLE = "judge";

export async function requestSelection(
	session: AgentSession,
	{ step, systemPrompt, prompt, maxTokens }: Parameters<SelectionRequest>[0],
	signal: AbortSignal,
	onText?: (text: string) => void,
): Promise<string> {
	const { settings } = session;
	// The candidate list repeats stored memories, so only the usage is journaled.
	const journal = journalCompletion(session.sessionManager, {
		purpose: `memory-select:${step}`,
		role: ROLE,
		usageOnly: true,
	});
	const response = await withCredentialRedaction(isSecretsScannerEnabled(cfgSecretsEnabled.get(settings)), () =>
		completeSideRequest(
			{
				settings,
				modelRegistry: session.modelRegistry,
				sessionId: () => session.sessionId,
				telemetry: () => session.agent.telemetry,
				costGate: () => session.costGate,
				getSessionProvider: () => session.model?.provider,
				prepareStreamOptions: (options, provider) => session.prepareSimpleStreamOptions(options, provider),
				onUsage: reply => journal?.(reply),
			},
			{
				role: ROLE,
				systemPrompt,
				prompt,
				maxTokens,
				temperature: 0,
				routingSessionId: `${session.sessionId}-memory-select`,
				oneshotKind: "memory_select",
				onText,
			},
			signal,
		),
	);
	if (!response) throw new Error("memory selection: the judge role has no usable model");
	return extractTextContent(response);
}
