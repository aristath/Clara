import { json, error, type RequestEvent } from "$lib/server/http-kit"
import {
	identitySnapshot,
	readIdentity,
	saveIdentity,
	IdentityConflictError,
	type IdentityTarget,
} from "$lib/server/core/identity"
import { readJsonObjectBody } from "$lib/server/http"

export function GET() {
	return json(identitySnapshot())
}

export async function PUT({ request }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	const targets = (["soul", "user"] as IdentityTarget[]).filter((target) => body[target] !== undefined)
	if (!targets.length || targets.some((target) => typeof body[target] !== "string"))
		error(400, "Provide soul and/or user text")
	const expected = body.expectedVersions as Partial<Record<IdentityTarget, number>> | undefined
	if (!expected || targets.some((target) => !Number.isSafeInteger(expected[target]) || expected[target]! < 0))
		error(409, "Reload identity before saving; a starting version is required")
	// Check both drafts before changing either document.
	for (const target of targets) {
		const current = readIdentity(target)
		if (current?.content !== body[target] && expected[target] !== (current?.version ?? 0))
			throw new IdentityConflictError()
	}
	const versions: Partial<Record<IdentityTarget, number>> = {}
	for (const target of targets)
		versions[target] = saveIdentity(target, body[target] as string, expected[target]!).version
	return json({ ok: true, versions })
}
