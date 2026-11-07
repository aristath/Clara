import { getAppHandle } from "$lib/server/core/app-store"
import { getLiveRunStream } from "$lib/server/playbooks/live-run-streams"
import { subscribeInputMeter } from "$lib/server/integrations/input-meter"
import { subscribePlaybackMeter } from "$lib/server/integrations/playback-meter"

/** M4/M5 still own these producers. Go owns their public subscription protocol. */
export function liveSourceEffect(args: Record<string, unknown>, userId: string, request: Request): Response {
	const encoder = new TextEncoder()
	const encode = (value: unknown) => encoder.encode(JSON.stringify(value) + "\n")
	let closed = false
	let release: (() => void) | undefined
	let resume: (() => void) | undefined
	const wake = () => {
		resume?.()
		resume = undefined
	}
	const cleanup = () => {
		if (closed) return
		closed = true
		request.signal.removeEventListener("abort", cleanup)
		release?.()
		wake()
	}
	request.signal.addEventListener("abort", cleanup, { once: true })
	if (args.channel === "playbook") {
		const id = typeof args.runId === "string" ? args.runId : ""
		const record = getAppHandle().getPlaybookRun(id)
		const entry = getLiveRunStream(id)
		let after = (entry?.dropped ?? 0) - 1
		let truncated = entry?.dropped ?? 0
		let tokens = ""
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encode({ type: "ready", record, playbookId: args.playbookId, available: !!entry }))
				if (!record || !entry) {
					controller.close()
					cleanup()
					return
				}
				entry.listeners.add(wake)
				release = () => entry.listeners.delete(wake)
			},
			async pull(controller) {
				while (!closed && entry) {
					if (truncated) {
						controller.enqueue(
							encode({
								type: "line",
								data: `data: ${JSON.stringify({ type: "live-stream:truncated", dropped: truncated })}\n\n`,
							}),
						)
						truncated = 0
						return
					}
					if (after < entry.dropped - 1) {
						controller.enqueue(
							encode({
								type: "error",
								status: 409,
								error: "Playbook replay is unavailable; reload saved run state",
							}),
						)
						controller.close()
						cleanup()
						return
					}
					const line = entry.events[after + 1 - entry.dropped]
					if (line) {
						after++
						controller.enqueue(encode({ type: "line", data: line }))
						return
					}
					const snapshot = [...entry.tokenBuffers.values()].join("\n")
					if (snapshot && snapshot !== tokens) {
						tokens = snapshot
						controller.enqueue(
							encode({
								type: "line",
								data: `data: ${JSON.stringify({ type: "node:token", id: "live", text: snapshot, replace: true })}\n\n`,
							}),
						)
						return
					}
					if (entry.status !== "running") {
						controller.close()
						cleanup()
						return
					}
					await new Promise<void>((resolve) => {
						resume = resolve
					})
				}
			},
			cancel: cleanup,
		})
		return new Response(stream, { headers: { "Content-Type": "application/x-ndjson" } })
	}
	if (args.channel !== "input" && args.channel !== "output")
		return Response.json({ error: "Unknown live source" }, { status: 400 })
	let latest: { peak: number; available: boolean } | undefined
	const subscribe = args.channel === "input" ? subscribeInputMeter : subscribePlaybackMeter
	const stream = new ReadableStream<Uint8Array>({
		start() {
			release = subscribe(
				userId,
				(level) => {
					latest = level
					wake()
				},
				cleanup,
			)
		},
		async pull(controller) {
			while (!closed) {
				if (latest) {
					const level = latest
					latest = undefined
					controller.enqueue(encode({ type: "level", ...level }))
					return
				}
				await new Promise<void>((resolve) => {
					resume = resolve
				})
			}
			controller.close()
		},
		cancel: cleanup,
	})
	return new Response(stream, { headers: { "Content-Type": "application/x-ndjson" } })
}
