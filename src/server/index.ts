import { serve } from "@hono/node-server"
import { firstNonEmpty } from "@clara/shared"
import { app } from "./app"
import {
	DEFAULT_BODY_SIZE_LIMIT_BYTES,
	enforceRequestBodyLimit,
	payloadTooLargeResponse,
	PayloadTooLargeError,
} from "./body-limit"
import { withLocalServiceRequestMarker } from "./local-service-request"
import { startBackgroundServices } from "./startup"

const port = Number(process.env.PORT) || 3000
const hostname = firstNonEmpty(process.env.HOST) ?? "0.0.0.0"
const bodySizeLimit = DEFAULT_BODY_SIZE_LIMIT_BYTES

startBackgroundServices()

serve(
	{
		fetch: async (request, env) => {
			const appRequest = withLocalServiceRequestMarker(request, env)
			try {
				await enforceRequestBodyLimit(appRequest, env, bodySizeLimit)
			} catch (err) {
				if (err instanceof PayloadTooLargeError) return payloadTooLargeResponse()
				throw err
			}
			return app.fetch(appRequest)
		},
		port,
		hostname,
		autoCleanupIncoming: true,
	},
	(info) => {
		console.log(`Clara listening on http://${info.address}:${info.port}`)
	},
)
