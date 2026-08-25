import { json, type RequestHandler } from "$lib/server/http-kit"
import { pipeState } from "$lib/server/edge"
import { getBoxIdentity } from "$lib/server/edge/identity"

/** Pipe status for the web Connect screen: is the edge up, on what port. */
export const GET: RequestHandler = () => {
	const state = pipeState()
	const enabled = state.running && state.onion !== null
	const identity = enabled ? getBoxIdentity() : null
	return json({
		enabled,
		port: state.port,
		rungs: enabled ? ["tor"] : [],
		pubkey: identity?.publicKeyBase64 ?? null,
		onion: state.onion,
	})
}
