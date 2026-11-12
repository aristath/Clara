import { randomUUID } from "node:crypto"
import { currentUserId } from "../core/users"
import { domainTransport, type DomainReply } from "../core/domain-client"
import { decodeGoReply } from "../core/go-engine"
import { encodeGoValues } from "../core/go-values"
import { executionEffectAsync } from "../core/execution-client"
import { mediaCatalog } from "./media-catalog"
import { MediaPublishedError } from "./media-records"

/** Data-only caller of the native codec owner. A lost reply never replays it. */
export async function processMedia<T>(request: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
	signal?.throwIfAborted()
	const callId = randomUUID()
	const user = currentUserId()
	const input = encodeGoValues({ domain: "media-processing", user, request, callId })
	let confirmed = false
	const control = new AbortController()
	const cancel = () => {
		void domainTransport
			.async({ domain: "media-processing-cancel", user, callId }, control.signal)
			.catch(() => undefined)
	}
	signal?.addEventListener("abort", cancel, { once: true })
	try {
		const reply = await domainTransport.async<DomainReply<T>>(input)
		confirmed = true
		const value = decodeGoReply<T>({ ...reply, value: reply.result })
		if (request.op !== "image-data-url") mediaCatalog().invalidate()
		return value
	} catch (error) {
		if (!confirmed)
			await executionEffectAsync("jobProvider", { command: "wait", id: "media:" + callId }).catch(
				(cause: unknown) => {
					throw Object.assign(
						new Error("Original media cleanup is retained by its native owner", { cause }),
						{ outcomeUnknown: true },
					)
				},
			)
		if ((error as { published?: boolean }).published) {
			mediaCatalog().invalidate()
			throw new MediaPublishedError(error)
		}
		if (signal?.aborted)
			throw Object.assign(new Error("The operation was aborted", { cause: error }), {
				name: "AbortError",
				code: "ABORT_ERR",
				outcomeUnknown: !confirmed,
			})
		throw confirmed
			? error
			: Object.assign(error instanceof Error ? error : new Error(String(error)), { outcomeUnknown: true })
	} finally {
		signal?.removeEventListener("abort", cancel)
		control.abort()
	}
}
