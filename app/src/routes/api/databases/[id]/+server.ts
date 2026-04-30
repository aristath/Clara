import { json, error, type RequestEvent } from "@sveltejs/kit"
import { getDatabase, saveDatabase, deleteDatabase } from "$lib/server/databases"

export async function GET({ params }: RequestEvent) {
	const id = params.id!
	const db = await getDatabase(id)
	if (!db) throw error(404, "Database not found")
	return json(db)
}

export async function PUT({ params, request }: RequestEvent) {
	const id = params.id!
	const existing = await getDatabase(id)
	if (!existing) throw error(404, "Database not found")
	const body = await request.json()
	const updated = await saveDatabase({ ...existing, ...body, id })
	return json(updated)
}

export async function DELETE({ params }: RequestEvent) {
	const id = params.id!
	const existing = await getDatabase(id)
	if (!existing) throw error(404, "Database not found")
	await deleteDatabase(id)
	return new Response(null, { status: 204 })
}
