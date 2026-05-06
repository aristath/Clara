import { error, json, type RequestEvent } from "@sveltejs/kit"
import { loadSettings } from "$lib/server/settings"
import { createMemoryStore } from "$lib/server/memory-store-factory"

export async function GET({ url }: RequestEvent) {
	const settings = await loadSettings()
	const memoryStore = createMemoryStore(settings)
	const limit = Number(url.searchParams.get("limit") ?? 25)
	const offset = Number(url.searchParams.get("offset") ?? 0)
	const sector = url.searchParams.get("sector") ?? undefined
	const query = url.searchParams.get("q") ?? undefined
	const result = await memoryStore.list({ query, sector, limit, offset })
	return json(result)
}

export async function POST({ request }: RequestEvent) {
	const settings = await loadSettings()
	const memoryStore = createMemoryStore(settings)
	const body = await request.json()
	const content = String(body.content ?? body.memory ?? "").trim()
	if (!content) error(400, "OpenMemory content is required")
	const tags = Array.isArray(body.tags) ? body.tags.map(String).filter(Boolean) : undefined
	const metadata = body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata)
		? body.metadata as Record<string, unknown>
		: undefined
	const userId = body.user_id ? String(body.user_id) : undefined
	const stored = await memoryStore.store({ content, tags, metadata, userId })
	return json(stored, { status: 201 })
}
