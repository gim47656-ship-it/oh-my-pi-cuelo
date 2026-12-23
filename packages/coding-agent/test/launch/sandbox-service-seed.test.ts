import { afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { serviceLogs, startService } from "@oh-my-pi/pi-coding-agent/launch/services";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { cfgLaunchEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { IsolatedDaemon } from "../fixtures/daemon-harness";

let tempDir: string;
let session: ToolSession;

beforeEach(async () => {
	tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "sandbox-service-seed-")));
	// A stand-in for the CUELO sandbox wrapper: the service path selects it by its `sandbox/bash` name.
	const wrapper = path.join(tempDir, "sandbox", "bash");
	await fs.mkdir(path.dirname(wrapper), { recursive: true });
	await fs.writeFile(wrapper, '#!/bin/bash\nexec /bin/bash "$@"\n', { mode: 0o755 });
	session = {
		cwd: tempDir,
		hasUI: false,
		skills: [],
		getSessionFile: () => null,
		settings: Settings.isolated({ "bashInterceptor.enabled": false, shellPath: wrapper }),
		getClientBridge: () => undefined,
	} as unknown as ToolSession;
	cfgLaunchEnabled.override(session.settings, true);
});

afterEach(async () => {
	await fs.rm(tempDir, { recursive: true, force: true });
});

it.skipIf(process.platform !== "linux")(
	"a sandbox-shell service keeps its seed script and URL working directory",
	async () => {
		const work = path.join(tempDir, "url-root", "work");
		await fs.mkdir(work, { recursive: true });
		await fs.writeFile(path.join(work, "in.txt"), "inside\n");
		const daemon = await IsolatedDaemon.create();
		try {
			const started = await startService(session, {
				name: "sandbox-seed",
				seed: `urlmap 'local://' '${path.join(tempDir, "url-root")}'\nexport CUELO_SEED_TEST=ready\n`,
				cwd: "local://work",
				command: 'printf "seed=%s file=%s\\n" "${CUELO_SEED_TEST:-missing}" "$(cat in.txt)"; sleep 30',
				pty: false,
				ready: { log: "seed=", timeout: 20 },
			});
			daemon.track(...started.daemon.pids);
			expect(await serviceLogs(session, "sandbox-seed")).toContain("seed=ready file=inside");
		} finally {
			await daemon.dispose();
		}
	},
	30_000,
);
