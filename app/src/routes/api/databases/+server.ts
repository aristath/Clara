import { json, type RequestEvent } from "@sveltejs/kit"
import { listDatabases, createDatabase } from "$lib/server/databases"

export async function GET() {
	const databases = await listDatabases()
	return json(databases)
}

export async function POST({ request }: RequestEvent) {
	const body = await request.json().catch(() => ({}))
	const db = await createDatabase({ name: body.name, description: body.description })
	return json(db, { status: 201 })
}
