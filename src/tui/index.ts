import { execFile } from "node:child_process"
import { cpus, freemem, loadavg, totalmem } from "node:os"
import { promisify } from "node:util"
import { emitKeypressEvents, type Key } from "node:readline"
import {
	createClaraClient,
	errorMessage,
	textContent,
	type CalendarEvent,
	type ClaraStatus,
	type LocalChatMessage,
	type SchedulerSnapshot,
	type SessionRow,
	type TodoItem,
} from "@clara/shared"
import { serviceAuthHeaders } from "$lib/server/core/service-auth"
import { startClaraServer } from "../server/runtime"

const execFileAsync = promisify(execFile)
const POLL_MS = 5000
const WEATHER_POLL_MS = 30 * 60 * 1000
const MIN_WIDTH = 78
const MIN_HEIGHT = 22

interface SystemStats {
	cpuPct: number
	ramPct: number
	diskPct: number | null
}

interface WeatherState {
	text: string
	updatedAt: number
	error: string | null
}

interface ChatLine {
	role: "user" | "assistant" | "system"
	text: string
}

interface TuiState {
	status: ClaraStatus
	events: CalendarEvent[]
	todos: TodoItem[]
	scheduler: SchedulerSnapshot | null
	system: SystemStats
	weather: WeatherState
	chatSession: SessionRow | null
	chatLines: ChatLine[]
	tokenStream: string
	input: string
	busy: boolean
	notice: string
}

const server = startClaraServer({ log: false })
const clara = createClaraClient({
	baseUrl: `http://127.0.0.1:${server.port}`,
	fetcher: serviceFetch,
})

const state: TuiState = {
	status: { text: "🙂 Ready", updatedAt: 0 },
	events: [],
	todos: [],
	scheduler: null,
	system: { cpuPct: 0, ramPct: 0, diskPct: null },
	weather: { text: "Weather --", updatedAt: 0, error: null },
	chatSession: null,
	chatLines: [{ role: "system", text: "Clara terminal ready." }],
	tokenStream: "",
	input: "",
	busy: false,
	notice: "",
}

let closed = false
let renderTimer: NodeJS.Timeout | null = null
let cursorVisible = true
const cursorTimer = setInterval(() => {
	cursorVisible = !cursorVisible
	renderSoon()
}, 500)

emitKeypressEvents(process.stdin)
if (process.stdin.isTTY) process.stdin.setRawMode(true)
process.stdin.resume()
process.stdin.on("keypress", onKeypress)
process.stdout.write("\x1b[?1049h\x1b[?25l")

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
		state.chatSession = await clara.sessions.create("Terminal")
		state.notice = "Enter sends. Ctrl-C exits."
	} catch (err) {
		state.notice = errorMessage(err)
	}
	render()
	setInterval(() => void refreshCore(), POLL_MS)
	setInterval(() => void refreshWeather(false), WEATHER_POLL_MS)
}

async function refreshCore() {
	try {
		const [status, events, todos, scheduler, system] = await Promise.all([
			clara.status.get(),
			clara.events.list(),
			clara.todos.list({ done: false }),
			clara.scheduler.get(),
			readSystemStats(),
		])
		state.status = status.status
		state.events = events.events
		state.todos = todos.todos
		state.scheduler = scheduler
		state.system = system
		state.notice = state.busy ? state.notice : ""
	} catch (err) {
		state.notice = errorMessage(err)
	}
	renderSoon()
}

async function refreshWeather(force: boolean) {
	if (!force && Date.now() - state.weather.updatedAt < WEATHER_POLL_MS) return
	const lat = process.env.CLARA_WEATHER_LAT
	const lon = process.env.CLARA_WEATHER_LON
	const label = process.env.CLARA_WEATHER_LABEL
	if (!lat || !lon) {
		state.weather = { text: label ? `${label}: weather --` : "Weather --", updatedAt: Date.now(), error: null }
		return
	}
	try {
		const params = new URLSearchParams({
			latitude: lat,
			longitude: lon,
			current: "temperature_2m,weather_code",
			daily: "temperature_2m_max,temperature_2m_min",
			timezone: "auto",
			forecast_days: "1",
		})
		const response = await fetch(`https://api.open-meteo.com/v1/forecast?${params}`)
		if (!response.ok) throw new Error(`weather HTTP ${response.status}`)
		const payload = (await response.json()) as {
			current?: { temperature_2m?: unknown; weather_code?: unknown }
			daily?: { temperature_2m_max?: unknown[]; temperature_2m_min?: unknown[] }
		}
		const temp = numberText(payload.current?.temperature_2m)
		const min = numberText(payload.daily?.temperature_2m_min?.[0])
		const max = numberText(payload.daily?.temperature_2m_max?.[0])
		const summary = weatherCodeText(payload.current?.weather_code)
		const prefix = label ? `${label}: ` : ""
		state.weather = {
			text: `${prefix}${temp}C ${summary} ${min}/${max}C`,
			updatedAt: Date.now(),
			error: null,
		}
	} catch (err) {
		state.weather = {
			text: label ? `${label}: weather --` : "Weather --",
			updatedAt: Date.now(),
			error: errorMessage(err),
		}
	}
	renderSoon()
}

