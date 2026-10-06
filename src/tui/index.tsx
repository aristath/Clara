import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { Box, Text, render as renderInk, useInput, useWindowSize, type Instance, type Key } from "ink"
import { useEffect, useState } from "react"
import stringWidth from "string-width"
import {
	createClaraClient,
	displayText,
	errorMessage,
	isAbortError,
	parseSegments,
	textContent,
	type CalendarEvent,
	type EventDateParts,
	type ClaraStatus,
	type LocalChatMessage,
	type MessageContent,
	type SessionRow,
	type TodoItem,
} from "@clara/shared"
import { getAssetPath } from "$lib/server/chat/assets"
import { playAudioAsset } from "$lib/server/integrations/audio-output"
import { getEventHandle, type JsonObject } from "$lib/server/events/store"
import { callMCPTool, canonicalMcpToolName } from "$lib/server/integrations/mcp"
import { acquireMcpPool } from "$lib/server/integrations/mcp-pool"
import { serviceAuthHeaders } from "$lib/server/core/service-auth"
import { startClaraServer } from "../server/runtime"

const execFileAsync = promisify(execFile)
const terminalImages = new Map<string, string>()
const terminalAudio = new Map<string, string>()
const POLL_MS = 5000
const WEATHER_POLL_MS = 30 * 60 * 1000
const CURSOR_BLINK_MS = 500
const SPINNER_MS = 80
const CHAT_IDLE_MS = 5 * 60 * 1000
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]
const CLOCK_TICK_MS = 1000
const SYSTEM_PROBE_TIMEOUT_MS = 2000
const CALENDAR_LOOKAHEAD_DAYS = 60
const WIDE_WEATHER_MIN_WIDTH = 72
const STACKED_WEATHER_MIN_WIDTH = 36
const ACCENT_COLOR = "#FFB000" // amber
// Block fill shades for the clock: weekday light, date medium, time dark, dashes light.
const SHADE_LIGHT = "░"
const SHADE_MEDIUM = "▒"
const SHADE_DARK = "▓"

// Five-line "big" font drawn with solid block characters. Each glyph is exactly five rows;
// widths may differ per glyph and are padded at render time.
const BIG_FONT_ROWS = 5
const BIG_FONT: Record<string, string[]> = {
	"0": ["███", "█ █", "█ █", "█ █", "███"],
	"1": [" █ ", "██ ", " █ ", " █ ", "███"],
	"2": ["███", "  █", "███", "█  ", "███"],
	"3": ["███", "  █", "███", "  █", "███"],
	"4": ["█ █", "█ █", "███", "  █", "  █"],
	"5": ["███", "█  ", "███", "  █", "███"],
	"6": ["███", "█  ", "███", "█ █", "███"],
	"7": ["███", "  █", "  █", " █ ", " █ "],
	"8": ["███", "█ █", "███", "█ █", "███"],
	"9": ["███", "█ █", "███", "  █", "███"],
	M: ["█   █", "██ ██", "█ █ █", "█   █", "█   █"],
	O: ["███", "█ █", "█ █", "█ █", "███"],
	N: ["█  █", "██ █", "█ ██", "█  █", "█  █"],
	T: ["███", " █ ", " █ ", " █ ", " █ "],
	U: ["█ █", "█ █", "█ █", "█ █", "███"],
	E: ["███", "█  ", "███", "█  ", "███"],
	W: ["█   █", "█   █", "█ █ █", "██ ██", "█   █"],
	D: ["██ ", "█ █", "█ █", "█ █", "██ "],
	H: ["█ █", "█ █", "███", "█ █", "█ █"],
	F: ["███", "█  ", "███", "█  ", "█  "],
	R: ["██ ", "█ █", "██ ", "█ █", "█ █"],
	I: ["███", " █ ", " █ ", " █ ", "███"],
	S: ["███", "█  ", "███", "  █", "███"],
	A: ["███", "█ █", "███", "█ █", "█ █"],
	":": [" ", "█", " ", "█", " "],
	"-": ["   ", "   ", "███", "   ", "   "],
	" ": ["  ", "  ", "  ", "  ", "  "],
}

// Two-line block font packed from four-pixel-tall glyphs. It keeps the clock bold
// while taking much less vertical and horizontal space than BIG_FONT.
const MEDIUM_BLOCK_FONT_ROWS = 2
const MEDIUM_BLOCK_FONT: Record<string, string[]> = {
	"0": ["█▀█", "█▄█"],
	"1": ["▄█ ", "▄█▄"],
	"2": ["▀▀█", "█▀▀"],
	"3": ["▀▀█", "▀▀█"],
	"4": ["█ █", "▀▀█"],
	"5": ["█▀▀", "▀▀█"],
	"6": ["█▀▀", "█▀█"],
	"7": ["▀▀█", " █ "],
	"8": ["█▀█", "█▀█"],
	"9": ["█▀█", "▀▀█"],
	M: ["█▄▄█", "█  █"],
	O: ["█▀█", "█▄█"],
	N: ["█▄ █", "█ ▀█"],
	T: ["▀█▀", " █ "],
	U: ["█ █", "█▄█"],
	E: ["█▀▀", "█▀▀"],
	W: ["█   █", "█▄█▄█"],
	D: ["█▀▄", "█▄▀"],
	H: ["█ █", "█▀█"],
	F: ["█▀▀", "█▀▀"],
	R: ["█▀▄", "█▀▄"],
	I: ["▀█▀", "▄█▄"],
	S: ["█▀▀", "▀▀█"],
	A: ["█▀█", "█▀█"],
	":": ["▄", "▄"],
	"-": ["   ", "▀▀▀"],
	" ": ["  ", "  "],
}

const WEEKDAYS_SHORT = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"]

// Three-line rounded font for the weather temperature.
const TEMP_FONT_ROWS = 3
const TEMP_FONT: Record<string, string[]> = {
	"0": ["╭─╮", "│ │", "╰─╯"],
	"1": ["╶╮ ", " │ ", " ╵ "],
	"2": ["╶─╮", "╭─╯", "╰─╴"],
	"3": ["╶─╮", "╶─┤", "╶─╯"],
	"4": ["╷ ╷", "╰─┤", "  ╵"],
	"5": ["╭─╴", "╰─╮", "╶─╯"],
	"6": ["╭─╴", "├─╮", "╰─╯"],
	"7": ["╶─╮", "  │", "  ╵"],
	"8": ["╭─╮", "├─┤", "╰─╯"],
	"9": ["╭─╮", "╰─┤", "╶─╯"],
	"-": ["   ", "╶─╴", "   "],
	"/": ["  ╱", " ╱ ", "╱  "],
	"°": ["╭╮", "╰╯", "  "],
	C: ["╭─╴", "│  ", "╰─╴"],
	" ": [" ", " ", " "],
}

// Three-line condition icons. Independent flags (clouds, rain, snow) render side by side.
const WEATHER_ICONS: Record<string, string[]> = {
	sun: [" ╲│╱ ", "─ ☀ ─", " ╱│╲ "],
	cloud: [" ╭──╮ ", "╭╯  ╰╮", "╰────╯"],
	rain: [" ╱ ╱ ", "╱ ╱  ", " ╱ ╱ "],
	snow: [" ✧ ✧ ", "✧ ✧ ✧", " ✧ ✧ "],
	thunder: ["╶─╮ ", " ╭╯ ", "╶╯  "],
}
const TERMINAL_SESSION_NAME = "Terminal"
const EMY_LOCATION_ID = 1073 // KORINTHOS (M. KORINTHIAS); pinned id beats name matching
const EMY_LOCATION_LABEL = "Korinthos"
type ViewMode = "kiosk" | "chat"
type ClockMode = "wide" | "medium" | "stacked" | "compact"

