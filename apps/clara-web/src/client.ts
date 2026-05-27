import { createClaraClient } from "@clara/shared"
import type { ClaraWebRuntimeConfig } from "./runtime-config"

let apiBaseUrl = ""

export function configureClaraClient(config: ClaraWebRuntimeConfig) {
	apiBaseUrl = config.apiBaseUrl
}

export const clara = createClaraClient({
	fetcher: (input, init) => fetch(withApiBase(input), { credentials: "same-origin", ...init }),
})

function withApiBase(input: RequestInfo | URL): RequestInfo | URL {
	if (!apiBaseUrl || typeof input !== "string" || !input.startsWith("/")) return input
	return `${apiBaseUrl}${input}`
}
