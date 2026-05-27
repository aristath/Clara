export interface ClaraWebRuntimeConfig {
	apiBaseUrl: string
	routerBasePath: string
}

export const defaultRuntimeConfig: ClaraWebRuntimeConfig = {
	apiBaseUrl: "",
	routerBasePath: "",
}

export async function loadRuntimeConfig(
	fetcher: typeof fetch = fetch,
	baseUri = document.baseURI,
): Promise<ClaraWebRuntimeConfig> {
	const configUrl = new URL("./clara-web.config.json", baseUri)
	try {
		const response = await fetcher(configUrl, { credentials: "same-origin", cache: "no-store" })
		if (response.status === 404) return defaultRuntimeConfig
		if (!response.ok) throw new Error(`HTTP ${response.status}`)
		return normalizeRuntimeConfig(await response.json())
	} catch (error) {
		console.warn("Could not load clara-web.config.json; using defaults.", error)
		return defaultRuntimeConfig
	}
}

export function normalizeRuntimeConfig(input: unknown): ClaraWebRuntimeConfig {
	if (!isRecord(input)) return defaultRuntimeConfig
	return {
		apiBaseUrl: normalizeBaseUrl(input.apiBaseUrl),
		routerBasePath: normalizeRouterBasePath(input.routerBasePath),
	}
}

function normalizeBaseUrl(value: unknown): string {
	return typeof value === "string" ? value.trim().replace(/\/+$/, "") : ""
}

function normalizeRouterBasePath(value: unknown): string {
	if (typeof value !== "string") return ""
	const trimmed = value.trim()
	if (!trimmed || trimmed === "/") return ""
	const normalized = trimmed.startsWith("/") ? trimmed : `/${trimmed}`
	return normalized.replace(/\/+$/, "")
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}
