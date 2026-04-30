import { json, error, type RequestEvent } from "@sveltejs/kit"
import { getDatabase, queryDatabase } from "$lib/server/databases"

export async function POST({ params, request }: RequestEvent) {
	const id = params.id!
	const existing = await getDatabase(id)
	if (!existing) throw error(404, "Database not found")
	const { sql, params: queryParams = [] } = await request.json()
	if (!sql || typeof sql !== "string") throw error(400, "sql is required")
	try {
		const result = queryDatabase(id, sql, queryParams)
		return json({ result: JSON.parse(result) })
	} catch (err: any) {
		throw error(400, err.message)
	}
}
