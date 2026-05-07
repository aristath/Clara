import { json, type RequestEvent } from "@sveltejs/kit"
import { emitActivity } from "$lib/server/observability/activity"

export async function POST({ request }: RequestEvent) {
	const body = await request.json().catch(() => ({})) as Record<string, unknown>
	const type = typeof body.type === "string" && body.type.trim() ? body.type : "llm.token"
	const count = Math.max(1, Math.min(256, Math.floor(Number(body.count ?? 1))))
	const channel = typeof body.channel === "string" ? body.channel : "content"
	const emitted = []

	for (let i = 0; i < count; i++) {
		emitted.push(emitActivity({
			scope: "debug",
			runId: "debug-unicorn",
			channel,
			text: String(body.text ?? "debug"),
			...body,
			type,
			count: undefined,
			debug: true,
		}).seq)
	}

	return json({ ok: true, emitted: emitted.length, seq: emitted })
}
