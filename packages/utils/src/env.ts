import * as fs from "node:fs";
import * as path from "node:path";
import { parseEnv } from "node:util";
import { getAgentDir, getConfigRootDir, getProjectDir, refreshDirsFromEnv } from "./dirs";
import { homeDir, launchProjectDir } from "./dotenv-pin";
import { isBunTestRuntime } from "./test-runtime";

export * from "./test-runtime";
export * from "./worker-host";

// CUELO: sandbox bootstrap and pinned git routing
interface CueloSandboxGitState { dir: string; common: string; top: string; workspace: string; since: number; roots: Set<string>; topology: Set<string>; pointers: Set<string>; routing: Set<string>; links: Map<string, string>; modes: Map<string, { mode: number; dev: number; ino: number }> }
const cueloSandboxGlobal = globalThis as typeof globalThis & { [key: symbol]: Map<string, CueloSandboxGitState> | undefined };
const cueloSandboxGit = cueloSandboxGlobal[Symbol.for("cuelo.sandbox.git")] ??= new Map<string, CueloSandboxGitState>();
function cueloInside(file: string, root: string): boolean {
	const rel = path.relative(root, file);
	return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}
function cueloGitlinks(top: string, dir: string, common: string): Set<string> {
	const pointers = new Set([path.join(top, ".git")]);
	if (!dir || !common) return pointers;
	const index = Bun.spawnSync(["/usr/bin/git", "--git-dir=" + dir, "--work-tree=" + top, "-c", "core.fsmonitor=false", "ls-files", "--stage", "-z"], { env: { PATH: "/usr/bin:/bin", GIT_COMMON_DIR: common, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
	if (index.exitCode !== 0) throw new Error("CUELO sandbox: cannot enumerate gitlinks safely");
	for (const row of index.stdout.toString().split("\0")) if (row.startsWith("160000 ")) pointers.add(path.join(top, row.slice(row.indexOf("\t") + 1), ".git"));
	return pointers;
}
function cueloRoutingFiles(roots: ReadonlySet<string>): string[] {
	return [...roots].flatMap(root => ["config", "hooks", "commondir", "gitdir", "config.worktree", "objects/info/alternates"].map(name => path.join(root, name)));
}
/** Reads a regular file without blocking: a FIFO or device opened this way returns undefined instead of waiting for a writer. */
function cueloReadRegular(file: string): string | undefined {
	const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
	try {
		return fs.fstatSync(fd).isFile() ? fs.readFileSync(fd, "utf8") : undefined;
	} finally {
		fs.closeSync(fd);
	}
}
/** Whether `gitDir` holds HEAD and objects/ or commondir, the minimum Git needs to treat it as a repository. */
function cueloHasGitMetadata(gitDir: string): boolean {
	const entry = (name: string) => fs.statSync(path.join(gitDir, name), { throwIfNoEntry: false });
	return Boolean(entry("HEAD")?.isFile() && (entry("objects")?.isDirectory() || entry("commondir")?.isFile()));
}
/** A `.git` entry's Git directory: the entry itself (a symlinked one only when it holds Git metadata), or a well-formed gitfile target outside its own worktree that holds Git metadata. */
function cueloGitDir(pointer: string): string | undefined {
	const stat = fs.statSync(pointer, { throwIfNoEntry: false });
	if (!stat) return undefined;
	if (stat.isDirectory()) return !fs.lstatSync(pointer).isSymbolicLink() || cueloHasGitMetadata(pointer) ? pointer : undefined;
	if (!stat.isFile()) return undefined;
	const target = /^gitdir: (.*\S)\s*$/.exec(cueloReadRegular(pointer) ?? "")?.[1];
	if (!target) return undefined;
	const gitDir = path.resolve(path.dirname(pointer), target);
	if (!fs.statSync(gitDir, { throwIfNoEntry: false })?.isDirectory() || cueloInside(fs.realpathSync(path.dirname(pointer)), fs.realpathSync(gitDir))) return undefined;
	return cueloHasGitMetadata(gitDir) ? gitDir : undefined;
}
export function prepareCueloSandboxEnv<T extends Record<string, string | undefined>>(env: T, cwd: string, agentDir: string, home: string, force = false): T {
	for (const name of Object.keys(env)) if (/^(?:LD_|DYLD_|BASH_FUNC_|BUN_|GIT_CONFIG_|GIT_TRACE)|^(?:BASH_ENV|ENV|SHELLOPTS|BASHOPTS|CDPATH|GLOBIGNORE|NODE_OPTIONS|GIT_DIR|GIT_COMMON_DIR|GIT_WORK_TREE|GIT_CONFIG|GIT_INDEX_FILE|GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_OBJECT_DIRECTORIES|GIT_NAMESPACE)$/.test(name)) delete env[name];
	let metadata = cueloSandboxGit.get(cwd);
	if (!metadata) {
		// Kernel birth times trail this clock, so anything that existed before the snapshot is born no later than `since`.
		const since = Date.now();
		const workspace = fs.realpathSync(cwd);
		const gitEnv = { PATH: "/usr/bin:/bin", HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0" };
		const git = Bun.spawnSync(["/usr/bin/git", "-C", workspace, "rev-parse", "--path-format=absolute", "--absolute-git-dir", "--git-common-dir"], { env: gitEnv });
		const paths = git.exitCode === 0 ? git.stdout.toString().trim().split(/\r?\n/) : [];
		const dir = paths[0] ? fs.realpathSync(paths[0]) : "", common = paths[1] ? fs.realpathSync(paths[1]) : "";
		const topResult = dir ? Bun.spawnSync(["/usr/bin/git", "-C", workspace, "rev-parse", "--show-toplevel"], { env: gitEnv }) : undefined;
		const top = topResult?.exitCode === 0 ? fs.realpathSync(topResult.stdout.toString().trim()) : workspace;
		const pointers = cueloGitlinks(top, dir, common);
		pointers.add(path.join(workspace, ".git"));
		const roots = new Set([dir, common].filter(Boolean)), commons = new Set(common ? [common] : []);
		for (const pointer of pointers) if (fs.existsSync(pointer)) {
			if (fs.realpathSync(path.dirname(pointer)) !== path.dirname(pointer)) throw new Error("CUELO sandbox: symlink Git worktree paths require Main's approved escape");
			// Only a .git directory or a gitfile naming a real Git directory is metadata; anything else stays a plain path.
			const gitDir = cueloGitDir(pointer);
			if (!gitDir) continue;
			const canonical = fs.realpathSync(gitDir);
			roots.add(canonical);
			const commonFile = path.join(canonical, "commondir");
			const commonTarget = fs.existsSync(commonFile) ? cueloReadRegular(commonFile)?.trim() : undefined;
			// A commondir naming a directory without Git metadata is not a common Git directory; Git itself rejects it.
			const commonDir = commonTarget ? path.resolve(canonical, commonTarget) : undefined;
			commons.add(commonDir && cueloHasGitMetadata(commonDir) ? fs.realpathSync(commonDir) : canonical);
		}
		for (const value of commons) roots.add(value);
		const topology = new Set<string>();
		for (const root of commons) if (cueloInside(root, workspace) || (common && cueloInside(root, common))) {
			for (const name of ["modules", "worktrees", "objects/info"]) {
				let cursor = root;
				for (const part of name.split("/")) {
					cursor = path.join(cursor, part);
					const stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
					if (stat && !stat.isDirectory()) throw new Error("CUELO sandbox: symlink/non-directory Git topology needs Main's approved escape: " + cursor);
					if (!stat) fs.mkdirSync(cursor);
				}
				topology.add(cursor);
			}
		}
		const routing = new Set([...cueloRoutingFiles(roots), ...pointers].filter(file => fs.lstatSync(file, { throwIfNoEntry: false })));
		const links = new Map<string, string>();
		for (const file of routing) if (fs.lstatSync(file).isSymbolicLink() && (cueloInside(file, workspace) || (common && cueloInside(file, common))) && fs.realpathSync(path.dirname(file)) === path.dirname(file)) links.set(file, fs.readlinkSync(file));
		const modes = new Map<string, { mode: number; dev: number; ino: number }>();
		const directories = new Set([workspace, ...roots]);
		for (const leaf of [...pointers, ...topology, ...routing].map(file => path.dirname(file))) {
			for (let cursor = leaf; cueloInside(cursor, workspace) || (common && cueloInside(cursor, common)); cursor = path.dirname(cursor)) {
				const stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
				if (stat && !stat.isDirectory()) throw new Error("CUELO sandbox: Git metadata ancestors must be real directories");
				if (stat) directories.add(cursor);
				if (cursor === workspace || cursor === common) break;
			}
		}
		for (const root of [...directories].sort((a, b) => a.length - b.length)) if (cueloInside(root, workspace) || (common && cueloInside(root, common))) {
			const stat = fs.lstatSync(root);
			if (!stat.isDirectory()) throw new Error("CUELO sandbox: Git root must be a real directory");
			modes.set(root, { mode: stat.mode & 0o777, dev: stat.dev, ino: stat.ino });
		}
		metadata = { dir, common, top, workspace, since, roots, topology, pointers, routing, links, modes };
		cueloSandboxGit.set(cwd, metadata); cueloSandboxGit.set(workspace, metadata);
	}
	Object.assign(env, { CUELO_SANDBOX_WORKSPACE: metadata.workspace, CUELO_SANDBOX_HOME: home, CUELO_SANDBOX_PROFILE: agentDir, CUELO_SANDBOX_FORCE: force ? "1" : "0", CUELO_SANDBOX_GIT_DIR: metadata.dir, CUELO_SANDBOX_GIT_COMMON: metadata.common, CUELO_SANDBOX_GIT_ROOTS: JSON.stringify([...metadata.roots]), CUELO_SANDBOX_GIT_TOPOLOGY: JSON.stringify([...metadata.topology]), CUELO_SANDBOX_GIT_POINTERS: JSON.stringify([...metadata.pointers]) });
	return env;
}
export function checkCueloSandboxGit(cwd: string): string {
	const metadata = cueloSandboxGit.get(cwd);
	if (!metadata) return "";
	const notices: string[] = [];
	const errors: string[] = [];
	const attempt = (run: () => void) => { try { run(); } catch (error) { errors.push(String(error)); } };
	// Linux O_PATH handles anchor mutations without following attacker-controlled ancestors.
	const directoryFlags = 0x200000 | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
	for (const [directory, pinned] of metadata.modes) attempt(() => {
		const fd = fs.openSync(directory, directoryFlags);
		try {
			const stat = fs.fstatSync(fd);
			if (stat.dev !== pinned.dev || stat.ino !== pinned.ino) throw new Error("Git root identity changed; refusing host mutation: " + directory);
			if ((stat.mode & 0o777) !== pinned.mode) { fs.chmodSync("/proc/self/fd/" + fd, pinned.mode); notices.push("restored metadata directory permissions: " + directory); }
		} finally { fs.closeSync(fd); }
	});
	const quarantine = (file: string, force = false): boolean => {
		if (!force && metadata.routing.has(file)) return false;
		const base = metadata.common && cueloInside(file, metadata.common) ? metadata.common : metadata.workspace;
		if (!cueloInside(file, base)) return false;
		let fd = fs.openSync(base, directoryFlags);
		let originalMode: number | undefined;
		const expose = () => { const mode = fs.fstatSync(fd).mode & 0o777; if ((mode & 0o700) !== 0o700) { fs.chmodSync("/proc/self/fd/" + fd, mode | 0o700); originalMode = mode; } };
		const close = () => { try { if (originalMode !== undefined) fs.chmodSync("/proc/self/fd/" + fd, originalMode); } finally { fs.closeSync(fd); } };
		try {
			const pinned = metadata.modes.get(base), root = fs.fstatSync(fd);
			if (!pinned || root.dev !== pinned.dev || root.ino !== pinned.ino) throw new Error("Git quarantine root identity changed");
			expose();
			const rename = (name: string, destination: string) => {
				const prefix = "/proc/self/fd/" + fd + "/";
				fs.renameSync(prefix + name, prefix + destination);
			};
			let parent = base;
			for (const part of path.relative(base, path.dirname(file)).split(path.sep).filter(Boolean)) {
				const entry = "/proc/self/fd/" + fd + "/" + part, stat = fs.lstatSync(entry, { throwIfNoEntry: false });
				if (!stat) return false;
				if (stat.isSymbolicLink()) { const name = part + ".cuelo-quarantine-" + crypto.randomUUID(); rename(part, name); notices.push("quarantined Git metadata alias: " + path.join(parent, name)); return false; }
				if (!stat.isDirectory()) return false;
				const next = fs.openSync(entry, directoryFlags); close(); fd = next; originalMode = undefined; expose(); parent = path.join(parent, part);
			}
			const name = path.basename(file);
			if (!fs.lstatSync("/proc/self/fd/" + fd + "/" + name, { throwIfNoEntry: false })) return false;
			const destination = name + ".cuelo-quarantine-" + crypto.randomUUID();
			rename(name, destination); notices.push("quarantined newly created Git metadata: " + path.join(parent, destination));
			return true;
		} finally { close(); }
	};
	for (const [file, target] of metadata.links) attempt(() => {
		const stat = fs.lstatSync(file, { throwIfNoEntry: false });
		if (!stat?.isSymbolicLink() || fs.readlinkSync(file) !== target) {
			if (fs.realpathSync(path.dirname(file)) !== path.dirname(file)) throw new Error("CUELO sandbox: refusing to restore a routing link through a changed parent alias");
			if (stat) quarantine(file, true);
			fs.symlinkSync(target, file);
			notices.push("restored pinned Git routing link: " + file);
		}
	});
	for (const file of cueloRoutingFiles(metadata.roots)) attempt(() => { quarantine(file); });
	for (const pointer of metadata.pointers) attempt(() => { quarantine(pointer); });
	// A gitlink staged later may point at a repository that predates the sandbox. `git init` writes config (HEAD when there is
	// no config) even into a .git directory that already existed, so both the entry and that file must predate the snapshot.
	if (!errors.length) attempt(() => {
		for (const pointer of cueloGitlinks(metadata.top, metadata.dir, metadata.common)) {
			if (metadata.pointers.has(pointer)) continue;
			const parent = path.dirname(pointer);
			// An alias the sandbox made is moved away; one that predates the snapshot stays, since only the index changed.
			let alias: fs.Stats | undefined, ancestor = metadata.top;
			for (const part of path.relative(metadata.top, parent).split(path.sep).filter(Boolean)) {
				ancestor = path.join(ancestor, part);
				const stat = fs.lstatSync(ancestor, { throwIfNoEntry: false });
				if (!stat) break;
				if (stat.isSymbolicLink()) { alias = stat; break; }
			}
			if (alias && !(alias.birthtimeMs > 0)) { errors.push("cannot tell whether the sandbox created an alias above staged Git metadata: " + pointer); continue; }
			if (alias && alias.birthtimeMs >= metadata.since) { quarantine(pointer); continue; }
			const stat = fs.lstatSync(pointer, { throwIfNoEntry: false });
			if (!stat) continue;
			const gitDir = cueloGitDir(pointer);
			const marker = gitDir ? fs.lstatSync(path.join(gitDir, "config"), { throwIfNoEntry: false }) ?? fs.lstatSync(path.join(gitDir, "HEAD"), { throwIfNoEntry: false }) : undefined;
			const births = marker ? [stat.birthtimeMs, marker.birthtimeMs] : [stat.birthtimeMs];
			if (births.some(born => !(born > 0))) errors.push("cannot tell whether the sandbox created staged Git metadata: " + pointer);
			else if (births.some(born => born >= metadata.since)) {
				if (alias) errors.push("staged Git metadata was created behind an existing alias: " + pointer);
				else quarantine(pointer);
			}
		}
	});
	if (errors.length) throw new Error("CUELO sandbox: independent Git cleanup completed where safe, but Main's approved escape is required for: " + errors.join("; "));
	return notices.length ? "\nCUELO sandbox: " + notices.join("; ") + ". Intentional git init or new submodule metadata requires Main's approved escape.\n" : "";
}
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Strict shell-identifier shape. Used for dotenv keys we accept into
 * `Bun.env` — those should be referenceable as `$NAME` from POSIX shells,
 * so we reject anything outside `[A-Za-z_][A-Za-z0-9_]*`.
 */
export function isValidEnvName(name: string): boolean {
	return ENV_NAME_RE.test(name);
}

/**
 * The only names that are genuinely unsafe to forward to a native `execve`
 * spawn: empty, containing `=` (would corrupt the `KEY=VALUE` framing) or
 * NUL (terminates the C string mid-entry). Windows ships standard variables
 * whose names contain parentheses (e.g. `ProgramFiles(x86)`, `CommonProgramFiles(x86)`)
 * — those MUST survive the scrub so downstream resolvers (Git Bash discovery
 * in `procmgr.ts`, etc.) can still read them.
 */
export function isSafeEnvName(name: string): boolean {
	return name.length > 0 && !name.includes("=") && !name.includes("\0");
}

export function isSafeEnvValue(value: string): boolean {
	return !value.includes("\0");
}

export function isMacosMallocStackLoggingEnvName(name: string): boolean {
	return name === "MallocStackLogging" || name === "MallocStackLoggingNoCompact";
}

/**
 * True when running inside a WSL (Windows Subsystem for Linux) distribution.
 *
 * WSL reports `linux` for `process.platform`, so the only reliable signal is
 * the `WSL_DISTRO_NAME`/`WSL_INTEROP` variables the interop layer injects.
 * Callers use this to translate Windows drive paths to their `/mnt/<drive>`
 * mounts and to route clipboard access through `powershell.exe`.
 */
export function isWsl(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): boolean {
	return platform === "linux" && Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP);
}

export function filterProcessEnv(env: Record<string, string | undefined>): Record<string, string> {
	const result: Record<string, string> = {};
	for (const key in env) {
		const value = env[key];
		if (
			!isSafeEnvName(key) ||
			isMacosMallocStackLoggingEnvName(key) ||
			value === undefined ||
			!isSafeEnvValue(value)
		) {
			continue;
		}
		result[key] = value;
	}
	return result;
}
/**
 * Git variables that pin a repository location. They describe the checkout the
 * agent process itself was launched from (git hooks, `git --git-dir` wrappers),
 * so forwarding them to a child shell makes `git` ignore the command's `cwd`
 * and mutate the wrong worktree or index. Stripped from child shell envs so git
 * rediscovers the repository from the working directory. Mirrors the
 * `env_remove` list in `crates/vcs/src/git/cli.rs`.
 */
const GIT_REPO_LOCATION_ENV_NAMES = [
	"GIT_DIR",
	"GIT_COMMON_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
] as const;

/**
 * Removes {@link GIT_REPO_LOCATION_ENV_NAMES} from a copied child env in place.
 *
 * Windows environment lookups are case-insensitive, so a block that spells a
 * variable `git_dir` is just as binding there; match case-insensitively on
 * win32 and exactly elsewhere (POSIX env names are case-sensitive).
 */
export function stripGitRepoLocationEnv(
	env: Record<string, string>,
	platform: NodeJS.Platform = process.platform,
): void {
	if (platform !== "win32") {
		for (const name of GIT_REPO_LOCATION_ENV_NAMES) {
			delete env[name];
		}
		return;
	}
	const folded = new Set<string>(GIT_REPO_LOCATION_ENV_NAMES.map(name => name.toLowerCase()));
	for (const key of Object.keys(env)) {
		if (folded.has(key.toLowerCase())) {
			delete env[key];
		}
	}
}

// Bun autoloads the project's dotenv files into `process.env` before user code
// runs — including inside `bun build --compile` binaries — so a snapshot of
// `Bun.env` is only pre-dotenv when autoloading was explicitly disabled. Linux
// keeps the original exec environment in procfs, which is authoritative.
function readLaunchEnv(): ReadonlyMap<string, string> | undefined {
	if (process.platform === "linux") {
		try {
			const values = new Map<string, string>();
			for (const entry of fs.readFileSync("/proc/self/environ", "utf8").split("\0")) {
				const separator = entry.indexOf("=");
				if (separator > 0) values.set(entry.slice(0, separator), entry.slice(separator + 1));
			}
			return values;
		} catch {}
	}
	if (!process.execArgv.includes("--no-env-file")) return undefined;
	const values = new Map<string, string>();
	for (const key in Bun.env) {
		const value = Bun.env[key];
		if (value !== undefined) values.set(key, value);
	}
	return values;
}

const launchEnvValues = readLaunchEnv();
const projectEnvNamesLoadedByOmp = new Set<string>();

function expandDotenvValues(values: Record<string, string>, env: Record<string, string>): Record<string, string> {
	const expanded: Record<string, string> = {};
	for (const key in values) {
		expanded[key] = values[key].replace(
			/(\\)?\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g,
			(match, escaped: string | undefined, braced: string | undefined, bare: string | undefined) => {
				if (escaped) return match.slice(1);
				const name = braced ?? bare;
				if (!name) return match;
				return env[name] ?? expanded[name] ?? "";
			},
		);
	}
	return expanded;
}

function filterChildShellEnvInternal(
	env: Record<string, string | undefined>,
	cwd: string,
	onDotenvValue?: (value: string) => void,
): Record<string, string> {
	const runtimeLaunchEnvValues = env === Bun.env || env === process.env ? launchEnvValues : undefined;
	const result = filterProcessEnv(env);
	const projectEnv = parseEnvFile(path.join(cwd, ".env"));
	const launchNodeEnv = runtimeLaunchEnvValues ? runtimeLaunchEnvValues.get("NODE_ENV") : env.NODE_ENV;
	const nodeEnvName = `.env.${launchNodeEnv || "development"}`;
	const modeEnv = parseEnvFile(path.join(cwd, nodeEnvName));
	const localEnv = parseEnvFile(path.join(cwd, ".env.local"));
	const modeLocalEnv = parseEnvFile(path.join(cwd, `${nodeEnvName}.local`));
	const launchEnv = { ...projectEnv, ...modeEnv, ...localEnv, ...modeLocalEnv };
	const expandedLaunchEnv = {
		...expandDotenvValues(projectEnv, result),
		...expandDotenvValues(modeEnv, result),
		...expandDotenvValues(localEnv, result),
		...expandDotenvValues(modeLocalEnv, result),
	};
	let fallbackLaunchEnv: Record<string, string> | undefined;
	let expandedFallbackLaunchEnv: Record<string, string> | undefined;
	if (!runtimeLaunchEnvValues && nodeEnvName !== ".env.development") {
		const fallbackModeEnv = parseEnvFile(path.join(cwd, ".env.development"));
		const fallbackModeLocalEnv = parseEnvFile(path.join(cwd, ".env.development.local"));
		const candidate = { ...projectEnv, ...fallbackModeEnv, ...localEnv, ...fallbackModeLocalEnv };
		const expandedCandidate = {
			...expandDotenvValues(projectEnv, result),
			...expandDotenvValues(fallbackModeEnv, result),
			...expandDotenvValues(localEnv, result),
			...expandDotenvValues(fallbackModeLocalEnv, result),
		};
		if (candidate.NODE_ENV === env.NODE_ENV || expandedCandidate.NODE_ENV === env.NODE_ENV) {
			// Without a launch snapshot, NODE_ENV may itself have come from dotenv.
			// Bun chose the default mode before loading it, so retain both candidates.
			fallbackLaunchEnv = candidate;
			expandedFallbackLaunchEnv = expandedCandidate;
		}
	}
	const allLaunchEnv = fallbackLaunchEnv ? { ...launchEnv, ...fallbackLaunchEnv } : launchEnv;
	if (onDotenvValue) {
		// Every value the project's dotenv files define is dotenv-sourced, whether
		// or not this process loaded it (a `--cwd` launch never did).
		for (const key in allLaunchEnv) onDotenvValue(allLaunchEnv[key]!);
		for (const key in expandedLaunchEnv) onDotenvValue(expandedLaunchEnv[key]!);
	}
	for (const key in allLaunchEnv) {
		const launchValue = runtimeLaunchEnvValues?.get(key);
		if (launchValue !== undefined) {
			// Launcher-owned name: it keeps the launcher's own value. Bun overwrites
			// an empty launcher value with the dotenv one, so restore the launcher
			// value whenever what survived is exactly what the dotenv file defines.
			if (
				result[key] !== launchValue &&
				(result[key] === launchEnv[key] ||
					result[key] === expandedLaunchEnv[key] ||
					result[key] === fallbackLaunchEnv?.[key] ||
					result[key] === expandedFallbackLaunchEnv?.[key])
			) {
				result[key] = launchValue;
			}
			continue;
		}
		if (runtimeLaunchEnvValues || projectEnvNamesLoadedByOmp.has(key)) {
			// Strong provenance: the launch environment is known and this name is
			// absent from it, or OMP itself injected the value — either way it came
			// from a project dotenv file, not the parent shell.
			const value = result[key];
			if (value !== undefined) onDotenvValue?.(value);
			delete result[key];
		} else if (
			result[key] === launchEnv[key] ||
			result[key] === expandedLaunchEnv[key] ||
			result[key] === fallbackLaunchEnv?.[key] ||
			result[key] === expandedFallbackLaunchEnv?.[key]
		) {
			// No launch-env snapshot (dotenv autoloaded without procfs): best-effort
			// value match against the Bun-parsed dotenv.
			const value = result[key];
			if (value !== undefined) onDotenvValue?.(value);
			delete result[key];
		}
	}
	// Last, after dotenv merging: no source (inherited, launcher, or dotenv) may
	// pin the child shell to the agent's own repository.
	stripGitRepoLocationEnv(result);
	stripHostNextServerEnv(result); // HANSE: CUELO next server env
	return result;
}

/** HANSE: `next start`가 CUELO 서버 프로세스에 넣은 이름과, 런처가 넘긴 기준값 운반 변수. */
function isHostNextServerEnvName(key: string): boolean {
	return (
		key === "NEXT_RUNTIME" ||
		key === "NEXT_DEPLOYMENT_ID" ||
		key.startsWith("NEXT_PRIVATE_") ||
		key.startsWith("__NEXT_PRIVATE_") ||
		key === "NODE_ENV" ||
		key === "PORT" ||
		key === "CUELO_SHELL_ENV_BASELINE"
	);
}

/**
 * HANSE: CUELO는 Next 서버 안에서 에이전트를 돌린다. `next start`가 그 프로세스에 넣은 값은 서버
 * 자신의 것이지 사용자 셸의 것이 아니므로 자식 셸에 넘기지 않는다. NODE_ENV·PORT는 런처가
 * `CUELO_SHELL_ENV_BASELINE`(JSON)으로 넘긴 시작 전 값으로 되돌리고, 그 값이 없으면 지운다.
 * Next 서버 밖(NEXT_RUNTIME 없음)에서는 아무것도 바꾸지 않는다.
 */
function stripHostNextServerEnv(env: Record<string, string>): void {
	if (env.NEXT_RUNTIME === undefined) return;
	let baseline: Record<string, unknown> = {};
	try {
		const parsed: unknown = JSON.parse(env.CUELO_SHELL_ENV_BASELINE ?? "{}");
		if (parsed !== null && typeof parsed === "object") baseline = parsed as Record<string, unknown>;
	} catch {}
	for (const key of Object.keys(env)) {
		if (isHostNextServerEnvName(key)) delete env[key];
	}
	for (const key of ["NODE_ENV", "PORT"]) {
		const value = baseline[key];
		if (typeof value === "string") env[key] = value;
	}
}

/**
 * HANSE: native 셸은 sessionEnv 를 부모 프로세스 env 위에 덧씌우기만 하므로, 걸러 낸 env 에서 빠진
 * 서버 변수가 부모에게서 그대로 새어 든다. 부모에는 있고 자식 env 에는 없는 서버 변수 이름을
 * 돌려준다 — 실행기가 `unset -v` 로 뺄 대상이다.
 */
export function hostNextServerEnvUnsets(
	parent: Record<string, string | undefined>,
	child: Record<string, string>,
): string[] {
	if (parent.NEXT_RUNTIME === undefined) return [];
	return Object.keys(parent).filter(key => isHostNextServerEnvName(key) && !(key in child));
}

/** Filters process env for child shells without launch-cwd dotenv values. */
export function filterChildShellEnv(
	env: Record<string, string | undefined>,
	cwd: string = getProjectDir(),
): Record<string, string> {
	return filterChildShellEnvInternal(env, cwd);
}

/** Return every value defined by `cwd`'s dotenv files, plus environment values that came from them. */
export function getDotenvEnvValues(
	cwd: string = getProjectDir(),
	env: Record<string, string | undefined> = process.env,
): string[] {
	const values = new Set<string>();
	filterChildShellEnvInternal(env, cwd, value => values.add(value));
	return [...values];
}

/**
 * Parses a complete .env file with the runtime's dotenv grammar, then retains
 * only shell-identifier names and spawn-safe values before mirroring valid
 * `OMP_` variables to their `PI_` aliases.
 */
export function parseEnvFile(filePath: string): Record<string, string> {
	const result: Record<string, string> = {};
	try {
		const parsed = parseEnv(fs.readFileSync(filePath, "utf-8"));
		for (const key in parsed) {
			const value = parsed[key];
			if (value !== undefined && isValidEnvName(key) && isSafeEnvValue(value)) result[key] = value;
		}
	} catch {
		// File doesn't exist or can't be read - return empty result
	}

	// OMP_ overrides PI_
	for (const k in result) {
		if (k.startsWith("OMP_")) {
			result[`PI_${k.slice(4)}`] = result[k];
		}
	}

	return result;
}

// Eagerly parse the user's $HOME/.env and the launch project's .env
const homeEnv = parseEnvFile(path.join(homeDir, ".env"));
const piEnv = parseEnvFile(path.join(getConfigRootDir(), ".env"));
const agentEnv = parseEnvFile(path.join(getAgentDir(), ".env"));
const projectEnv = parseEnvFile(path.join(launchProjectDir, ".env"));

for (const key of Object.keys(Bun.env)) {
	const value = Bun.env[key];
	if (!isSafeEnvName(key) || isMacosMallocStackLoggingEnvName(key) || value === undefined || !isSafeEnvValue(value)) {
		delete Bun.env[key];
	}
}

/**
 * `OTEL_*` values from OMP's own (non-project) dotenv files: the agent dir,
 * config root, and home `.env`. Those files configure OMP's exporter (endpoint,
 * auth headers, GenAI content capture), so the values are kept here instead of
 * in `Bun.env`/`process.env`: no child process or in-process extension
 * inherits them. Read through {@link $otelEnv}; {@link withOmpOtelEnv} exposes
 * them to the OpenTelemetry SDK for the synchronous span of its construction.
 *
 * Keys are folded with {@link foldOtelEnvName}.
 */
const ompOtelEnvFileValues = new Map<string, string>();

/**
 * Environment names compare case-insensitively on Windows, so a file that spells
 * `otel_exporter_otlp_headers` configures the same variable as the upper-case
 * name; match and key them folded there, exactly on POSIX (names are
 * case-sensitive).
 */
function foldOtelEnvName(name: string, platform: NodeJS.Platform): string {
	return platform === "win32" ? name.toUpperCase() : name;
}

/**
 * @internal Loader seam, exported for tests only. Claims an `OTEL_*` entry from one of OMP's own dotenv files: the value is
 * kept in a private map, never in the process environment. Returns `false` for
 * any other name, which the caller handles as usual.
 *
 * Precedence matches the process-environment loader: a non-empty live value
 * (shell export, project `.env`) wins, and an earlier non-empty file value wins
 * over a later file.
 *
 * @param platform - Name-folding semantics; injectable for tests.
 */
export function claimOmpOtelEnvFileEntry(
	name: string,
	value: string,
	platform: NodeJS.Platform = process.platform,
): boolean {
	const key = foldOtelEnvName(name, platform);
	if (!key.startsWith("OTEL_")) return false;
	if (!Bun.env[name] && !ompOtelEnvFileValues.get(key)) ompOtelEnvFileValues.set(key, value);
	return true;
}

/**
 * `OTEL_*` lookup for OMP's own telemetry: the live environment wins (a shell
 * export or project `.env`), then OMP's own `.env` files. Use this instead of
 * `process.env` for any `OTEL_*` setting OMP reads itself.
 */
export function $otelEnv(name: string): string | undefined {
	const live = Bun.env[name];
	if (live) return live;
	return ompOtelEnvFileValues.get(foldOtelEnvName(name, process.platform)) ?? live;
}

/**
 * Runs `fn` with OMP's `.env`-sourced `OTEL_*` values temporarily present in
 * `process.env` (only for names with no live value), then removes them again in
 * a `finally`. For code that reads the environment itself, such as the
 * OpenTelemetry SDK constructors.
 *
 * Synchronous only: awaiting inside would let other code, including child
 * process spawns, run while the values are set.
 */
export function withOmpOtelEnv<T>(fn: () => T): T {
	const previous = new Map<string, string | undefined>();
	for (const [name, value] of ompOtelEnvFileValues) {
		if (process.env[name]) continue;
		previous.set(name, process.env[name]);
		process.env[name] = value;
	}
	try {
		return fn();
	} finally {
		for (const [name, prior] of previous) {
			if (prior === undefined) delete process.env[name];
			else process.env[name] = prior;
		}
	}
}

for (const file of [projectEnv, agentEnv, piEnv, homeEnv]) {
	for (const key in file) {
		if (isMacosMallocStackLoggingEnvName(key)) continue;
		if (file !== projectEnv && claimOmpOtelEnvFileEntry(key, file[key])) continue;
		if (!Bun.env[key]) {
			Bun.env[key] = file[key];
			if (file === projectEnv) projectEnvNamesLoadedByOmp.add(key);
		}
	}
}

// Directory-affecting keys (XDG_*_HOME, and in default mode PI_CODING_AGENT_DIR)
// may have just arrived from the profile/agent `.env` applied above. The dirs
// resolver cached its paths at module load — before this file ran — so rebuild
// it now from the updated env. `getAgentDir()` already located the `.env` from
// the profile name + home, so this re-reads only the directory vars.
refreshDirsFromEnv();

/**
 * Intentional re-export of Bun.env.
 *
 * All users should import this env module (import { $env } from "@oh-my-pi/pi-utils")
 * before using environment variables. This ensures that .env files have been loaded and
 * overrides (project, home) have been applied, so $env always reflects the correct values.
 */
export const $env: Record<string, string> = Bun.env as Record<string, string>;

/**
 * Resolve the first environment variable value from the given keys.
 * @param keys - The keys to resolve.
 * @returns The first environment variable value, or undefined if no value is found.
 */
export function $pickenv(...keys: string[]): string | undefined {
	for (const key of keys) {
		const value = Bun.env[key]?.trim();
		if (value) {
			return value;
		}
	}
	return undefined;
}

/**
 * Read an environment variable by its EXACT, case-sensitive name.
 *
 * `process.env` / `Bun.env` lookups are case-insensitive on Windows (Node backs
 * them with `uv_os_getenv`, Bun with a `CaseInsensitiveASCIIStringArrayHashMap`),
 * so a lowercase literal like `public` silently resolves to a differently-cased
 * system variable — Windows ships `PUBLIC=C:\Users\Public`. Enumerated keys are
 * the only signal that preserves the real casing, so this trusts the lookup only
 * when a key with identical casing is actually present. On POSIX (case-sensitive
 * env) it is equivalent to a direct lookup.
 *
 * Use this instead of `process.env[name] ?? literal` wherever `name` may be a
 * user-supplied literal (e.g. a stored API key) rather than a genuine env-var
 * reference — otherwise the literal gets hijacked by a same-named system var.
 *
 * @param name - Environment variable name to look up.
 * @param env - Environment source; defaults to `process.env`.
 */
export function $envExact(name: string, env: Record<string, string | undefined> = process.env): string | undefined {
	const value = env[name];
	if (value === undefined) return undefined;
	// Enumeration preserves real key casing on Windows, unlike the getter; the
	// value is trusted only when an exact-case entry actually exists.
	for (const key in env) {
		if (key === name) return value;
	}
	return undefined;
}

/**
 * Parses a positive decimal integer from `$env[name]`.
 * Empty, invalid, NaN, zero, or negative values return `defaultValue`.
 */
export function $envpos(name: string, defaultValue: number): number {
	const raw = $env[name];
	if (!raw) return defaultValue;
	const parsed = Number.parseInt(raw, 10);
	if (Number.isNaN(parsed) || parsed <= 0) return defaultValue;
	return parsed;
}

let terminalHeadless = isBunTestRuntime();

/**
 * True when real-terminal side effects must be suppressed: stdout escape/frame
 * writes, stdin raw-mode + resume, CSI/OSC capability probes, SIGWINCH, window
 * title changes, and emergency restore. Defaults to {@link isBunTestRuntime} so
 * `bun test` launched inside a real TTY never paints the TUI, leaks probe
 * queries, or hijacks the developer's stdin; production runtimes stay
 * interactive.
 *
 * Terminal-contract tests that must exercise the real I/O path opt out with
 * `setTerminalHeadless(false)` and restore it afterwards.
 */
export function isTerminalHeadless(): boolean {
	return terminalHeadless;
}

/**
 * Override the {@link isTerminalHeadless} default and return the previous value
 * so callers can restore exact prior state (`const prev = setTerminalHeadless(false); … setTerminalHeadless(prev);`).
 */
export function setTerminalHeadless(headless: boolean): boolean {
	const previous = terminalHeadless;
	terminalHeadless = headless;
	return previous;
}

let interactiveHost = false;

/**
 * True when this process runs an interactive coding-agent host — the only
 * context where the operator can browse the Agent Hub and focus a live
 * subagent's session (`SessionFocusController`), so a subagent's session title
 * can become operator-visible. Off by default (print/RPC/ACP/eval/SDK/`bun
 * test` never render a focusable session tree); the interactive entrypoint
 * flips it on with {@link setInteractiveHost}.
 */
export function isInteractiveHost(): boolean {
	return interactiveHost;
}

/**
 * Set the interactive-host flag and return the previous value so callers can
 * restore exact prior state. See {@link isInteractiveHost}.
 */
export function setInteractiveHost(interactive: boolean): boolean {
	const previous = interactiveHost;
	interactiveHost = interactive;
	return previous;
}

/**
 * SQLite `busy_timeout` for the session-critical databases (agent.db,
 * history.db, stats.db).
 *
 * Interactive hosts tolerate a longer synchronous wait on lock contention
 * (SQLITE_BUSY during WAL recovery/checkpoint — see oh-my-pi#2421): the
 * operator sees a brief freeze and the statement eventually completes.
 * Headless hosts (print/RPC/ACP/eval/SDK) run a protocol on the same thread —
 * a multi-second synchronous busy-wait freezes their event loop and stalls
 * every in-flight frame with no liveness signal, so they use a short timeout
 * and rely on the existing asynchronous open/retry paths to recover from
 * contention instead of blocking.
 */
export function getDbBusyTimeoutMs(): number {
	return isInteractiveHost() ? 5000 : 1000;
}

/**
 * True when this code is running inside a `bun build --compile` standalone
 * binary. Detects via the embedded virtual-filesystem path markers
 * (`$bunfs`, `~BUN`, or its URL-encoded form `%7EBUN`) in `import.meta.url`,
 * which Bun rewrites for every module bundled into the executable. The
 * `PI_COMPILED` env var (set by the build script's `--define`) is checked
 * first for cheap fast-path detection.
 */
export function isCompiledBinary(): boolean {
	if (process.env.PI_COMPILED || Bun.env.PI_COMPILED) return true;
	const url = import.meta.url;
	return url.includes("$bunfs") || url.includes("~BUN") || url.includes("%7EBUN");
}

const TRUTHY: Dict<boolean> = {
	"1": true,
	Y: true,
	y: true,
	TRUE: true,
	true: true,
	YES: true,
	yes: true,
	ON: true,
	on: true,
};
/** Parse a boolean-ish env value ("1", "yes", "on", …); `def` when unset/empty. */
export function parseFlag(value: string | undefined, def = false): boolean {
	if (!value) return def;
	return TRUTHY[value] === true;
}

export function $flag(name: string, def: boolean = false): boolean {
	return parseFlag($env[name], def);
}