async function sendChat() {
	const text = state.input.trim()
	if (!text || state.busy) return
	state.input = ""
	state.busy = true
	state.notice = "Sending..."
	state.tokenStream = ""
	state.chatLines.push({ role: "user", text })
	render()

	try {
		const session = state.chatSession ?? (await clara.sessions.create("Terminal"))
		state.chatSession = session
		const history = await clara.sessions.messages(session.id)
		const messages: LocalChatMessage[] = [
			...history.map((message) => ({
				id: message.id,
				role: message.role,
				content: message.content,
			})),
			{ role: "user", content: textContent(text) },
		]
		const stream = await clara.chat.start({ sessionId: session.id, temperature: 0.7, messages })
		let visible = ""
		const result = await clara.chat.readStream(stream.body, {
			onVisibleText: (next) => {
				visible = next
				state.tokenStream = next
				renderSoon()
			},
		})
		if (result.type === "error") throw new Error(result.error)
		state.chatLines.push({ role: "assistant", text: visible.trim() || "(no visible reply)" })
		state.notice = ""
	} catch (err) {
		const message = errorMessage(err)
		state.chatLines.push({ role: "system", text: message })
		state.notice = message
	} finally {
		state.busy = false
		render()
	}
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
	const width = Math.max(process.stdout.columns || MIN_WIDTH, MIN_WIDTH)
	const height = Math.max(process.stdout.rows || MIN_HEIGHT, MIN_HEIGHT)
	const bodyHeight = height - 4
	const leftWidth = Math.floor(width * 0.42)
	const rightWidth = width - leftWidth - 1
	const body = renderBody(leftWidth, rightWidth, bodyHeight)
	const lines = [renderTopBar(width), renderStatusBar(width), ...body, renderInput(width)].slice(0, height)
	process.stdout.write(`\x1b[H${lines.map((line) => fit(line, width)).join("\n")}`)
}

function renderTopBar(width: number): string {
	const now = new Date()
	const date = now.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })
	const time = now.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
	return fit(` ${date} | ${time} | ${state.weather.text} `, width)
}

function renderStatusBar(width: number): string {
	const scheduler = state.scheduler
	const queued = scheduler?.summary.queuedWork ?? 0
	const running = scheduler?.summary.runningWork ?? 0
	const sys = [
		`CPU ${bar(state.system.cpuPct, 8)} ${Math.round(state.system.cpuPct)}%`,
		`RAM ${bar(state.system.ramPct, 8)} ${Math.round(state.system.ramPct)}%`,
		`DISK ${bar(state.system.diskPct ?? 0, 8)} ${state.system.diskPct === null ? "--" : `${Math.round(state.system.diskPct)}%`}`,
	].join("  ")
	return fit(` ${state.status.text} | queue ${queued} run ${running} | ${sys} `, width)
}

function renderBody(leftWidth: number, rightWidth: number, height: number): string[] {
	const left = renderLeftPane(leftWidth, height)
	const right = renderRightPane(rightWidth, height)
	return Array.from(
		{ length: height },
		(_value, index) => `${left[index] ?? blank(leftWidth)} ${right[index] ?? blank(rightWidth)}`,
	)
}

function renderLeftPane(width: number, height: number): string[] {
	const rows: string[] = [heading("Calendar", width)]
	const upcoming = upcomingEvents(state.events).slice(0, Math.max(3, Math.floor(height / 2) - 3))
	if (upcoming.length === 0) rows.push(dim("No upcoming events.", width))
	for (const event of upcoming) rows.push(fit(`${eventWhen(event)} ${event.title}`, width))
	rows.push(separator(width), heading("Todos", width))
	const todos = state.todos.slice(0, height - rows.length - 1)
	if (todos.length === 0) rows.push(dim("No open todos.", width))
	for (const todo of todos) rows.push(fit(`${todo.done ? "x" : "-"} ${todo.title}`, width))
	return padRows(rows, width, height)
}

function renderRightPane(width: number, height: number): string[] {
	const tokenHeight = Math.max(5, Math.floor(height * 0.34))
	const rows = [heading("Token Stream", width)]
	rows.push(
		...wrap(state.tokenStream || (state.busy ? "Waiting for tokens..." : "Idle."), width).slice(0, tokenHeight - 2),
	)
	rows.push(separator(width), heading("Chat", width))
	const available = height - rows.length
	const chatRows = state.chatLines.flatMap((line) => wrap(`${rolePrefix(line.role)} ${line.text}`, width))
	rows.push(...chatRows.slice(Math.max(0, chatRows.length - available)))
	return padRows(rows, width, height)
}

function renderInput(width: number): string {
	const prefix = cursorVisible ? "▌" : " "
	const notice = state.notice ? `  ${state.notice}` : ""
	return fit(` ${prefix} ${state.input}${notice}`, width)
}

