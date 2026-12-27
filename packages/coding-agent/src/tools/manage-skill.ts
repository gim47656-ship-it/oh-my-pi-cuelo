import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import {
	deleteManagedSkill,
	deleteManagedSkillScript,
	getManagedSkillsDir,
	sanitizeSkillName,
	sanitizeSkillScriptName,
	writeManagedSkill,
	writeManagedSkillScript,
} from "../autolearn/managed-skills";
import { isNameClaimedByAuthoredSkill } from "../extensibility/skills";
import { cfgAutolearnEnabled } from "../autolearn/settings";
import manageSkillDescription from "../prompts/tools/manage-skill.md" with { type: "text" };
import type { ToolSession } from ".";

const manageSkillSchema = type({
	action: "'create' | 'update' | 'delete' | 'write_script' | 'delete_script'",
	name: type("string").describe("kebab-case skill name"),
	"description?": type("string").describe(
		"one-line description of when to use the skill (required for create/update)",
	),
	"body?": type("string").describe("the SKILL.md body in markdown, no frontmatter (required for create/update)"),
	"script?": type("string").describe(
		"script file name for write_script/delete_script, e.g. fetch-report.ts (.ts, .mjs, .js or .py); stored as scripts/<script>",
	),
	"content?": type("string").describe("full script source (required for write_script)"),
}).narrow(
	(p, ctx) =>
		p.action === "write_script"
			? (p.script !== undefined && p.content !== undefined) ||
				ctx.mustBe('used with both "script" and "content" for "write_script"')
			: p.action === "delete_script"
				? p.script !== undefined || ctx.mustBe('used with "script" for "delete_script"')
				: p.action === "delete" ||
		(p.description !== undefined && p.body !== undefined) ||
		// A narrow, not a discriminated union: strict mode and Anthropic tool schemas need a single root object.
		ctx.mustBe('used with both "description" and "body" for "create" and "update"'),
);

export type ManageSkillParams = typeof manageSkillSchema.infer;

/** Direct create/update/delete of isolated managed skills, gated behind `autolearn.enabled`. */
export class ManageSkillTool implements AgentTool<typeof manageSkillSchema> {
	readonly name = "manage_skill";
	readonly approval = "write" as const;
	readonly label = "Manage Skill";
	readonly description = manageSkillDescription;
	readonly parameters = manageSkillSchema;
	readonly strict = true;
	readonly loadMode = "discoverable" as const;
	readonly summary = "Create, update, or delete an isolated managed skill";

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): ManageSkillTool | null {
		if (!cfgAutolearnEnabled.get(session.settings)) return null;
		return new ManageSkillTool(session);
	}

	async execute(_id: string, params: ManageSkillParams): Promise<AgentToolResult> {
		if (params.action === "write_script" || params.action === "delete_script") {
			if (params.script === undefined) throw new Error('"' + params.action + '" requires "script".');
			const skillName = sanitizeSkillName(params.name);
			const script = sanitizeSkillScriptName(params.script);
			const url = "skill://" + skillName + "/scripts/" + script;
			if (params.action === "delete_script") {
				await deleteManagedSkillScript({ name: skillName, script });
				return {
					content: [{ type: "text", text: "Deleted " + url + "." }],
					details: { action: params.action, name: skillName, script },
				};
			}
			// skill:// resolves an authored skill first, so a script saved under a shadowed managed skill could never load.
			if (isNameClaimedByAuthoredSkill(skillName)) {
				return {
					content: [
						{
							type: "text",
							text:
								'Cannot save scripts for "' +
								params.name +
								'": an authored skill of that name exists and managed skills cannot change or shadow it.',
						},
					],
					isError: true,
					details: { action: params.action, name: skillName, script, shadowed: true },
				};
			}
			if (params.content === undefined) throw new Error('"write_script" requires "content".');
			const { created } = await writeManagedSkillScript({ name: skillName, script, content: params.content });
			return {
				content: [
					{
						type: "text",
						text: (created ? "Saved " : "Updated ") + url + ". Load it in eval with skills.load(" + JSON.stringify(url) + ").",
					},
				],
				details: { action: params.action, name: skillName, script },
			};
		}
		if (params.action === "delete") {
			await deleteManagedSkill(params.name);
			await this.session.refreshSkills?.();
			return {
				content: [{ type: "text", text: `Deleted managed skill "${params.name}".` }],
				details: { action: "delete", name: params.name },
			};
		}

		// Unreachable past the schema narrow; proves the strings to `writeManagedSkill`.
		if (!params.description || !params.body) {
			throw new Error(`"${params.action}" requires both "description" and "body".`);
		}
		// A managed skill resolves below an authored one of the same (sanitized) name, so it would never surface.
		if (
			params.action === "create" &&
			isNameClaimedByAuthoredSkill(sanitizeSkillName(params.name), this.session.skills)
		) {
			return {
				content: [
					{
						type: "text",
						text: `Cannot create managed skill "${params.name}": an authored skill of that name already exists, and managed skills cannot override authored ones. Choose a different name.`,
					},
				],
				isError: true,
				details: { action: "create", name: params.name, shadowed: true },
			};
		}
		const { path: skillPath } = await writeManagedSkill({
			action: params.action,
			name: params.name,
			description: params.description,
			body: params.body,
			origin: { generator: "manage_skill", sessionId: this.session.getSessionId?.(), project: this.session.cwd },
		});
		await this.session.refreshSkills?.();
		const relativePath = path.relative(getManagedSkillsDir(), skillPath);
		const verb = params.action === "create" ? "Created" : "Updated";
		return {
			content: [{ type: "text", text: `${verb} managed skill "${params.name}" (managed-skills/${relativePath}).` }],
			details: { action: params.action, name: params.name },
		};
	}
}
