import { domainTransport, type DomainReply } from "$lib/server/core/domain-client"
import { currentUserId } from "$lib/server/core/users"
import { CLARA_DIR } from "$lib/server/core/paths"
import { enableTestCoreEffects } from "./test-core-owner"
import { isLocalServiceRequest } from "./local-service-request"

/** Invoke the actual native route in the shared disposable owner. */
export async function nativeMediaHTTP(request: Request, binary = false): Promise<Response> {
	await enableTestCoreEffects(CLARA_DIR)
	const reply = await domainTransport.async<DomainReply<unknown> & { rawBase64?: string }>({
		domain: "_test-http",
		method: request.method,
		path: new URL(request.url).pathname + new URL(request.url).search,
		user: currentUserId(),
		headers: Object.fromEntries(request.headers),
		binary,
		localMedia: isLocalServiceRequest(request) && !request.headers.has("cookie"),
		...(request.body ? { rawBase64: Buffer.from(await request.arrayBuffer()).toString("base64") } : { raw: "" }),
	})
	if (reply.error) throw Object.assign(new Error(reply.error), { status: reply.status })
	return new Response(binary ? Buffer.from(reply.rawBase64 ?? "", "base64") : JSON.stringify(reply.result), {
		status: reply.status,
		headers: reply.headers,
	})
}
