import { domainAPI } from "../../../server/test-domain-api.ts"
import { sanitizeSkillId, type Skill, type SkillInput } from "./skills.ts"

export * from "./skills.ts"

export async function listSkillRecords(): Promise<Skill[]> {
	return (await domainAPI<Skill[]>("GET", "/api/skills", undefined)).map((skill) => ({
		coreSnapshot: undefined,
		...skill,
	}))
}
export function saveSkill(id: string, input: SkillInput): Promise<Skill> {
	return domainAPI("PUT", `/api/skills/${sanitizeSkillId(id)}`, { ...input })
}
export function deleteSkill(id: string): Promise<{ ok: true; mode: "removed" | "disabled" }> {
	return domainAPI("DELETE", `/api/skills/${sanitizeSkillId(id)}`, undefined)
}
export function resetSkillOverlay(id: string): Promise<{ ok: true }> {
	return domainAPI("DELETE", `/api/skills/${sanitizeSkillId(id)}?reset=1`, undefined)
}