interface SystemStats {
	cpu: MetricReading
	ram: MetricReading
	gpu: MetricReading
	vram: MetricReading
	disk: MetricReading
}

interface MetricReading {
	pct: number | null
	temp: number | null
}

interface CpuSample {
	idle: number
	total: number
}

interface GpuStats {
	gpuPct: number | null
	vramPct: number | null
	gpuTemp: number | null
}

interface DurationParts {
	years: number
	months: number
	weeks: number
	days: number
	hours: number
	minutes: number
	seconds: number
}

interface WeatherAlert {
	event: string
	severity: string
}

interface WeatherState {
	days: EmyDay[]
	alert: WeatherAlert | null
	summary: string
	updatedAt: number
	error: string | null
}

interface ChatLine {
	role: "user" | "assistant" | "system"
	text: string
}

type TuiCalendarEvent = CalendarEvent & {
	occurrenceKey: string
	recurring: boolean
}

interface StyledLine {
	text: string
	color?: string
	bold?: boolean
	italic?: boolean
	dimColor?: boolean
}

interface TuiState {
	status: ClaraStatus
	events: TuiCalendarEvent[]
	todos: TodoItem[]
	system: SystemStats
	weather: WeatherState
	chatSession: SessionRow | null
	chatLines: ChatLine[]
	streaming: string
	scroll: number
	mode: ViewMode
	lastChatActivityAt: number
	input: string
	busy: boolean
	notice: string
}

const state: TuiState = {
	status: { text: "", updatedAt: 0 },
	events: [],
	todos: [],
	system: {
		cpu: { pct: null, temp: null },
		ram: { pct: null, temp: null },
		gpu: { pct: null, temp: null },
		vram: { pct: null, temp: null },
		disk: { pct: null, temp: null },
	},
	weather: { days: [], alert: null, summary: "", updatedAt: 0, error: null },
	chatSession: null,
	chatLines: [],
	streaming: "",
	scroll: 0,
	mode: "kiosk",
	lastChatActivityAt: 0,
	input: "",
	busy: false,
	notice: "",
}

let closed = false
let renderTimer: NodeJS.Timeout | null = null
let cursorTimer: NodeJS.Timeout | null = null
let corePollTimer: NodeJS.Timeout | null = null
let weatherPollTimer: NodeJS.Timeout | null = null
let cursorVisible = true
let inputCursor = 0
let lastCpuSample: CpuSample | null = null
let spinnerIndex = 0
let ink: Instance | null = null
let requestInkRender: (() => void) | null = null
let coreRefreshInFlight = false
let weatherRefreshInFlight = false
let activeChatAbort: AbortController | null = null
let activeChatSessionId: string | null = null
let activeChatRunId: string | null = null
let chatCancelRequested = false

if (!process.stdin.isTTY || !process.stdout.isTTY) {
	throw new Error("Clara TUI requires a terminal")
}

const server = startClaraServer({ log: false })
const clara = createClaraClient({
	baseUrl: `http://127.0.0.1:${server.port}`,
	fetcher: serviceFetch,
})

ink = renderInk(<TuiApp />, {
	alternateScreen: true,
	exitOnCtrlC: false,
	interactive: true,
	maxFps: 30,
	patchConsole: true,
})
scheduleCursorBlink()
const spinnerTimer = setInterval(() => {
	if (!state.busy) return
	spinnerIndex = (spinnerIndex + 1) % SPINNER_FRAMES.length
	renderSoon()
}, SPINNER_MS)
const idleTimer = setInterval(checkChatIdle, 1000)
const clockTimer = setInterval(() => {
	if (state.mode === "kiosk") renderSoon()
}, CLOCK_TICK_MS)

process.on("SIGINT", () => void shutdown())
process.on("SIGTERM", () => void shutdown())
process.on("uncaughtException", (err) => {
	state.notice = errorMessage(err)
	render()
	void shutdown(1)
})

void boot()

async function boot() {
	try {
		await Promise.all([refreshCore(), refreshWeather(true)])
		state.chatSession = await resolveTerminalSession()
		state.chatLines = await loadTerminalChatLines(state.chatSession)
	} catch (err) {
		state.notice = errorMessage(err)
	}
	render()
	corePollTimer = setInterval(() => void refreshCore(), POLL_MS)
	weatherPollTimer = setInterval(() => void refreshWeather(false), WEATHER_POLL_MS)
}

async function refreshCore() {
	if (coreRefreshInFlight) return
	coreRefreshInFlight = true
	try {
		const [status, events, todos, system] = await Promise.all([
			clara.status.get(),
			Promise.resolve().then(() => readCalendarEvents()),
			clara.todos.list({ done: false }),
			readSystemStats(),
		])
		state.status = status.status
		state.events = events
		state.todos = todos.todos
		state.system = system
		state.notice = state.busy ? state.notice : ""
	} catch (err) {
		state.notice = errorMessage(err)
	} finally {
		coreRefreshInFlight = false
	}
	renderSoon()
}

function readCalendarEvents(): TuiCalendarEvent[] {
	const from = new Date()
	from.setHours(0, 0, 0, 0)
	const to = new Date(from)
	to.setDate(to.getDate() + CALENDAR_LOOKAHEAD_DAYS)
	const occurrences = getEventHandle().listOccurrences({
		from: datePartsFromDate(from),
		to: datePartsFromDate(to),
	})
	return occurrences.flatMap((occurrence) => {
		const at = eventDatePartsFromJson(occurrence.at)
		if (!at) return []
		return [
			{
				id: occurrence.itemId,
				title: occurrence.title,
				description: occurrence.description,
				allDay: occurrence.allDay,
				metadata: occurrence.metadata,
				at,
				duration: occurrence.duration,
				recurrence: occurrence.recurrence,
				recurring: occurrence.recurring,
				occurrenceKey: `${occurrence.itemId}:${JSON.stringify(occurrence.at)}`,
			},
		]
	})
}

function datePartsFromDate(date: Date): JsonObject {
	return { year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate() }
}

function eventDatePartsFromJson(value: JsonObject): EventDateParts | null {
	const year = integerField(value.year)
	const month = integerField(value.month)
	const day = integerField(value.day)
	if (year === null || month === null || day === null) return null
	const hour = integerField(value.hour)
	const minute = integerField(value.minute)
	const second = integerField(value.second)
	return {
		year,
		month,
		day,
		...(hour === null ? {} : { hour }),
		...(minute === null ? {} : { minute }),
		...(second === null ? {} : { second }),
	}
}

function integerField(value: unknown): number | null {
	return typeof value === "number" && Number.isInteger(value) ? value : null
}

