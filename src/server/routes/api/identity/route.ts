import { json, error, type RequestEvent } from "$lib/server/http-kit"
import { identitySnapshot, saveIdentities, type IdentityTarget } from "$lib/server/core/identity"
import { readJsonObjectBody } from "$lib/server/http"
import { validateSoulDefinition } from "@clara/shared"

export function GET() {
	return json(identitySnapshot())
}

export async function PUT({ request }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	const targets = (["soul", "user"] as IdentityTarget[]).filter((target) => body[target] !== undefined)
	if (!targets.length || (body.user !== undefined && typeof body.user !== "string"))
		error(400, "Provide a SOUL definition and/or USER text")
	const soul = body.soul !== undefined && typeof body.soul !== "string" ? validateSoulDefinition(body.soul) : null
	const expected = body.expectedVersions as Partial<Record<IdentityTarget, number>> | undefined
	if (!expected || targets.some((target) => !Number.isSafeInteger(expected[target]) || expected[target]! < 0))
		error(409, "Reload identity before saving; a starting version is required")
	// Go checks both drafts before either publishes; Core keeps the combined
	// edit together with respect to tool, restore and other editor writes.
	const versions = await saveIdentities(
		{
			...(body.soul !== undefined ? { soul: soul ?? (body.soul as string) } : {}),
			...(body.user !== undefined ? { user: body.user } : {}),
		},
		expected,
	)
	return json({ ok: true, versions })
}
