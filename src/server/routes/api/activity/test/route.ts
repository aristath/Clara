import { firstNonEmpty } from "@clara/shared"
import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { emitActivity } from "$lib/server/observability/activity"
import { readOptionalJsonObjectBody } from "$lib/server/http"

export async function POST({ request }: RequestEvent) {
	const body = await readOptionalJsonObjectBody(request)
	const type = firstNonEmpty(optionalString(body.type, "type")) ?? "llm.token"
	const count = boundedCount(body.count)
	const channel = optionalString(body.channel, "channel") ?? "content"
	const text = optionalString(body.text, "text") ?? "debug"
	const emitted = []

	for (let i = 0; i < count; i++) {
		emitted.push(
			(
				await emitActivity({
					...body,
					scope: "debug",
					runId: "debug-activity",
					channel,
					text,
					type,
					count: undefined,
					debug: true,
				})
			).seq,
		)
	}

	return json({ ok: true, emitted: emitted.length, seq: emitted })
}

function optionalString(value: unknown, field: string): string | undefined {
	if (value === undefined || value === null) return undefined
	if (typeof value !== "string") error(400, `${field} must be a string`)
	return value
}

function boundedCount(value: unknown): number {
	if (value === undefined || value === null || value === "") return 1
	const count = typeof value === "number" ? value : Number.NaN
	if (!Number.isFinite(count)) error(400, "count must be a finite number")
	return Math.max(1, Math.min(256, Math.floor(count)))
}