async function refreshWeather(force: boolean) {
	if (!force && Date.now() - state.weather.updatedAt < WEATHER_POLL_MS) return
	if (weatherRefreshInFlight) return
	weatherRefreshInFlight = true
	try {
		const settings = await clara.settings.get()
		const lease = await acquireMcpPool(settings.mcpServers ?? [])
		let forecastRaw: string
		let alertsRaw: string
		try {
			const handles = lease.handles()
			const weatherHandle = handles.find((handle) => handle.tools.some((tool) => tool.name === "get_forecast"))
			if (!weatherHandle) {
				state.weather = emptyWeather("")
				renderSoon()
				return
			}
			;[forecastRaw, alertsRaw] = await Promise.all([
				callMCPTool([weatherHandle], canonicalMcpToolName(weatherHandle.name, "get_forecast"), {
					location_id: EMY_LOCATION_ID,
				}),
				callMCPTool([weatherHandle], canonicalMcpToolName(weatherHandle.name, "get_alerts"), {}).catch(
					() => "",
				),
			])
		} finally {
			await lease.release()
		}
		const days = parseEmyForecast(forecastRaw)
		if (days.length === 0) {
			state.weather = emptyWeather(truncate(forecastRaw.replace(/\s+/g, " ").trim(), 120))
			renderSoon()
			return
		}
		const alert = selectEmyAlert(alertsRaw)
		state.weather = {
			days,
			alert,
			summary: emyWeatherSummary(days[0], alert),
			updatedAt: Date.now(),
			error: null,
		}
	} catch (err) {
		state.weather = { ...emptyWeather(`${EMY_LOCATION_LABEL}: weather unavailable`), error: errorMessage(err) }
	} finally {
		weatherRefreshInFlight = false
	}
	renderSoon()
}

function emptyWeather(summary: string): WeatherState {
	return { days: [], alert: null, summary, updatedAt: Date.now(), error: null }
}

interface EmyForecastDay {
	date?: string
	condition?: string
	temp_min_c?: number
	temp_max_c?: number
	wind_speed_ms?: number
	wind_compass?: string
	precipitation_probability_pct?: number
}

interface EmyForecastResponse {
	forecast?: EmyForecastDay[]
}

interface EmyAlert {
	event?: string
	severity?: string
	expires?: string
	areas?: string[]
}

interface EmyAlertsResponse {
	alerts?: EmyAlert[]
}

interface EmyDay {
	date: string
	condition: string
	minC: number
	maxC: number
	windCompass: string
	windMs: number
	precipPct: number
}

function parseEmyForecast(raw: string): EmyDay[] {
	try {
		const data = JSON.parse(raw) as EmyForecastResponse
		const days: EmyDay[] = []
		for (const day of data.forecast ?? []) {
			const minC = Number(day.temp_min_c)
			const maxC = Number(day.temp_max_c)
			if (!Number.isFinite(minC) || !Number.isFinite(maxC)) continue
			const windMs = Number(day.wind_speed_ms)
			const precip = Number(day.precipitation_probability_pct)
			days.push({
				date: String(day.date ?? ""),
				condition: String(day.condition ?? ""),
				minC,
				maxC,
				windCompass: String(day.wind_compass ?? ""),
				windMs: Number.isFinite(windMs) ? windMs : 0,
				precipPct: Number.isFinite(precip) ? precip : 0,
			})
		}
		return days
	} catch {
		return []
	}
}

const ALERT_SEVERITY_RANK: Record<string, number> = { extreme: 4, severe: 3, moderate: 2, minor: 1 }

// Korinthos sits in EMY's East Peloponnese warning zone. Match spelling variants
// ("East Peloponnese", "Eastern Peloponnesos") without ever matching West Peloponnese.
function inKorinthosZone(area: string): boolean {
	const text = area.toLowerCase()
	return text.includes("peloponnes") && text.includes("east")
}

function selectEmyAlert(raw: string): WeatherAlert | null {
	if (!raw) return null
	try {
		const data = JSON.parse(raw) as EmyAlertsResponse
		const now = Date.now()
		const relevant = (data.alerts ?? [])
			.filter((alert) => (alert.areas ?? []).some(inKorinthosZone))
			.filter((alert) => {
				const expires = Date.parse(alert.expires ?? "")
				return !Number.isFinite(expires) || expires >= now
			})
			.sort(
				(a, b) =>
					(ALERT_SEVERITY_RANK[(b.severity ?? "").toLowerCase()] ?? 0) -
					(ALERT_SEVERITY_RANK[(a.severity ?? "").toLowerCase()] ?? 0),
			)
		const top = relevant[0]
		return top ? { event: String(top.event ?? "Weather warning"), severity: String(top.severity ?? "") } : null
	} catch {
		return null
	}
}

function emyWeatherSummary(today: EmyDay, alert: WeatherAlert | null): string {
	const base =
		`${EMY_LOCATION_LABEL}: ${Math.round(today.minC)}–${Math.round(today.maxC)}°C ${today.condition}`.trim()
	return alert ? `${base} ⚠ ${alert.event}` : base
}

// Map a free-text condition phrase to independent icon flags shown side by side.
function deriveConditions(condition: string): string[] {
	const text = condition.toLowerCase()
	const icons: string[] = []
	if (/cloud|overcast/.test(text)) icons.push("cloud")
	if (/thunder|lightning/.test(text)) icons.push("thunder")
	if (/rain|drizzle|shower/.test(text)) icons.push("rain")
	if (/snow|sleet|flurr/.test(text)) icons.push("snow")
	if (icons.length === 0) icons.push("sun")
	return icons
}

async function openTerminalAsset(assets: Map<string, string>, index = assets.size) {
	try {
		const assetId = [...assets.keys()][index - 1]
		const path = assetId ? getAssetPath(assetId) : null
		if (!path) throw new Error("Attachment not found.")
		if (assets === terminalAudio) {
			await playAudioAsset(assetId)
			state.notice = ""
			render()
			return
		}
		// Clara's desktop service runs in Toolbox; open the image with the host's
		// viewer rather than requiring graphical applications inside the container.
		const toolbox = existsSync("/run/.toolboxenv")
		await execFileAsync(toolbox ? "flatpak-spawn" : "xdg-open", toolbox ? ["--host", "xdg-open", path] : [path], {
			timeout: 10_000,
		})
		state.notice = ""
	} catch (err) {
		state.notice = errorMessage(err)
	}
	render()
}

function terminalMessageText(content: MessageContent): string {
	return content.parts
		.map((part) => {
			if (part.type === "text") return tuiVisibleAssistantText(part.text)
			if (part.type === "audio") {
				terminalAudio.set(part.assetId, part.filename)
				const index = [...terminalAudio.keys()].indexOf(part.assetId) + 1
				return `Audio ${index}: ${part.filename} — /audio ${index} to play`
			}
			if (part.type !== "image") return ""
			terminalImages.set(part.assetId, part.filename)
			const index = [...terminalImages.keys()].indexOf(part.assetId) + 1
			return `Image ${index}: ${part.filename} — /image ${index} to open`
		})
		.filter(Boolean)
		.join("\n")
}

