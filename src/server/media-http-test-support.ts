import { domainTransport, type DomainReply } from "$lib/server/core/domain-client"
import { currentUserId } from "$lib/server/core/users"
import { CLARA_DIR } from "$lib/server/core/paths"
import runtime from "$lib/server/core/runtime-config"
import { configureTestCoreMedia, enableTestCoreEffects } from "./test-core-owner"
import type { Asset } from "../../apps/clara-ui/src/browser/index.js"

/** Invoke the actual native route in the shared disposable owner. */
export async function nativeMediaHTTP(request: Request, binary = false, localMedia = false): Promise<Response> {
	await enableTestCoreEffects(CLARA_DIR)
	configureTestCoreMedia(CLARA_DIR, runtime.media)
	const reply = await domainTransport.async<DomainReply<unknown> & { rawBase64?: string }>({
		domain: "_test-http",
		method: request.method,
		path: new URL(request.url).pathname + new URL(request.url).search,
		user: currentUserId(),
		headers: Object.fromEntries(request.headers),
		binary,
		localMedia: localMedia && !request.headers.has("cookie"),
		...(request.body ? { rawBase64: Buffer.from(await request.arrayBuffer()).toString("base64") } : { raw: "" }),
	})
	if (reply.error) throw Object.assign(new Error(reply.error), { status: reply.status })
	return new Response(binary ? Buffer.from(reply.rawBase64 ?? "", "base64") : JSON.stringify(reply.result), {
		status: reply.status,
		headers: reply.headers,
	})
}

export async function nativeMediaJSON<T>(path: string, method = "GET", value?: unknown): Promise<T | null> {
	let response: Response
	try {
		response = await nativeMediaHTTP(
			new Request("http://127.0.0.1" + path, {
				method,
				...(value === undefined
					? {}
					: { headers: { "content-type": "application/json" }, body: JSON.stringify(value) }),
			}),
		)
	} catch (error) {
		if ((error as { status?: number }).status === 404) return null
		throw error
	}
	if (response.status === 404) return null
	const result: unknown = await response.json()
	if (!response.ok)
		throw new Error(
			result && typeof result === "object" && "error" in result
				? String(result.error)
				: `HTTP ${response.status}`,
		)
	return result as T
}

export function updateNativeMedia(id: string, value: unknown): Promise<Asset | null> {
	return nativeMediaJSON<Asset>("/api/media/" + encodeURIComponent(id), "PATCH", value)
}
