import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { readJsonBody } from "$lib/server/http"
import { readClaraStatus, setClaraStatus } from "$lib/server/status/store"

export function GET() {
	return json({ status: readClaraStatus() })
}

export async function POST({ request }: RequestEvent) {
	const body = await readJsonBody(request)
	if (!isRecord(body) || typeof body.text !== "string") error(400, "text is required")
	return json({ ok: true, status: setClaraStatus(body.text) })
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}