async function sendChat() {
	const imageCommand = /^\/(image|audio)(?:\s+(\d+))?$/.exec(state.input.trim())
	if (imageCommand) {
		state.input = ""
		inputCursor = 0
		await openTerminalAsset(
			imageCommand[1] === "audio" ? terminalAudio : terminalImages,
			imageCommand[2] ? Number(imageCommand[2]) : undefined,
		)
		return
	}
	const text = state.input.trim()
	if (!text || state.busy) return
	const controller = new AbortController()
	activeChatAbort = controller
	activeChatSessionId = null
	activeChatRunId = null
	chatCancelRequested = false
	enterChatMode()
	state.input = ""
	inputCursor = 0
	state.busy = true
	state.notice = "Sending..."
	state.streaming = ""
	state.scroll = 0
	state.chatLines.push({ role: "user", text })
	render()

	try {
		const session = state.chatSession ?? (await resolveTerminalSession())
		state.chatSession = session
		activeChatSessionId = session.id
		const history = await clara.sessions.messages(session.id)
		await clara.sessions.appendMessage(session.id, "user", textContent(text))
		const messages: LocalChatMessage[] = [
			...history.map((message) => ({
				id: message.id,
				role: message.role,
				content: message.content,
			})),
			{ role: "user", content: textContent(text) },
		]
		const stream = await clara.chat.start({ sessionId: session.id, messages }, controller.signal)
		activeChatRunId = stream.runId
		let visible = ""
		const result = await clara.chat.readStream(stream.body, {
			onContent: (next) => {
				if (controller.signal.aborted) return
				visible = terminalMessageText(next)
				state.streaming = visible
				touchChatActivity()
				renderSoon()
			},
		})
		if (result.type === "error") throw new Error(result.error)
		state.chatLines.push({ role: "assistant", text: visible.trim() || "(no visible reply)" })
		state.notice = ""
	} catch (err) {
		if (state.streaming.trim()) state.chatLines.push({ role: "assistant", text: state.streaming })
		if (chatCancelRequested || isAbortError(err)) {
			state.chatLines.push({ role: "system", text: "Cancelled." })
			state.notice = "Cancelled."
			return
		}
		const message = errorMessage(err)
		state.chatLines.push({ role: "system", text: message })
		state.notice = message
	} finally {
		state.streaming = ""
		state.busy = false
		if (activeChatAbort === controller) activeChatAbort = null
		activeChatSessionId = null
		activeChatRunId = null
		chatCancelRequested = false
		touchChatActivity()
		render()
	}
}

async function cancelChat() {
	if (!state.busy) return
	chatCancelRequested = true
	activeChatAbort?.abort()
	state.notice = "Cancelling..."
	render()
	const sessionId = activeChatSessionId ?? state.chatSession?.id
	if (!sessionId) return
	try {
		await clara.chat.stop(sessionId, activeChatRunId)
	} catch (err) {
		state.notice = errorMessage(err)
	}
}

async function resolveTerminalSession(): Promise<SessionRow> {
	const sessions = await listTerminalSessionCandidates()
	const existing = sessions
		.filter((session) => session.name.trim().toLowerCase() === TERMINAL_SESSION_NAME.toLowerCase())
		.sort((a, b) => b.updated_at - a.updated_at)[0]
	if (!existing) return clara.sessions.create(TERMINAL_SESSION_NAME)
	if (existing.archived_at) return clara.sessions.update(existing.id, { archived: false })
	return existing
}

async function listTerminalSessionCandidates(): Promise<SessionRow[]> {
	const [active, archived] = await Promise.all([clara.sessions.list(false), clara.sessions.list(true)])
	return [...active, ...archived]
}

async function loadTerminalChatLines(session: SessionRow): Promise<ChatLine[]> {
	const messages = await clara.sessions.messages(session.id)
	terminalImages.clear()
	terminalAudio.clear()
	return messages.flatMap((message) => {
		const text = message.role === "assistant" ? terminalMessageText(message.content) : displayText(message.content)
		return text ? [{ role: message.role, text }] : []
	})
}

function tuiVisibleAssistantText(raw: string): string {
	return parseSegments(raw)
		.filter((segment) => segment.type === "text")
		.map((segment) => segment.text)
		.join("")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim()
}

function renderSoon() {
	if (renderTimer) return
	renderTimer = setTimeout(() => {
		renderTimer = null
		render()
	}, 50)
}

function render() {
	if (closed) return
	requestInkRender?.()
}

function TuiApp() {
	const [, forceRender] = useState(0)
	const { columns, rows } = useWindowSize()
	useEffect(() => {
		requestInkRender = () => forceRender((version) => version + 1)
		return () => {
			requestInkRender = null
		}
	}, [])
	useInput(handleInkInput)

	const width = Math.max(1, columns)
	const height = Math.max(1, rows)
	const clockMode = clockModeForWidth(width)
	const fixedRows = state.mode === "chat" ? 2 : clockRows(clockMode) + 2
	const bodyHeight = Math.max(0, height - fixedRows)

	return (
		<Box flexDirection="column" width={width} height={height}>
			{state.mode === "kiosk" ? <BigClock width={width} mode={clockMode} /> : <TopBar />}
			<Box flexDirection="column" height={bodyHeight} overflow="hidden">
				{state.mode === "chat" ? <ChatPane width={width} height={bodyHeight} /> : <KioskPane width={width} />}
			</Box>
			{state.mode === "kiosk" ? <StatsBar /> : null}
			<InputLine width={width} />
		</Box>
	)
}

function TopBar() {
	const now = new Date()
	const date = `${weekday(now)} ${formatDayMonth(now)}`
	const time = formatHourMinute(now)
	const left = joinLine([date, time, state.weather.summary])
	const stats = renderSystemStats()
	const right = state.busy ? `${stats}  ${spinnerFrame()}` : stats
	return (
		<Box justifyContent="space-between" width="100%">
			<Box flexShrink={1} marginRight={1}>
				<Text wrap="truncate">{left}</Text>
			</Box>
			<Text wrap="truncate">{right}</Text>
		</Box>
	)
}

function StatusBar() {
	if (!state.status.text) return null
	return (
		<Box width="100%" marginBottom={1}>
			<Text wrap="truncate">{state.status.text}</Text>
		</Box>
	)
}

function StatsBar() {
	return (
		<Box width="100%">
			<Text wrap="truncate" dimColor>
				{renderSystemStats()}
			</Text>
		</Box>
	)
}

function KioskPane({ width }: { width: number }) {
	const events = calendarEvents(state.events)
	return (
		<Box flexDirection="column" flexGrow={1} overflow="hidden">
			<WeatherSection width={width} />
			<StatusBar />
			<SectionHeader label="Calendar + Todos" />
			{events.length === 0 ? (
				<Text color="gray">No calendar events.</Text>
			) : (
				events.map((event) => (
					<Text key={event.occurrenceKey} bold={isToday(event)} wrap="truncate">
						{eventWhen(event)} {event.title}
					</Text>
				))
			)}
			{state.todos.length === 0 ? <Text color="gray">No open todos.</Text> : null}
			{state.todos.map((todo) => (
				<Text key={todo.id} italic wrap="truncate">
					{todo.done ? "x" : "-"} {todo.title}
				</Text>
			))}
		</Box>
	)
}

