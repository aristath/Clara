import { json, error } from "@sveltejs/kit"
import { getDatabase, saveDatabase, deleteDatabase } from "$lib/server/databases"

export async function GET({ params }) {
	const db = await getDatabase(params.id)
	if (!db) throw error(404, "Database not found")
	return json(db)
}

export async function PUT({ params, request }) {
	const existing = await getDatabase(params.id)
	if (!existing) throw error(404, "Database not found")
	const body = await request.json()
	const updated = await saveDatabase({ ...existing, ...body, id: params.id })
	return json(updated)
}

export async function DELETE({ params }) {
	const existing = await getDatabase(params.id)
	if (!existing) throw error(404, "Database not found")
	await deleteDatabase(params.id)
	return new Response(null, { status: 204 })
}
