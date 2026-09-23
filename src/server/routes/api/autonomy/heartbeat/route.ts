import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { readJsonObjectBody } from "$lib/server/http"
import {
	ensureHeartbeatFile,
	MAX_HEARTBEAT_BYTES,
	readHeartbeatFile,
	writeHeartbeatFile,
} from "$lib/server/autonomy/heartbeat"

export async function GET() {
	await ensureHeartbeatFile()
	return json({
		content: await readHeartbeatFile(),
		filename: "HEARTBEAT.md" as const,
		maxBytes: MAX_HEARTBEAT_BYTES,
	})
}

export async function PUT({ request }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	if (typeof body.content !== "string") error(400, "content must be a string")
	if (Buffer.byteLength(body.content, "utf8") > MAX_HEARTBEAT_BYTES) {
		error(400, `HEARTBEAT.md exceeds the ${MAX_HEARTBEAT_BYTES}-byte limit`)
	}
	await writeHeartbeatFile(body.content)
	return json({ ok: true })
}
