import { error, json, type RequestEvent } from "@sveltejs/kit"
import { deleteSkill, listSkillRecords, resetSkillOverlay, sanitizeSkillId, saveSkill } from "$lib/server/instructions/skills"

export async function GET({ params }: RequestEvent) {
	const id = sanitizeSkillId(params.id!)
	const skill = (await listSkillRecords()).find((entry) => entry.id === id)
	if (!skill) error(404, "Skill not found")
	return json(skill)
}

export async function PUT({ params, request }: RequestEvent) {
	const id = sanitizeSkillId(params.id!)
	const body = await request.json()
	const skill = await saveSkill(id, {
		name: String(body.name || id),
		description: String(body.description || ""),
		content: String(body.content || ""),
		disabled: body.disabled === true,
	})
	return json(skill)
}

export async function DELETE({ params, url }: RequestEvent) {
	const id = sanitizeSkillId(params.id!)
	if (url.searchParams.get("reset") === "1") return json(await resetSkillOverlay(id))
	return json(await deleteSkill(id))
}
