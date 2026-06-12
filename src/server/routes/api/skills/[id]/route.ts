import { firstNonEmpty } from "@clara/shared"
import { error, json, type RequestEvent } from "$lib/server/http-kit"
import {
	deleteSkill,
	listSkillRecords,
	resetSkillOverlay,
	sanitizeSkillId,
	saveSkill,
} from "$lib/server/instructions/skills"
import { readJsonObjectBody } from "$lib/server/http"

export async function GET({ params }: RequestEvent) {
	const id = sanitizeSkillId(params.id)
	const skill = (await listSkillRecords()).find((entry) => entry.id === id)
	if (!skill) error(404, "Skill not found")
	return json(skill)
}

export async function PUT({ params, request }: RequestEvent) {
	const id = sanitizeSkillId(params.id)
	const body = await readJsonObjectBody(request)
	const skill = await saveSkill(id, {
		name: firstNonEmpty(optionalString(body.name, "name")) ?? id,
		description: firstNonEmpty(optionalString(body.description, "description")) ?? "",
		content: firstNonEmpty(optionalString(body.content, "content")) ?? "",
		disabled: optionalBoolean(body.disabled, "disabled") === true,
	})
	return json(skill)
}

export async function DELETE({ params, url }: RequestEvent) {
	const id = sanitizeSkillId(params.id)
	if (url.searchParams.get("reset") === "1") return json(await resetSkillOverlay(id))
	return json(await deleteSkill(id))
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
