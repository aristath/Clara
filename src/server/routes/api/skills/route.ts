import { firstNonEmpty } from "@clara/shared"
import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { listSkillRecords, saveSkill, uniqueSkillId } from "$lib/server/instructions/skills"
import { readJsonObjectBody } from "$lib/server/http"

export async function GET() {
	return json(await listSkillRecords())
}

export async function POST({ request }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	const existing = await listSkillRecords()
	const requestedId = optionalString(body.id, "id")
	const requestedName = optionalString(body.name, "name")
	const id = uniqueSkillId(
		firstNonEmpty(requestedId, requestedName) ?? "skill",
		existing.map((skill) => skill.id ?? skill.name),
	)
	const skill = await saveSkill(id, {
		name: firstNonEmpty(requestedName) ?? id,
		description: firstNonEmpty(optionalString(body.description, "description")) ?? "",
		content:
			firstNonEmpty(optionalString(body.content, "content")) ??
			"# New Skill\n\nDescribe when and how to use this skill.",
		disabled: optionalBoolean(body.disabled, "disabled") === true,
	})
	return json(skill, { status: 201 })
}

function optionalString(value: unknown, field: string): string | undefined {
	if (value === undefined || value === null) return undefined
	if (typeof value !== "string") error(400, `${field} must be a string`)
	return value
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
	if (value === undefined || value === null) return undefined
	if (typeof value !== "boolean") error(400, `${field} must be a boolean`)
	return value
}
