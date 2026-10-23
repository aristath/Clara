import { json, error, type RequestEvent } from "$lib/server/http-kit"
import {
	identitySnapshot,
	readIdentity,
	saveIdentity,
	saveSoulDefinition,
	IdentityConflictError,
	type IdentityTarget,
} from "$lib/server/core/identity"
import { readJsonObjectBody } from "$lib/server/http"
import { coreSoul, isCoreOnlySoul, validateSoulDefinition } from "@clara/shared"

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
	// Check both drafts before changing either document.
	for (const target of targets) {
		const current = readIdentity(target)
		const unchanged =
			target === "soul" && soul
				? JSON.stringify(soul) === JSON.stringify(current?.soulDefinition ?? coreSoul(current?.content ?? ""))
				: current?.content === body[target]
		if (!unchanged && expected[target] !== (current?.version ?? 0)) throw new IdentityConflictError()
		if (target === "soul" && !soul && current?.soulDefinition && current.content !== body.soul) {
			// Validate the monolithic path before a combined USER edit can publish anything.
			if (!isCoreOnlySoul(current.soulDefinition))
				error(400, "Edit the modular SOUL definition instead of replacing its composed text")
		}
	}
	const versions: Partial<Record<IdentityTarget, number>> = {}
	for (const target of targets)
		versions[target] = (
			target === "soul" && soul
				? saveSoulDefinition(soul, expected.soul!)
				: saveIdentity(target, body[target] as string, expected[target]!)
		).version
	return json({ ok: true, versions })
}
