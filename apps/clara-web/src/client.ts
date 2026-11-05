import { configureLiveClient, live } from "./live-client"
import { ClaraApiError, createClaraClient, LIVE_RECEIPT_HEADER, EXPECTED_USER_HEADER } from "@clara/shared"
import type { ClaraWebRuntimeConfig } from "./runtime-config"

let apiBaseUrl = ""
let expectedRequestUser: string | null = null
/** Native full-page views bind requests to their loaded profile. React keeps its existing behavior. */
export function setExpectedRequestUser(userId: string | null) {
	expectedRequestUser = userId
}
function profileHeaders(headers?: HeadersInit) {
	const scoped = new Headers(headers)
	if (expectedRequestUser) scoped.set(EXPECTED_USER_HEADER, expectedRequestUser)
	return scoped
}

export function configureClaraClient(config: ClaraWebRuntimeConfig) {
	apiBaseUrl = config.apiBaseUrl
	configureLiveClient(apiBaseUrl)
}

const http = createClaraClient({
	fetcher: (input, init) => {
		const path = new URL(
			typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
			location.href,
		).pathname
		const finiteChatRequest =
			/^\/api\/(chat\/(queue|steer|stop)|sessions(\/[^/]+(\/(messages|reactions))?)?)$/.test(path)
		const deadline = finiteChatRequest ? AbortSignal.timeout(45_000) : undefined
		const signal = deadline && init?.signal ? AbortSignal.any([deadline, init.signal]) : (init?.signal ?? deadline)
		return fetch(withApiBase(input), {
			credentials: "same-origin",
			...init,
			headers: profileHeaders(init?.headers),
			signal,
		})
	},
})

export function apiUrl(path: string): string {
	return `${apiBaseUrl}${path}`
}

function withApiBase(input: RequestInfo | URL): RequestInfo | URL {
	if (!apiBaseUrl || typeof input !== "string" || !input.startsWith("/")) return input
	return apiUrl(input)
}

export const clara = {
	...http,
	chat: { ...http.chat, reconnect: live.openChat },
	playbooks: {
		...http.playbooks,
		startRun: async (...[id, options = {}]: Parameters<typeof http.playbooks.startRun>) => {
			const response = await fetch(withApiBase(`/api/playbooks/${encodeURIComponent(id)}/run`), {
				method: "POST",
				credentials: "same-origin",
				headers: profileHeaders({
					"Content-Type": "application/json",
					Accept: "application/json",
					[LIVE_RECEIPT_HEADER]: "1",
				}),
				body: JSON.stringify({
					...(options.reasoning_effort !== undefined ? { reasoning_effort: options.reasoning_effort } : {}),
					...(options.inputs ? { inputs: options.inputs } : {}),
				}),
				signal: options.signal
					? AbortSignal.any([options.signal, AbortSignal.timeout(45_000)])
					: AbortSignal.timeout(45_000),
			})
			if (!response.ok) throw new ClaraApiError(await response.text(), response.status, "")
			const receipt = (await response.json()) as { playbookRunId: string }
			try {
				const body = await live.openPlaybook(id, receipt.playbookRunId, options.signal)
				if (!body) throw new ClaraApiError("Live playbook replay unavailable; open its saved run", 409, "")
				return body
			} catch (error) {
				// The POST succeeded. Losing replay must never turn an accepted start into a rejected one.
				throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
					acceptedRunId: receipt.playbookRunId,
				})
			}
		},
		reconnectRun: async (id: string, signal?: AbortSignal) => {
			const response = await fetch(withApiBase(`/api/playbooks/${encodeURIComponent(id)}/run`), {
				credentials: "same-origin",
				headers: profileHeaders({ Accept: "application/json", [LIVE_RECEIPT_HEADER]: "1" }),
				signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(45_000)]) : AbortSignal.timeout(45_000),
			})
			if (!response.ok) throw new ClaraApiError(await response.text(), response.status, "")
			const receipt = (await response.json()) as { playbookRunId: string | null }
			return receipt.playbookRunId ? live.openPlaybook(id, receipt.playbookRunId, signal) : null
		},
	},
}