function BigClock({ width, mode }: { width: number; mode: ClockMode }) {
	const now = new Date()
	const weekday = WEEKDAYS_SHORT[now.getDay()]
	const date = `${pad2(now.getDate())}-${pad2(now.getMonth() + 1)}-${now.getFullYear()}`
	const time = formatHourMinute(now)
	const leftGlyphs: ShadedGlyph[] = [
		...shade(weekday, SHADE_LIGHT),
		...shade(" ", SHADE_LIGHT),
		...Array.from(date, (char) => ({ char, shade: char === "-" ? SHADE_LIGHT : SHADE_MEDIUM })),
	]
	const leftRows = renderShadedGlyphs(leftGlyphs, BIG_FONT, BIG_FONT_ROWS)
	const rightRows = renderShadedGlyphs(shade(time, SHADE_DARK), BIG_FONT, BIG_FONT_ROWS)
	const mediumRows = renderGlyphs(`${weekday} ${date} ${time}`, MEDIUM_BLOCK_FONT, MEDIUM_BLOCK_FONT_ROWS)
	const mediumDateRows = renderGlyphs(`${weekday} ${date}`, MEDIUM_BLOCK_FONT, MEDIUM_BLOCK_FONT_ROWS)
	const mediumTimeRows = renderGlyphs(time, MEDIUM_BLOCK_FONT, MEDIUM_BLOCK_FONT_ROWS)
	if (mode === "compact") {
		return (
			<Box width="100%">
				<Text color={ACCENT_COLOR} bold wrap="truncate">
					{truncate(`${weekday} ${formatDayMonth(now)} ${time}`, width)}
				</Text>
			</Box>
		)
	}
	if (mode === "stacked") {
		return (
			<Box flexDirection="column" width="100%" overflow="hidden">
				{mediumDateRows.map((row, index) => (
					<Text key={`date-${index}`} color={ACCENT_COLOR} bold wrap="truncate">
						{truncate(row, width)}
					</Text>
				))}
				<Text> </Text>
				{mediumTimeRows.map((row, index) => (
					<Text key={`time-${index}`} color={ACCENT_COLOR} bold wrap="truncate">
						{truncate(row, width)}
					</Text>
				))}
			</Box>
		)
	}
	if (mode === "medium") {
		return (
			<Box flexDirection="column" width="100%" overflow="hidden">
				{mediumRows.map((row, index) => (
					<Text key={index} color={ACCENT_COLOR} bold wrap="truncate">
						{truncate(row, width)}
					</Text>
				))}
			</Box>
		)
	}
	return (
		<Box width="100%" justifyContent="space-between" overflow="hidden">
			<Box flexDirection="column" flexShrink={0}>
				{leftRows.map((row, index) => (
					<Text key={index} color={ACCENT_COLOR} bold wrap="truncate">
						{truncate(row, width)}
					</Text>
				))}
			</Box>
			<Box flexDirection="column" flexShrink={0}>
				{rightRows.map((row, index) => (
					<Text key={index} color={ACCENT_COLOR} bold wrap="truncate">
						{truncate(row, width)}
					</Text>
				))}
			</Box>
		</Box>
	)
}

function clockModeForWidth(width: number): ClockMode {
	const now = new Date()
	const weekday = WEEKDAYS_SHORT[now.getDay()]
	const date = `${pad2(now.getDate())}-${pad2(now.getMonth() + 1)}-${now.getFullYear()}`
	const leftRows = renderShadedGlyphs(
		[
			...shade(weekday, SHADE_LIGHT),
			...shade(" ", SHADE_LIGHT),
			...Array.from(date, (char) => ({ char, shade: char === "-" ? SHADE_LIGHT : SHADE_MEDIUM })),
		],
		BIG_FONT,
		BIG_FONT_ROWS,
	)
	const rightRows = renderShadedGlyphs(shade(formatHourMinute(now), SHADE_DARK), BIG_FONT, BIG_FONT_ROWS)
	const mediumRows = renderGlyphs(
		`${weekday} ${date} ${formatHourMinute(now)}`,
		MEDIUM_BLOCK_FONT,
		MEDIUM_BLOCK_FONT_ROWS,
	)
	const mediumDateRows = renderGlyphs(`${weekday} ${date}`, MEDIUM_BLOCK_FONT, MEDIUM_BLOCK_FONT_ROWS)
	const mediumTimeRows = renderGlyphs(formatHourMinute(now), MEDIUM_BLOCK_FONT, MEDIUM_BLOCK_FONT_ROWS)
	if (blockWidth(leftRows) + blockWidth(rightRows) + 2 <= width) return "wide"
	if (blockWidth(mediumRows) <= width) return "medium"
	if (Math.max(blockWidth(mediumDateRows), blockWidth(mediumTimeRows)) <= width) return "stacked"
	return "compact"
}

function clockRows(mode: ClockMode): number {
	if (mode === "wide") return BIG_FONT_ROWS
	if (mode === "medium") return MEDIUM_BLOCK_FONT_ROWS
	if (mode === "stacked") return MEDIUM_BLOCK_FONT_ROWS * 2 + 1
	return 1
}

function WeatherSection({ width }: { width: number }) {
	const weather = state.weather
	// EMY's forecast array starts at the model-run day, so once the date rolls over it still
	// includes past days. Drop anything before the local "today" so only today + future show.
	const today = todayDateString()
	const upcoming = weather.days.filter((day) => !day.date || day.date >= today)
	const shown = upcoming.length > 0 ? upcoming : weather.days
	if (shown.length === 0) {
		return (
			<Box width="100%" marginY={1}>
				<Text color="gray" wrap="truncate">
					{weather.error ? "Weather unavailable." : weather.summary || "Weather not configured."}
				</Text>
			</Box>
		)
	}
	const todayDay = shown[0]
	if (width < STACKED_WEATHER_MIN_WIDTH) {
		return (
			<Box flexDirection="column" width="100%">
				<Text color={ACCENT_COLOR} wrap="truncate">
					{truncate(emyWeatherSummary(todayDay, weather.alert), width)}
				</Text>
				{shown.slice(1, 3).map((day, index) => (
					<Text key={index} color="gray" wrap="truncate">
						{truncate(formatCompactForecastLine(day), width)}
					</Text>
				))}
			</Box>
		)
	}
	const icons = deriveConditions(todayDay.condition).map((name) => WEATHER_ICONS[name] ?? WEATHER_ICONS.sun)
	const temp = renderGlyphs(`${Math.round(todayDay.minC)}°/${Math.round(todayDay.maxC)}°`, TEMP_FONT, TEMP_FONT_ROWS)
	const left = hjoin([...icons, temp], 3)
	const canRenderWide = width >= WIDE_WEATHER_MIN_WIDTH && blockWidth(left) + 4 < width
	return (
		<Box flexDirection="column" width="100%" overflow="hidden">
			{canRenderWide ? (
				<Box width="100%" overflow="hidden">
					<Box flexDirection="column" flexShrink={0}>
						{left.map((row, index) => (
							<Text key={index} color={ACCENT_COLOR} wrap="truncate">
								{truncate(row, width)}
							</Text>
						))}
					</Box>
					<Box flexDirection="column" flexShrink={1} marginLeft={3}>
						{shown.map((day, index) => (
							<Text key={index} color="gray" wrap="truncate">
								{formatForecastLine(day)}
							</Text>
						))}
					</Box>
				</Box>
			) : (
				<Box flexDirection="column" width="100%" overflow="hidden">
					{left.map((row, index) => (
						<Text key={index} color={ACCENT_COLOR} wrap="truncate">
							{truncate(row, width)}
						</Text>
					))}
					{shown.map((day, index) => (
						<Text key={index} color="gray" wrap="truncate">
							{truncate(formatForecastLine(day), width)}
						</Text>
					))}
				</Box>
			)}
			{weather.alert ? (
				<Text color={alertColor(weather.alert.severity)} wrap="truncate">
					{truncate(`⚠ EMY: ${weather.alert.event}`, width)}
				</Text>
			) : null}
		</Box>
	)
}

