import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	getManagedSkillsDir,
	writeManagedSkill,
	writeManagedSkillScript,
} from "@oh-my-pi/pi-coding-agent/autolearn/managed-skills";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";

const ORIGINAL = "print('saved')\n";
const REPLACEMENT = "print('replacement')\n";

function enospc(): NodeJS.ErrnoException {
	return Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
}

describe("writeManagedSkillScript replacement", () => {
	let tempHome: string;
	let originalAgentDir: string;

	beforeEach(async () => {
		originalAgentDir = getAgentDir();
		tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "omp-skill-script-replace-"));
		setAgentDir(path.join(tempHome, ".omp", "agent"));
		await writeManagedSkill({
			action: "create",
			name: "tool-kit",
			description: "d",
			body: "b",
			origin: { generator: "manage_skill" },
		});
		await writeManagedSkillScript({ name: "tool-kit", script: "run.py", content: ORIGINAL });
	});

	afterEach(async () => {
		setAgentDir(originalAgentDir);
		await removeWithRetries(tempHome);
	});

	it("keeps the saved script intact when writing the replacement fails", async () => {
		const scriptsDir = path.join(getManagedSkillsDir(), "tool-kit", "scripts");
		const file = path.join(scriptsDir, "run.py");
		// Fail every write of the replacement bytes, whichever write path the implementation uses.
		const probe = await fs.open(file, "r");
		const handleProto = Object.getPrototypeOf(probe) as { writeFile: (...args: unknown[]) => Promise<void> };
		await probe.close();
		const originalHandleWrite = handleProto.writeFile;
		const handleWrite = spyOn(handleProto, "writeFile").mockImplementation(function (this: unknown, ...args) {
			if (args[0] === REPLACEMENT) return Promise.reject(enospc());
			return originalHandleWrite.apply(this, args);
		});
		const originalFsWrite = fs.writeFile;
		const fsWrite = spyOn(fs, "writeFile").mockImplementation((...args: Parameters<typeof fs.writeFile>) => {
			if (args[1] === REPLACEMENT) return Promise.reject(enospc());
			return originalFsWrite(...args);
		});
		try {
			await expect(
				writeManagedSkillScript({ name: "tool-kit", script: "run.py", content: REPLACEMENT }),
			).rejects.toThrow("ENOSPC");
		} finally {
			handleWrite.mockRestore();
			fsWrite.mockRestore();
		}
		expect(await Bun.file(file).text()).toBe(ORIGINAL);
		expect(await fs.readdir(scriptsDir)).toEqual(["run.py"]);
	});

	it("replaces the saved script and keeps its file mode", async () => {
		const file = path.join(getManagedSkillsDir(), "tool-kit", "scripts", "run.py");
		await fs.chmod(file, 0o750);
		expect(await writeManagedSkillScript({ name: "tool-kit", script: "run.py", content: REPLACEMENT })).toEqual({
			path: file,
			created: false,
		});
		expect(await Bun.file(file).text()).toBe(REPLACEMENT);
		expect((await fs.stat(file)).mode & 0o777).toBe(0o750);
		expect(await fs.readdir(path.dirname(file))).toEqual(["run.py"]);
	});
});
