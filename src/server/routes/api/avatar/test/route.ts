import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { setAvatarExpression } from "$lib/server/avatar/client"
import { readJsonObjectBody } from "$lib/server/http"
import type { AvatarValue } from "$lib/types/avatar"

export async function POST({ request }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	const expression = typeof body.expression === "string" ? body.expression.trim() : ""
	if (!expression) error(400, "expression is required")
	const value = avatarValue(body.value)
	const status = await setAvatarExpression(expression, value)
	return json({ ok: true, status })
}

function avatarValue(value: unknown): AvatarValue {
	if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1) return value
	if (
		Array.isArray(value)
		&& value.length === 2
		&& value.every((item) => typeof item === "number" && Number.isFinite(item) && item >= 0 && item <= 1)
	) {
		return value[0] <= value[1] ? [value[0], value[1]] : [value[1], value[0]]
	}
	error(400, "value must be a number from 0 to 1 or [min,max]")
}
