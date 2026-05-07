import { json, type RequestEvent } from "@sveltejs/kit"
import { listSkillRecords, saveSkill, uniqueSkillId } from "$lib/server/instructions/skills"

export async function GET() {
	return json(await listSkillRecords())
}

export async function POST({ request }: RequestEvent) {
	const body = await request.json()
	const existing = await listSkillRecords()
	const id = uniqueSkillId(String(body.id || body.name || "skill"), existing.map((skill) => skill.id ?? skill.name))
	const skill = await saveSkill(id, {
		name: String(body.name || id),
		description: String(body.description || ""),
		content: String(body.content || "# New Skill\n\nDescribe when and how to use this skill."),
		disabled: body.disabled === true,
	})
	return json(skill, { status: 201 })
}
