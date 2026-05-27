import { serve } from "@hono/node-server"
import { app } from "./app"
import {
	DEFAULT_BODY_SIZE_LIMIT_BYTES,
	enforceRequestBodyLimit,
	payloadTooLargeResponse,
	PayloadTooLargeError,
} from "./body-limit"
import { startBackgroundServices } from "./startup"

const port = 3000
const hostname = "0.0.0.0"
const bodySizeLimit = DEFAULT_BODY_SIZE_LIMIT_BYTES

startBackgroundServices()

serve({
	fetch: async (request, env) => {
		try {
			await enforceRequestBodyLimit(request, env, bodySizeLimit)
		} catch (err) {
			if (err instanceof PayloadTooLargeError) return payloadTooLargeResponse()
			throw err
		}
		return app.fetch(request)
	},
	port,
	hostname,
	autoCleanupIncoming: true,
}, (info) => {
	console.log(`Clara listening on http://${info.address}:${info.port}`)
})
