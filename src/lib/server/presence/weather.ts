import type { MCPClientHandle } from "../integrations/mcp"
import type { MCPPoolLease } from "../integrations/mcp-pool"

interface WeatherObservation {
	line: string
	observedAt: number
}

/** One coalesced, bounded lookup; expired observations are never served on failure. */
export class RoomWeather {
	private cached: WeatherObservation | undefined
	private validUntil = 0
	private retryAt = 0
	private pending: Promise<string | undefined> | undefined
	constructor(
		private load: (signal: AbortSignal) => Promise<WeatherObservation | undefined>,
		private now = Date.now,
		private timeoutMs = 2_000,
	) {}
	async current(): Promise<string | undefined> {
		const now = this.now()
		if (this.cached && now < this.validUntil) return this.cached.line
		if (this.pending) return this.pending
		if (now < this.retryAt) return undefined
		this.pending = this.refresh().finally(() => {
			this.pending = undefined
		})
		return this.pending
	}
	private async refresh(): Promise<string | undefined> {
		const controller = new AbortController()
		let timer: ReturnType<typeof setTimeout> | undefined
		try {
			const observation = await Promise.race([
				Promise.resolve().then(() => this.load(controller.signal)),
				new Promise<undefined>((resolve) => {
					timer = setTimeout(() => {
						controller.abort()
						resolve(undefined)
					}, this.timeoutMs)
				}),
			])
			const now = this.now()
			// The installed weather MCP reports the closest hourly UTC observation.
			if (
				!observation ||
				observation.observedAt < now - 75 * 60_000 ||
				observation.observedAt > now + 60 * 60_000
			)
				return undefined
			this.cached = observation
			this.validUntil = Math.min(now + 10 * 60_000, observation.observedAt + 75 * 60_000)
			return observation.line
		} catch {
			return undefined
		} finally {
			clearTimeout(timer)
			this.retryAt = this.now() + 60_000
		}
	}
}

const caches = new WeakMap<MCPClientHandle, RoomWeather>()

export async function currentRoomWeather(lease?: MCPPoolLease): Promise<string | undefined> {
	const handle = lease
		?.handles?.()
		.find(
			(item) =>
				item.name === "weather" && item.client && item.tools.some((t) => t.name === "get_weather_details"),
		)
	if (!handle?.client) return undefined
	let cache = caches.get(handle)
	if (!cache) {
		cache = new RoomWeather(async (signal) => {
			const result = await handle.client!.callTool(
				{ name: "get_weather_details", arguments: { city: "Corinth", include_forecast: false } },
				undefined,
				{ signal, timeout: 2_000 },
			)
			if (result.isError || !Array.isArray(result.content)) return undefined
			for (const block of result.content as { type?: unknown; text?: unknown }[]) {
				if (block?.type !== "text" || typeof block.text !== "string") continue
				const data = JSON.parse(block.text) as Record<string, unknown> | null
				if (
					!data ||
					data.error ||
					typeof data.temperature_c !== "number" ||
					!Number.isFinite(data.temperature_c) ||
					typeof data.weather_description !== "string" ||
					typeof data.time !== "string"
				)
					continue
				const observedAt = Date.parse(/[Zz]|[+-]\d\d:\d\d$/.test(data.time) ? data.time : `${data.time}Z`)
				if (!Number.isFinite(observedAt)) continue
				const description = data.weather_description.replace(/[\r\n]+/g, " ").trim()
				if (!description) continue
				return { line: `${data.temperature_c}°C, ${description}`, observedAt }
			}
			return undefined
		})
		caches.set(handle, cache)
	}
	return cache.current()
}
