import { instructionsCall, instructionsRead, instructionsWrite } from "./engine.ts"

export interface Skill {
	id?: string
	name: string
	description: string
	content: string
	source?: "core" | "overlay"
	disabled?: boolean
	hasCore?: boolean
	hasOverlay?: boolean
	coreSnapshot?: SkillInput
}
export interface SkillInput {
	name: string
	description: string
	content: string
	disabled?: boolean
}
export async function loadSkill(id: string): Promise<Skill | null> {
	const skill = await instructionsRead<Skill | null>("load-skill", { id })
	return skill ? { ...skill, source: skill.source } : null
}
export function listSkills(): Promise<Skill[]> {
	return instructionsRead("list-skills")
}
export async function listSkillRecords(): Promise<Skill[]> {
	return (await instructionsRead<Skill[]>("skill-records")).map((skill) => ({ coreSnapshot: undefined, ...skill }))
}
export function saveSkill(id: string, input: SkillInput): Promise<Skill> {
	return instructionsWrite("save-skill", id, { input: { ...input } })
}
export function deleteSkill(id: string): Promise<{ ok: true; mode: "removed" | "disabled" }> {
	return instructionsWrite("delete-skill", id)
}
export function resetSkillOverlay(id: string): Promise<{ ok: true }> {
	return instructionsWrite("reset-skill", id)
}
export function sanitizeSkillId(value: string): string {
	return instructionsCall("sanitize-id", { id: value })
}
export function uniqueSkillId(base: string, existingIds: string[]): string {
	return instructionsCall("unique-id", { id: base, existing: existingIds })
}
