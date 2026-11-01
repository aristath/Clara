import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { ensureUserDir, isReservedUserId, loadProfiles, requireUserId, saveProfiles } from "$lib/server/core/users"
import { readOptionalJsonObjectBody } from "$lib/server/http"
import type { UserProfile } from "$lib/types/user"
import { seedSoul } from "$lib/server/core/identity"

export async function GET({ locals }: RequestEvent) {
	const users = await loadProfiles()
	return json({ users, activeUserId: locals.userId })
}

export async function POST({ request }: RequestEvent) {
	const body = await readOptionalJsonObjectBody(request)
	const rawId = body.id ?? body.label
	if (typeof rawId !== "string") error(400, "id or label is required")
	let id: string
	try {
		id = requireUserId(rawId, "id or label")
	} catch (err) {
		error(400, err instanceof Error ? err.message : "id or label is required")
	}
	if (isReservedUserId(id)) error(400, "That user id is reserved for Clara's internal state")
	const label = typeof body.label === "string" && body.label.trim() ? body.label.trim() : id
	const users = await loadProfiles()
	if (!users.some((user) => user.id === id)) {
		const next: UserProfile[] = [...users, { id, label }]
		await saveProfiles(next)
	}
	ensureUserDir(id)
	await seedSoul(id)
	return json({ id, label }, { status: 201 })
}