function todayDateString(): string {
	const now = new Date()
	return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`
}

function formatForecastLine(day: EmyDay): string {
	const date = day.date ? new Date(`${day.date}T00:00:00Z`) : null
	const weekday = date ? (WEEKDAYS_SHORT[date.getUTCDay()] ?? "") : ""
	const dayMonth = day.date ? `${day.date.slice(8, 10)}/${day.date.slice(5, 7)}` : ""
	const head = [weekday, dayMonth].filter(Boolean).join(" ")
	return `${head}  ${day.condition}  ${day.minC}/${day.maxC}°C  ${day.windCompass} ${day.windMs}m/s  ${day.precipPct}%`
}

function formatCompactForecastLine(day: EmyDay): string {
	const date = day.date ? new Date(`${day.date}T00:00:00Z`) : null
	const weekday = date ? (WEEKDAYS_SHORT[date.getUTCDay()] ?? "") : ""
	return `${weekday} ${Math.round(day.minC)}-${Math.round(day.maxC)}° ${day.condition}`.trim()
}

function alertColor(severity: string): string {
	const value = severity.toLowerCase()
	if (value === "extreme" || value === "severe") return "red"
	if (value === "moderate") return "yellow"
	return "gray"
}

interface ShadedGlyph {
	char: string
	shade: string
}

function shade(text: string, value: string): ShadedGlyph[] {
	return Array.from(text, (char) => ({ char, shade: value }))
}

// Like renderGlyphs, but each glyph's solid blocks (█) are swapped for its shade character.
function renderShadedGlyphs(glyphs: ShadedGlyph[], font: Record<string, string[]>, rows: number): string[] {
	const out: string[] = Array.from({ length: rows }, () => "")
	glyphs.forEach((glyph, index) => {
		const shape = font[glyph.char] ?? font[" "]
		const width = Math.max(...shape.map((line) => textWidth(line)))
		const gap = index === 0 ? "" : " "
		for (let line = 0; line < rows; line++) {
			out[line] += gap + padEnd((shape[line] ?? "").replace(/█/g, glyph.shade), width)
		}
	})
	return out
}

function renderGlyphs(text: string, font: Record<string, string[]>, rows: number): string[] {
	const glyphs = Array.from(text).map((char) => font[char] ?? font[" "])
	const out: string[] = Array.from({ length: rows }, () => "")
	glyphs.forEach((glyph, index) => {
		const width = Math.max(...glyph.map((line) => textWidth(line)))
		const gap = index === 0 ? "" : " "
		for (let line = 0; line < rows; line++) out[line] += gap + padEnd(glyph[line] ?? "", width)
	})
	return out
}

// Concatenate equal-height text blocks horizontally, separated by `gap` spaces.
function hjoin(blocks: string[][], gap: number): string[] {
	const height = Math.max(0, ...blocks.map((block) => block.length))
	const out: string[] = Array.from({ length: height }, () => "")
	blocks.forEach((block, index) => {
		const width = Math.max(0, ...block.map((line) => textWidth(line)))
		for (let line = 0; line < height; line++) {
			out[line] += (index === 0 ? "" : " ".repeat(gap)) + padEnd(block[line] ?? "", width)
		}
	})
	return out
}

function blockWidth(rows: string[]): number {
	return Math.max(0, ...rows.map((row) => textWidth(row)))
}

function padEnd(text: string, width: number): string {
	const deficit = width - textWidth(text)
	return deficit > 0 ? text + " ".repeat(deficit) : text
}

function SectionHeader({ label }: { label: string }) {
	return (
		<Box width="100%">
			<Text color={ACCENT_COLOR} bold wrap="truncate">
				{label}
			</Text>
		</Box>
	)
}

function ChatPane({ width, height }: { width: number; height: number }) {
	const lines: ChatLine[] = state.streaming
		? [...state.chatLines, { role: "assistant", text: state.streaming }]
		: state.chatLines
	const chatRows = lines.flatMap((line) => renderChatLine(line, width))
	const viewport = Math.max(0, height)
	const maxScroll = Math.max(0, chatRows.length - viewport)
	if (state.scroll > maxScroll) state.scroll = maxScroll
	const end = chatRows.length - state.scroll
	const start = Math.max(0, end - viewport)
	const visibleChatRows = chatRows.slice(start, end)
	return (
		<Box flexDirection="column" height={height} overflow="hidden">
			{visibleChatRows.map((line, index) => (
				<StyledText key={`${start + index}-${line.text}`} line={line} />
			))}
		</Box>
	)
}

function StyledText({ line }: { line: StyledLine }) {
	return (
		<Text color={line.color} bold={line.bold} italic={line.italic} dimColor={line.dimColor} wrap="truncate">
			{line.text}
		</Text>
	)
}

function renderChatLine(line: ChatLine, width: number): StyledLine[] {
	if (line.role === "user") return wrap(line.text, width).map((text) => ({ text, color: "yellow" }))
	if (line.role === "system") return wrap(`* ${line.text}`, width).map((text) => ({ text, color: "red" }))
	return renderAssistant(line.text, width)
}

function renderAssistant(text: string, width: number): StyledLine[] {
	const out: StyledLine[] = []
	let inCode = false
	for (const raw of text.split("\n")) {
		if (/^\s*```/.test(raw)) {
			inCode = !inCode
			continue
		}
		if (inCode) {
			for (const row of wrap(raw.replace(/\t/g, "  "), width)) out.push({ text: row, color: ACCENT_COLOR })
			continue
		}
		if (raw.trim() === "") {
			out.push({ text: "" })
			continue
		}
		const headingMatch = /^\s*#{1,6}\s+(.*)$/.exec(raw)
		if (headingMatch) {
			out.push(...wrap(headingMatch[1], width).map((row) => ({ text: row, bold: true })))
			continue
		}
		const bullet = /^\s*[-*+]\s+(.*)$/.exec(raw)
		const numbered = /^\s*(\d+)\.\s+(.*)$/.exec(raw)
		const body = bullet ? `• ${bullet[1]}` : numbered ? `${numbered[1]}. ${numbered[2]}` : raw
		out.push(...wrap(stripInlineMarkdown(body), width).map((row) => ({ text: row })))
	}
	return out
}

