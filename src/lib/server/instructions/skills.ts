import { instructionsCall, instructionsRead } from "./engine.ts"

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
	// Preserve an explicit undefined source when it was absent on the wire.
	return skill ? { ...skill, source: skill.source } : null
}
export function listSkills(): Promise<Skill[]> {
	return instructionsRead("list-skills")
}
export function sanitizeSkillId(value: string): string {
	return instructionsCall("sanitize-id", { id: value })
}
