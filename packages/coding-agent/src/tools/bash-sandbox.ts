import * as path from "node:path";
import { prepareCueloSandboxEnv } from "@oh-my-pi/pi-utils/env";
import type { Settings } from "../config/settings";
import { cfgSandboxEnabled } from "../exec/settings";

/** Carries the sandboxed console's shell seed to its inner Bash, which unsets it before the command runs. */
const SEED_ENV = "CUELO_PTY_SEED";

/** Wrap the real shell-worker argv, never the redacted console title. */
export function interactiveBashSandbox(settings: Settings, cwd: string, scoped: boolean) {
	if (process.platform !== "linux") return undefined;
	const force = cfgSandboxEnabled.get(settings);
	const { shell, env } = settings.getShellConfig();
	const application = force ? path.join(settings.getAgentDir(), "sandbox/bash") : shell;
	if (!/[/\\]sandbox[/\\]bash$/.test(application)) return undefined;
	// A directory scope disables nested user namespaces. Never drop either requested boundary.
	if (scoped) throw new Error("Interactive Bash cannot combine the CUELO sandbox with a Maker scope.");
	return (child: { application: string; args: string[] }, exports: Record<string, string>, seed?: { file: string; script: string }) => {
		const launchEnv = prepareCueloSandboxEnv(exports, cwd, settings.getAgentDir(), env.HOME ?? process.env.HOME ?? "", force);
		// The seed holds the session's functions and aliases: other users can read argv (/proc/<pid>/cmdline),
		// but only the owner can read the environment, and the variable is unset before the command runs.
		// A copy keeps the seed out of the caller's `exports`.
		const childEnv = seed ? { ...launchEnv, [SEED_ENV]: seed.script } : launchEnv;
		return {
			application,
			args: [
				"-c",
				// The sandbox overlays /tmp. Recreate the snapshot there before the embedded shell opens it.
				// umask 077 stays inside the subshell: it protects the seed file, not the user's command.
				seed
					? `(umask 077; set -C; printf "%s" "$${SEED_ENV}" > "$1") || exit 126; unset ${SEED_ENV}; shift; exec "$@"`
					: 'exec "$@"',
				"cuelo-pty",
				...(seed ? [seed.file] : []),
				child.application,
				...child.args,
			],
			env: childEnv,
		};
	};
}