function onKeypress(str: string | undefined, key: Key) {
	if (key.ctrl && key.name === "c") {
		void shutdown()
		return
	}
	if (key.name === "return") {
		void sendChat()
		return
	}
	if (key.name === "backspace") {
		state.input = state.input.slice(0, -1)
		render()
		return
	}
	if (key.name === "escape") {
		state.input = ""
		render()
		return
	}
	if (str && !key.ctrl && !key.meta) {
		state.input += str
		render()
	}
}

async function shutdown(code = 0) {
	if (closed) return
	closed = true
	if (renderTimer) clearTimeout(renderTimer)
	clearInterval(cursorTimer)
	process.stdin.off("keypress", onKeypress)
	if (process.stdin.isTTY) process.stdin.setRawMode(false)
	process.stdout.write("\x1b[?25h\x1b[?1049l")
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
	const cpuCount = Math.max(cpus().length, 1)
	const cpuPct = clamp((loadavg()[0] / cpuCount) * 100)
	const ramPct = clamp(((totalmem() - freemem()) / totalmem()) * 100)
	const diskPct = await readDiskPct()
	return { cpuPct, ramPct, diskPct }
}

async function readDiskPct(): Promise<number | null> {
	try {
		const { stdout } = await execFileAsync("df", ["-k", "/"])
		const line = stdout.trim().split("\n")[1]
		const pct = line?.trim().split(/\s+/)[4]?.replace("%", "")
		const value = pct ? Number(pct) : Number.NaN
		return Number.isFinite(value) ? clamp(value) : null
	} catch {
		return null
	}
}

function upcomingEvents(events: CalendarEvent[]): CalendarEvent[] {
	const now = Date.now()
	return [...events].filter((event) => eventTime(event) >= now - 60_000).sort((a, b) => eventTime(a) - eventTime(b))
}

function eventTime(event: CalendarEvent): number {
	const at = event.at
	const hour = at.hour ?? 0
	const minute = at.minute ?? 0
	const second = at.second ?? 0
	return new Date(at.year, at.month - 1, at.day, hour, minute, second).getTime()
}

function eventWhen(event: CalendarEvent): string {
	const at = new Date(eventTime(event))
	const today = new Date()
	const sameDay = at.toDateString() === today.toDateString()
	if (event.allDay) return sameDay ? "today" : at.toLocaleDateString(undefined, { month: "short", day: "numeric" })
	const date = sameDay ? "today" : at.toLocaleDateString(undefined, { month: "short", day: "numeric" })
	const time = at.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
	return `${date} ${time}`
}

function heading(text: string, width: number): string {
	return fit(`-- ${text} ${"-".repeat(width)}`, width)
}

function separator(width: number): string {
	return "-".repeat(width)
}

function blank(width: number): string {
	return " ".repeat(width)
}

function dim(text: string, width: number): string {
	return fit(text, width)
}

function padRows(rows: string[], width: number, height: number): string[] {
	const out = rows.map((row) => fit(row, width))
	while (out.length < height) out.push(blank(width))
	return out.slice(0, height)
}

function wrap(text: string, width: number): string[] {
	const words = text.replace(/\s+/g, " ").trim().split(" ").filter(Boolean)
	if (words.length === 0) return [blank(width)]
	const rows: string[] = []
	let current = ""
	for (const word of words) {
		if (!current) {
			current = word
		} else if (visibleLength(`${current} ${word}`) <= width) {
			current += ` ${word}`
		} else {
			rows.push(fit(current, width))
			current = word
		}
	}
	if (current) rows.push(fit(current, width))
	return rows
}

function fit(text: string, width: number): string {
	const chars = Array.from(text.replace(/\n/g, " "))
	if (visibleLength(text) > width) return chars.slice(0, Math.max(width - 1, 0)).join("") + "…"
	return text + " ".repeat(Math.max(width - visibleLength(text), 0))
}

function visibleLength(text: string): number {
	return Array.from(text).length
}

function bar(pct: number, width: number): string {
	const filled = Math.round((clamp(pct) / 100) * width)
	return `[${"#".repeat(filled)}${".".repeat(width - filled)}]`
}

function clamp(value: number): number {
	return Math.max(0, Math.min(100, value))
}

function rolePrefix(role: ChatLine["role"]): string {
	if (role === "user") return "You:"
	if (role === "assistant") return "Clara:"
	return "*"
}

function numberText(value: unknown): string {
	return typeof value === "number" && Number.isFinite(value) ? String(Math.round(value)) : "--"
}

function weatherCodeText(value: unknown): string {
	const code = typeof value === "number" ? value : Number.NaN
	if (code === 0) return "clear"
	if ([1, 2, 3].includes(code)) return "clouds"
	if ([45, 48].includes(code)) return "fog"
	if ([51, 53, 55, 56, 57].includes(code)) return "drizzle"
	if ([61, 63, 65, 66, 67, 80, 81, 82].includes(code)) return "rain"
	if ([71, 73, 75, 77, 85, 86].includes(code)) return "snow"
	if ([95, 96, 99].includes(code)) return "storm"
	return "weather"
}
