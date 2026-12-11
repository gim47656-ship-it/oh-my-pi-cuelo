#!/usr/bin/env bun
/**
 * Pack the packages this fork changed into tarballs for CUELO. Nothing is published.
 *
 *   bun scripts/cuelo-pack.ts --base upstream-19.4.9 --revision 1 --out /tmp/cuelo-pack \
 *     --native-addon <dir of @oh-my-pi/pi-natives-linux-x64@19.4.9>/pi_natives.linux-x64.node
 *
 * Every public TypeScript package is prepared the way a release prepares it
 * (`preparePackage` in ci-release-publish.ts: declaration emit, manifest rewrite), because a
 * later package's declarations resolve through the earlier manifests. Only packages with a
 * committed change since `--base` are packed; the rest stay on the upstream npm release of the
 * same version. Each packed manifest carries a `cueloFork` record so a consumer can tell this
 * build from the upstream package with the same version number.
 *
 * Tracked files under packages/ must be unmodified: the tarballs are then exactly the committed
 * fork plus build output. Manifests and staged licence files are restored afterwards.
 *
 * The coding-agent bundle step loads the native addon. The fork does not change the native
 * package, so `--native-addon` takes the binary from the upstream npm leaf package of the same
 * version; it is copied in for the build and removed again. Omit the option when
 * packages/natives/native already holds a built addon.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { $ } from "bun";
import { packages, preparePackage } from "./ci-release-publish.ts";

const repoRoot = path.join(import.meta.dir, "..");

function option(name: string): string {
	const index = process.argv.indexOf(`--${name}`);
	const value = index >= 0 ? process.argv[index + 1] : undefined;
	if (!value || value.startsWith("--")) throw new Error(`--${name} <value> is required`);
	return value;
}

async function git(...args: string[]): Promise<string> {
	return (await $`git ${args}`.cwd(repoRoot).quiet()).stdout.toString().trim();
}

const base = option("base");
const revision = Number(option("revision"));
if (!Number.isInteger(revision) || revision < 1) throw new Error("--revision must be a positive integer");
const outDir = path.resolve(option("out"));
const nativeAddon = process.argv.includes("--native-addon") ? path.resolve(option("native-addon")) : undefined;
// The output directory is never cleared here: a mistyped --out must not cost the user a directory.
await fs.mkdir(outDir, { recursive: true });
if ((await fs.readdir(outDir)).length > 0) throw new Error(`${outDir} is not empty: choose a new or empty directory`);

if (await git("status", "--porcelain", "--untracked-files=no", "--", "packages")) {
	throw new Error("Tracked files under packages/ are modified: commit or restore them so the tarballs match a commit.");
}
const commit = await git("rev-parse", "HEAD");
const baseCommit = await git("rev-parse", base + "^{commit}");
// NUL-separated and without rename detection: a quoted (non-ASCII) path or a file moved between
// packages must still mark every package it touches.
const changedDirs = new Set(
	(await git("diff", "--name-only", "--no-renames", "-z", `${base}..HEAD`, "--", "packages"))
		.split("\0")
		.filter(Boolean)
		.map(file => file.split("/").slice(0, 2).join("/")),
);
const known = new Set(packages.map(pkg => pkg.dir));
const targets = packages.filter(pkg => changedDirs.has(pkg.dir));
const native = targets.filter(pkg => pkg.kind !== "typescript");
if (native.length > 0) {
	throw new Error(`Native packages changed and cannot be packed here: ${native.map(pkg => pkg.dir).join(", ")}`);
}
const unpublished = [...changedDirs].filter(dir => !known.has(dir));
if (unpublished.length > 0) console.log(`Changed but not a published package, skipped: ${unpublished.join(", ")}`);
if (targets.length === 0) throw new Error(`No published package changed since ${base}`);

const typescriptPackages = packages.filter(pkg => pkg.kind === "typescript");
const manifestPath = (dir: string) => path.join(repoRoot, dir, "package.json");
const licencePath = (dir: string) => path.join(repoRoot, dir, "LICENSE");
const originals = new Map<string, string>();
const stagedLicences: string[] = [];
for (const pkg of typescriptPackages) {
	originals.set(pkg.dir, await Bun.file(manifestPath(pkg.dir)).text());
	if (!(await Bun.file(licencePath(pkg.dir)).exists())) stagedLicences.push(licencePath(pkg.dir));
}

interface Packed {
	name: string;
	version: string;
	file: string;
	sha256: string;
	bytes: number;
}
const packed: Packed[] = [];
const stagedAddon = nativeAddon ? path.join(repoRoot, "packages/natives/native", path.basename(nativeAddon)) : undefined;
if (stagedAddon && (await Bun.file(stagedAddon).exists())) {
	throw new Error(`${stagedAddon} already exists: drop --native-addon or remove the file`);
}
try {
	if (stagedAddon) await fs.copyFile(nativeAddon!, stagedAddon);
	for (const pkg of typescriptPackages) await preparePackage(pkg);
	// Serial: coding-agent's prepack rebuilds files the stats package ships.
	for (const pkg of targets) {
		const manifest = await Bun.file(manifestPath(pkg.dir)).json();
		manifest.cueloFork = { base, baseCommit, commit, revision };
		await Bun.write(manifestPath(pkg.dir), `${JSON.stringify(manifest, null, "\t")}\n`);
		const before = new Set(await fs.readdir(outDir));
		await $`bun pm pack --quiet --destination ${outDir}`.cwd(path.join(repoRoot, pkg.dir));
		const file = (await fs.readdir(outDir)).find(entry => entry.endsWith(".tgz") && !before.has(entry));
		if (!file) throw new Error(`bun pm pack produced no tarball for ${pkg.dir}`);
		const bytes = await fs.readFile(path.join(outDir, file));
		packed.push({
			name: manifest.name,
			version: manifest.version,
			file,
			sha256: createHash("sha256").update(bytes).digest("hex"),
			bytes: bytes.length,
		});
	}
} finally {
	// Every restoration is attempted even when another one fails.
	const restored = await Promise.allSettled([
		...[...originals].map(([dir, text]) => Bun.write(manifestPath(dir), text)),
		...stagedLicences.map(file => fs.rm(file, { force: true })),
		...(stagedAddon ? [fs.rm(stagedAddon, { force: true })] : []),
	]);
	for (const result of restored) {
		if (result.status === "rejected") {
			console.error(`Could not restore the working tree: ${result.reason}`);
			process.exitCode = 1;
		}
	}
}

const record = { base, baseCommit, commit, revision, packages: packed };
await Bun.write(path.join(outDir, "cuelo-fork.json"), `${JSON.stringify(record, null, "\t")}\n`);
console.log(JSON.stringify(record, null, "\t"));
