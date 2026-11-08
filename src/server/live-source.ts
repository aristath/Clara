import { subscribeInputMeter } from "$lib/server/integrations/input-meter"
import { subscribePlaybackMeter } from "$lib/server/integrations/playback-meter"

/** Remaining physical meter subscriptions; Go owns the public protocol. */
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
