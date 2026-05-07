import { error, json, type RequestEvent } from "@sveltejs/kit"
import { ensureUserDir, loadProfiles, sanitizeUserId, saveProfiles } from "$lib/server/user-context"
import type { UserProfile } from "$lib/types/user"

export async function GET({ locals }: RequestEvent) {
	const users = await loadProfiles()
	return json({ users, activeUserId: locals.userId })
}

export async function POST({ request }: RequestEvent) {
	const body = await request.json().catch(() => ({})) as Record<string, unknown>
	const id = sanitizeUserId(String(body.id ?? body.label ?? ""))
	if (!id) error(400, "id or label is required")
	const label = typeof body.label === "string" && body.label.trim() ? body.label.trim() : id
	const users = await loadProfiles()
	if (!users.some((user) => user.id === id)) {
		const next: UserProfile[] = [...users, { id, label }]
		await saveProfiles(next)
	}
	ensureUserDir(id)
	return json({ id, label }, { status: 201 })
}
