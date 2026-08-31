import { json, type RequestHandler } from "$lib/server/http-kit"
import { pipeState } from "$lib/server/edge"
import { getBoxIdentity } from "$lib/server/edge/identity"

/** Pipe status for the web Connect screen: is the edge up, on what port. */
export const GET: RequestHandler = () => {
	const state = pipeState()
	const identity = state.running ? getBoxIdentity() : null
	return json({
		enabled: state.running,
		port: state.port,
		rungs: state.running ? ["tor", ...(state.cloudflare.running ? ["cloudflare"] : [])] : [],
		pubkey: identity?.publicKeyBase64 ?? null,
		onion: state.onion,
		cloudflare: {
			enabled: state.cloudflare.running,
			host: state.cloudflare.host,
			path: state.cloudflare.path,
			user: state.cloudflare.defaultUser,
		},
	})
}