function stripInlineMarkdown(text: string): string {
	return text
		.replace(/`([^`]+)`/g, "$1")
		.replace(/\*\*([^*]+)\*\*/g, "$1")
		.replace(/__([^_]+)__/g, "$1")
		.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1$2")
}

function InputLine({ width }: { width: number }) {
	const chars = Array.from(state.input)
	inputCursor = clampInputCursor(inputCursor, chars.length)
	const noticeWidth = state.notice ? Math.min(Math.max(12, Math.floor(width / 3)), Math.max(0, width - 4)) : 0
	const inputWidth = Math.max(1, width - noticeWidth - (state.notice ? 3 : 1))
	const { before, cursorChar, after } = inputLineWindow(chars, inputCursor, inputWidth)
	return (
		<Box width="100%" height={1} overflow="hidden">
			<Text> </Text>
			<Text>{before}</Text>
			<Text inverse={cursorVisible}>{cursorChar}</Text>
			<Text>{after}</Text>
			{state.notice ? (
				<Text color="red">
					{"  "}
					{truncate(state.notice, noticeWidth)}
				</Text>
			) : null}
		</Box>
	)
}

function inputLineWindow(
	chars: string[],
	cursor: number,
	width: number,
): { before: string; cursorChar: string; after: string } {
	const cursorChar = chars[cursor] ?? " "
	const cursorWidth = Math.max(1, textWidth(cursorChar))
	const remaining = Math.max(0, width - cursorWidth)
	const beforeFull = chars.slice(0, cursor).join("")
	const afterFull = chars.slice(cursor + 1).join("")
	const afterReserve = Math.min(textWidth(afterFull), Math.floor(remaining / 2))
	const before = tailCells(beforeFull, remaining - afterReserve)
	const after = sliceCells(afterFull, remaining - textWidth(before))
	return { before, cursorChar, after }
}

function handleInkInput(input: string, key: Key) {
	if (state.mode === "chat") touchChatActivity()
	if (state.mode === "chat" && key.ctrl && input === "o") {
		void openTerminalAsset(terminalImages)
		return
	}
	if (key.ctrl && input === "c") {
		void shutdown()
		return
	}
	if (key.return) {
		void sendChat()
		return
	}
	if (key.pageUp) {
		enterChatMode()
		scrollChat(chatPageSize())
		return
	}
	if (key.pageDown) {
		enterChatMode()
		scrollChat(-chatPageSize())
		return
	}
	if (key.upArrow) {
		enterChatMode()
		scrollChat(1)
		return
	}
	if (key.downArrow) {
		enterChatMode()
		scrollChat(-1)
		return
	}
	if (key.leftArrow) {
		moveInputCursor(-1)
		return
	}
	if (key.rightArrow) {
		moveInputCursor(1)
		return
	}
	if (key.home) {
		setInputCursor(0)
		return
	}
	if (key.end) {
		setInputCursor(Array.from(state.input).length)
		return
	}
	if (key.backspace) {
		removeInputCharacter(-1)
		return
	}
	if (key.delete) {
		removeInputCharacter(0)
		return
	}
	if (key.escape) {
		if (state.busy) {
			void cancelChat()
			return
		}
		state.input = ""
		inputCursor = 0
		markCursorActive()
		render()
		return
	}
	if (input && !key.ctrl && !key.meta) {
		insertInputText(input)
		return
	}
}

function insertInputText(text: string) {
	const chars = Array.from(state.input)
	const insert = Array.from(text)
	inputCursor = clampInputCursor(inputCursor, chars.length)
	chars.splice(inputCursor, 0, ...insert)
	state.input = chars.join("")
	inputCursor += insert.length
	markCursorActive()
	render()
}

function removeInputCharacter(offset: -1 | 0) {
	const chars = Array.from(state.input)
	inputCursor = clampInputCursor(inputCursor, chars.length)
	const index = inputCursor + offset
	if (index < 0 || index >= chars.length) {
		markCursorActive()
		render()
		return
	}
	chars.splice(index, 1)
	state.input = chars.join("")
	if (offset < 0) inputCursor -= 1
	markCursorActive()
	render()
}

function scrollChat(delta: number) {
	state.scroll = Math.max(0, state.scroll + delta)
	touchChatActivity()
	render()
}

function enterChatMode() {
	state.mode = "chat"
	touchChatActivity()
}

function touchChatActivity() {
	state.lastChatActivityAt = Date.now()
}

function checkChatIdle() {
	if (state.mode !== "chat" || state.busy) return
	if (Date.now() - state.lastChatActivityAt < CHAT_IDLE_MS) return
	state.mode = "kiosk"
	state.scroll = 0
	renderSoon()
}

function chatPageSize(): number {
	return Math.max(1, (process.stdout.rows ?? 12) - 6)
}

function moveInputCursor(delta: number) {
	setInputCursor(inputCursor + delta)
}

function setInputCursor(next: number) {
	inputCursor = clampInputCursor(next, Array.from(state.input).length)
	markCursorActive()
	render()
}

function clampInputCursor(value: number, length: number): number {
	return Math.max(0, Math.min(length, value))
}

function markCursorActive() {
	cursorVisible = true
	scheduleCursorBlink()
}

function scheduleCursorBlink() {
	if (cursorTimer) clearTimeout(cursorTimer)
	cursorTimer = setTimeout(() => {
		cursorVisible = !cursorVisible
		renderSoon()
		scheduleCursorBlink()
	}, CURSOR_BLINK_MS)
}

async function shutdown(code = 0) {
	if (closed) return
	closed = true
	if (renderTimer) clearTimeout(renderTimer)
	if (cursorTimer) clearTimeout(cursorTimer)
	if (corePollTimer) clearInterval(corePollTimer)
	if (weatherPollTimer) clearInterval(weatherPollTimer)
	clearInterval(spinnerTimer)
	clearInterval(idleTimer)
	clearInterval(clockTimer)
	ink?.unmount()
	try {
		await server.close()
	} finally {
		process.exit(code)
	}
}

function serviceFetch(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
	const headers = new Headers(init.headers)
	for (const [key, value] of Object.entries(serviceAuthHeaders())) headers.set(key, value)
	return fetch(input, { ...init, headers })
}

async function readSystemStats(): Promise<SystemStats> {
	const [cpuPct, ramPct, diskPct, cpuTemp, gpu] = await Promise.all([
		readCpuPct(),
		readRamPct(),
		readDiskPct(),
		readCpuTemp(),
		readGpuStats(),
	])
	return {
		cpu: { pct: cpuPct, temp: cpuTemp },
		ram: { pct: ramPct, temp: null },
		gpu: { pct: gpu.gpuPct, temp: gpu.gpuTemp },
		vram: { pct: gpu.vramPct, temp: null },
		disk: { pct: diskPct, temp: null },
	}
}

async function readCpuTemp(): Promise<number | null> {
	return (await readHwmonTemp("k10temp", "Tctl")) ?? (await readHwmonTemp("k10temp"))
}

async function readCpuPct(): Promise<number | null> {
	const sample = await readCpuSample()
	if (!sample) return null
	const previous = lastCpuSample
	lastCpuSample = sample
	if (!previous) return null
	const idleDelta = sample.idle - previous.idle
	const totalDelta = sample.total - previous.total
	if (totalDelta <= 0) return null
	return clamp(100 * (1 - idleDelta / totalDelta))
}

async function readCpuSample(): Promise<CpuSample | null> {
	try {
		const line = (await readFile("/proc/stat", "utf8")).split("\n")[0] ?? ""
		const fields = line.trim().split(/\s+/).slice(1).map(Number)
		if (fields.length < 4 || fields.some((value) => !Number.isFinite(value))) return null
		const idle = fields[3] + (fields[4] ?? 0)
		const total = fields.reduce((sum, value) => sum + value, 0)
		return { idle, total }
	} catch {
		return null
	}
}

async function readRamPct(): Promise<number | null> {
	try {
		const meminfo = await readFile("/proc/meminfo", "utf8")
		const values = new Map<string, number>()
		for (const line of meminfo.split("\n")) {
			const match = /^([^:]+):\s+(\d+)/.exec(line)
			if (match) values.set(match[1], Number(match[2]))
		}
		const total = values.get("MemTotal")
		const available = values.get("MemAvailable")
		if (!total || available === undefined) return null
		return clamp(((total - available) / total) * 100)
	} catch {
		return null
	}
}

async function readDiskPct(): Promise<number | null> {
	try {
		const { stdout } = await execFileAsync("df", ["-k", "/"], { timeout: SYSTEM_PROBE_TIMEOUT_MS })
		const line = stdout.trim().split("\n")[1]
		const pct = line?.trim().split(/\s+/)[4]?.replace("%", "")
		const value = pct ? Number(pct) : Number.NaN
		return Number.isFinite(value) ? clamp(value) : null
	} catch {
		return null
	}
}

async function readHwmonTemp(chipName: string, label?: string): Promise<number | null> {
	try {
		const directories = await readdir("/sys/class/hwmon", { withFileTypes: true })
		const readings: number[] = []
		for (const entry of directories.filter((item) => item.isDirectory() || item.isSymbolicLink())) {
			const directory = join("/sys/class/hwmon", entry.name)
			if ((await readText(join(directory, "name"))) !== chipName) continue
			const files = await readdir(directory)
			for (const inputFile of files.filter((file) => /^temp\d+_input$/.test(file))) {
				const id = /^temp(\d+)_input$/.exec(inputFile)?.[1]
				if (!id) continue
				if (label) {
					const foundLabel = await readText(join(directory, `temp${id}_label`))
					if (foundLabel?.toLowerCase() !== label.toLowerCase()) continue
				}
				const raw = await readText(join(directory, inputFile))
				const celsius = raw === null ? Number.NaN : Number(raw) / 1000
				if (Number.isFinite(celsius)) readings.push(celsius)
			}
		}
		if (readings.length === 0) return null
		return Math.max(...readings)
	} catch {
		return null
	}
}

async function readGpuStats(): Promise<GpuStats> {
	try {
		const { stdout } = await execFileAsync(
			"nvidia-smi",
			["--query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu", "--format=csv,noheader,nounits"],
			{ timeout: SYSTEM_PROBE_TIMEOUT_MS },
		)
		return parseGpuStats(stdout.trim().split("\n")[0] ?? "")
	} catch {
		return { gpuPct: null, vramPct: null, gpuTemp: null }
	}
}

function parseGpuStats(line: string): GpuStats {
	const fields = line.split(",").map((field) => field.trim())
	const gpuPct = finiteNumber(fields[0])
	const used = finiteNumber(fields[1])
	const total = finiteNumber(fields[2])
	const gpuTemp = finiteNumber(fields[3])
	const vramPct = used !== null && total !== null && total > 0 ? (used / total) * 100 : null
	return { gpuPct, vramPct, gpuTemp }
}

async function readText(path: string): Promise<string | null> {
	try {
		return (await readFile(path, "utf8")).trim()
	} catch {
		return null
	}
}

function calendarEvents(events: TuiCalendarEvent[]): TuiCalendarEvent[] {
	const now = Date.now()
	return events.filter((event) => eventEndTime(event) > now).sort((a, b) => eventTime(a) - eventTime(b))
}

function eventTime(event: CalendarEvent): number {
	const at = event.at
	const hour = at.hour ?? 0
	const minute = at.minute ?? 0
	const second = at.second ?? 0
	return new Date(at.year, at.month - 1, at.day, hour, minute, second).getTime()
}

function eventEndTime(event: CalendarEvent): number {
	return addDuration(new Date(eventTime(event)), effectiveDuration(event)).getTime()
}

function effectiveDuration(event: CalendarEvent): string {
	return event.allDay && event.duration === "PT0S" ? "P1D" : event.duration
}

function addDuration(date: Date, duration: string): Date {
	const parts = parseDuration(duration)
	const result = new Date(date.getTime())
	result.setFullYear(result.getFullYear() + parts.years)
	result.setMonth(result.getMonth() + parts.months)
	result.setDate(result.getDate() + parts.weeks * 7 + parts.days)
	result.setHours(result.getHours() + parts.hours)
	result.setMinutes(result.getMinutes() + parts.minutes)
	result.setSeconds(result.getSeconds() + parts.seconds)
	return result
}

function parseDuration(value: string): DurationParts {
	const match = /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(
		value.trim(),
	)
	if (!match) return { years: 0, months: 0, weeks: 0, days: 0, hours: 0, minutes: 0, seconds: 0 }
	const [, years, months, weeks, days, hours, minutes, seconds] = match
	return {
		years: years ? Number(years) : 0,
		months: months ? Number(months) : 0,
		weeks: weeks ? Number(weeks) : 0,
		days: days ? Number(days) : 0,
		hours: hours ? Number(hours) : 0,
		minutes: minutes ? Number(minutes) : 0,
		seconds: seconds ? Number(seconds) : 0,
	}
}

function eventWhen(event: CalendarEvent): string {
	const at = new Date(eventTime(event))
	if (event.allDay) return formatDayMonth(at)
	return `${formatDayMonth(at)} ${formatHourMinute(at)}`
}

function isToday(event: CalendarEvent): boolean {
	const at = new Date(eventTime(event))
	return at.toDateString() === new Date().toDateString()
}

function weekday(date: Date): string {
	return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][date.getDay()] ?? ""
}

function formatDayMonth(date: Date): string {
	return `${pad2(date.getDate())}/${pad2(date.getMonth() + 1)}`
}

function formatHourMinute(date: Date): string {
	return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

function pad2(value: number): string {
	return String(value).padStart(2, "0")
}

function wrap(text: string, width: number): string[] {
	if (width <= 0) return []
	const words = text.replace(/\s+/g, " ").trim().split(" ").filter(Boolean)
	if (words.length === 0) return [""]
	const rows: string[] = []
	let current = ""
	for (const word of words) {
		if (!current) {
			current = word
		} else if (textWidth(`${current} ${word}`) <= width) {
			current += ` ${word}`
		} else {
			rows.push(truncate(current, width))
			current = word
		}
	}
	if (current) rows.push(truncate(current, width))
	return rows
}

function truncate(text: string, width: number): string {
	if (width <= 0) return ""
	const singleLine = text.replace(/\n/g, " ")
	if (textWidth(singleLine) <= width) return singleLine
	const marker = "…"
	const markerWidth = textWidth(marker)
	if (width <= markerWidth) return sliceCells(marker, width)
	return `${sliceCells(singleLine, width - markerWidth)}${marker}`
}

function textWidth(text: string): number {
	return stringWidth(text)
}

function sliceCells(text: string, width: number): string {
	if (width <= 0) return ""
	let out = ""
	let used = 0
	for (const char of Array.from(text)) {
		const charWidth = textWidth(char)
		if (used + charWidth > width) break
		out += char
		used += charWidth
	}
	return out
}

function tailCells(text: string, width: number): string {
	if (width <= 0) return ""
	let out = ""
	let used = 0
	for (const char of Array.from(text).reverse()) {
		const charWidth = textWidth(char)
		if (used + charWidth > width) break
		out = char + out
		used += charWidth
	}
	return out
}

function joinLine(parts: string[]): string {
	const text = parts
		.map((part) => part.trim())
		.filter(Boolean)
		.join(" | ")
	return text ? ` ${text} ` : ""
}

function spinnerFrame(): string {
	return SPINNER_FRAMES[spinnerIndex % SPINNER_FRAMES.length] ?? ""
}

function renderSystemStats(): string {
	const metrics: [string, MetricReading, boolean][] = [
		["CPU", state.system.cpu, true],
		["RAM", state.system.ram, false],
		["GPU", state.system.gpu, true],
		["VRAM", state.system.vram, false],
		["DISK", state.system.disk, false],
	]
	return metrics.map(([name, metric, showTemp]) => renderMetric(name, metric, showTemp)).join(" | ")
}

function renderMetric(name: string, metric: MetricReading, showTemp: boolean): string {
	const pct = `${name} ${metricPct(metric.pct)}`
	return showTemp ? `${pct} - ${metricTemp(metric.temp)}` : pct
}

function metricPct(value: number | null): string {
	return value === null ? "--" : `${Math.round(value)}%`
}

function metricTemp(value: number | null): string {
	return value === null ? "--°C" : `${Math.round(value)}°C`
}

function finiteNumber(value: unknown): number | null {
	if (value === undefined || value === null || value === "" || value === "N/A") return null
	const parsed = Number(value)
	return Number.isFinite(parsed) ? parsed : null
}

function clamp(value: number): number {
	return Math.max(0, Math.min(100, value))
}
