import { spawn, type ChildProcess } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, readFile, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { userDataDir } from "../core/users"
import { expandPath } from "../core/workspace"
import { llmString } from "../llm/strings"

const DEFAULT_VIEWPORT = { width: 1280, height: 900 }
const OBSERVE_TEXT_LIMIT = 6000
const OBSERVE_ELEMENT_LIMIT = 80

type JsonObject = Record<string, unknown>

interface BrowserSession {
	userId: string
	profileDir: string
	process: ChildProcess
	port: number
	page: CdpConnection
}

interface CdpResponse {
	id?: number
	result?: unknown
	error?: { message?: string; data?: string }
	method?: string
	params?: JsonObject
}

interface RuntimeEvaluationHandle {
	result?: { objectId?: string }
}

interface RuntimeEvaluationResult {
	exceptionDetails?: { text?: string }
	result?: { value?: unknown }
}

interface ScreenshotResult {
	data?: string
}

export interface BrowserObservation {
	url: string
	title: string
	text: string
	elements: BrowserElement[]
}

export interface BrowserElement {
	ref: string
	tag: string
	role: string
	label: string
	type?: string
	value?: string
	href?: string
}

const sessions = new Map<string, BrowserSession>()

export async function browserOpen(userId: string, url: string): Promise<BrowserObservation> {
	const session = await ensureSession(userId)
	await session.page.send("Page.navigate", { url })
	await waitForPageReady(session.page)
	return browserObserve(userId)
}

export async function browserObserve(userId: string): Promise<BrowserObservation> {
	const session = await ensureSession(userId)
	await waitForPageReady(session.page)
	const observation = await evaluate<BrowserObservation>(session.page, observeScript())
	return observation
}

export async function browserClick(userId: string, target: BrowserTarget): Promise<BrowserObservation> {
	const session = await ensureSession(userId)
	await runTargetAction(session.page, target, "click")
	await waitForPageReady(session.page)
	return browserObserve(userId)
}

export async function browserType(userId: string, target: BrowserTarget, text: string, clear = true): Promise<BrowserObservation> {
	const session = await ensureSession(userId)
	await runTargetAction(session.page, target, "type", { text, clear })
	await waitForPageReady(session.page)
	return browserObserve(userId)
}

export async function browserPress(userId: string, key: string): Promise<BrowserObservation> {
	const session = await ensureSession(userId)
	const normalized = key.trim() || "Enter"
	const code = keyCodeFor(normalized)
	await session.page.send("Input.dispatchKeyEvent", { type: "keyDown", key: normalized, code: code.code, windowsVirtualKeyCode: code.keyCode })
	await session.page.send("Input.dispatchKeyEvent", { type: "keyUp", key: normalized, code: code.code, windowsVirtualKeyCode: code.keyCode })
	await waitForPageReady(session.page)
	return browserObserve(userId)
}

export async function browserUploadFile(userId: string, target: BrowserTarget, path: string): Promise<BrowserObservation> {
	const session = await ensureSession(userId)
	const filePath = resolve(expandPath(path))
	if (!existsSync(filePath)) throw new Error(llmString("tool_errors.browser.upload_missing", { path: filePath }))
	const handle = await session.page.send<RuntimeEvaluationHandle>("Runtime.evaluate", {
		expression: targetElementScript(target, "element"),
		returnByValue: false,
		awaitPromise: true,
	})
	const objectId = handle?.result?.objectId
	if (!objectId) throw new Error(llmString("tool_errors.browser.upload_target"))
	await session.page.send("DOM.setFileInputFiles", { objectId, files: [filePath] })
	await waitForPageReady(session.page)
	return browserObserve(userId)
}

export async function browserScreenshot(userId: string): Promise<{ buffer: Buffer; filename: string }> {
	const session = await ensureSession(userId)
	const result = await session.page.send<ScreenshotResult>("Page.captureScreenshot", { format: "png", captureBeyondViewport: false })
	const data = typeof result?.data === "string" ? result.data : ""
	if (!data) throw new Error(llmString("tool_errors.browser.screenshot_missing"))
	return { buffer: Buffer.from(data, "base64"), filename: `browser-${Date.now()}.png` }
}

export async function browserClose(userId: string): Promise<void> {
	const session = sessions.get(userId)
	if (!session) return
	sessions.delete(userId)
	await session.page.close()
	session.process.kill()
	await rm(join(session.profileDir, "DevToolsActivePort"), { force: true }).catch(() => {})
}

export function formatBrowserObservation(observation: BrowserObservation): string {
	const lines = [
		llmString("tool_results.browser.url_label", { url: observation.url }),
		llmString("tool_results.browser.title_label", { title: observation.title || llmString("tool_results.browser.untitled") }),
		"",
		llmString("tool_results.browser.interactive_elements_heading"),
		...observation.elements.map((el) => {
			const details = [
				`[${el.ref}]`,
				el.role,
				el.label ? JSON.stringify(el.label) : llmString("tool_results.browser.unlabeled"),
				el.type ? llmString("tool_results.browser.type_label", { type: el.type }) : "",
				el.value ? llmString("tool_results.browser.value_label", { value: JSON.stringify(el.value) }) : "",
				el.href ? llmString("tool_results.browser.href_label", { href: el.href }) : "",
			].filter(Boolean)
			return details.join(" ")
		}),
	]
	if (observation.text.trim()) {
		lines.push("", llmString("tool_results.browser.visible_text_heading"), observation.text.trim())
	}
	return lines.join("\n")
}

export interface BrowserTarget {
	ref?: string
	selector?: string
	text?: string
}

async function ensureSession(userId: string): Promise<BrowserSession> {
	const existing = sessions.get(userId)
	if (existing && !existing.process.killed) return existing

	const executable = browserExecutable()
	const profileDir = join(userDataDir(userId), "browser-profile")
	await mkdir(profileDir, { recursive: true })
	await rm(join(profileDir, "DevToolsActivePort"), { force: true }).catch(() => {})

	const args = chromiumArgs(profileDir)
	const child = spawn(executable, args, { stdio: ["ignore", "pipe", "pipe"] })
	const stderr: string[] = []
	child.stderr?.on("data", (chunk) => {
		const text = String(chunk)
		stderr.push(text)
		if (stderr.join("").length > 20_000) stderr.shift()
	})

	const port = await waitForDevToolsPort(profileDir, child, stderr)
	const target = await createTarget(port, "about:blank")
	const page = await CdpConnection.open(target.webSocketDebuggerUrl)
	await page.send("Page.enable")
	await page.send("Runtime.enable")
	await page.send("DOM.enable")
	await page.send("Input.setIgnoreInputEvents", { ignore: false }).catch(() => {})
	await page.send("Emulation.setDeviceMetricsOverride", {
		width: DEFAULT_VIEWPORT.width,
		height: DEFAULT_VIEWPORT.height,
		deviceScaleFactor: 1,
		mobile: false,
	})

	const session = { userId, profileDir, process: child, port, page }
	sessions.set(userId, session)
	child.once("exit", () => {
		if (sessions.get(userId) === session) sessions.delete(userId)
	})
	return session
}

function browserExecutable(): string {
	const configured = process.env.CLARA_BROWSER_EXECUTABLE
	if (configured && existsSync(configured)) return configured
	const candidates = ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
	const found = candidates.find((path) => existsSync(path))
	if (!found) throw new Error(llmString("tool_errors.browser.chromium_missing"))
	return found
}

function chromiumArgs(profileDir: string): string[] {
	const headless = process.env.CLARA_BROWSER_HEADLESS !== "false"
	const args = [
		`--user-data-dir=${profileDir}`,
		"--remote-debugging-address=127.0.0.1",
		"--remote-debugging-port=0",
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-background-networking",
		"--disable-dev-shm-usage",
		"--window-size=1280,900",
		"about:blank",
	]
	if (headless) {
		args.splice(args.length - 1, 0, "--headless=new")
	} else {
		args.splice(args.length - 1, 0, "--ozone-platform=x11", "--disable-gpu", "--start-maximized")
	}
	if (process.getuid?.() === 0) args.splice(args.length - 1, 0, "--no-sandbox")
	return args
}

async function waitForDevToolsPort(profileDir: string, child: ChildProcess, stderr: string[]): Promise<number> {
	const file = join(profileDir, "DevToolsActivePort")
	for (let i = 0; i < 100; i += 1) {
		if (child.exitCode !== null) {
			throw new Error(llmString("tool_errors.browser.chromium_exited", { stderr: stderr.join("").trim() }))
		}
		try {
			const raw = await readFile(file, "utf-8")
			const port = Number(raw.split(/\r?\n/)[0])
			if (Number.isFinite(port) && port > 0) return port
		} catch {}
		await delay(100)
	}
	throw new Error(llmString("tool_errors.browser.devtools_timeout", { stderr: stderr.join("").trim() }))
}

async function createTarget(port: number, url: string): Promise<{ webSocketDebuggerUrl: string }> {
	const endpoint = `http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`
	let res = await fetch(endpoint, { method: "PUT" })
	if (!res.ok) res = await fetch(endpoint)
	if (!res.ok) throw new Error(llmString("tool_errors.browser.create_target_failed", { status: res.status, status_text: res.statusText }))
	const target = await res.json() as { webSocketDebuggerUrl?: string }
	if (!target.webSocketDebuggerUrl) throw new Error(llmString("tool_errors.browser.cdp_url_missing"))
	return { webSocketDebuggerUrl: target.webSocketDebuggerUrl }
}

async function waitForPageReady(page: CdpConnection): Promise<void> {
	for (let i = 0; i < 30; i += 1) {
		const state = await evaluate<string>(page, "document.readyState").catch(() => "loading")
		if (state === "complete" || state === "interactive") {
			await delay(200)
			return
		}
		await delay(100)
	}
}

async function runTargetAction(page: CdpConnection, target: BrowserTarget, action: "click" | "type", opts: JsonObject = {}): Promise<void> {
	const result = await evaluate<{ ok: boolean; error?: string }>(page, targetElementScript(target, action, opts))
	if (!result.ok) throw new Error(result.error ?? llmString("tool_errors.browser.action_failed", { action }))
}

async function evaluate<T>(page: CdpConnection, expression: string): Promise<T> {
	const result = await page.send<RuntimeEvaluationResult>("Runtime.evaluate", {
		expression,
		returnByValue: true,
		awaitPromise: true,
	})
	if (result.exceptionDetails) {
		throw new Error(result.exceptionDetails.text ?? llmString("tool_errors.browser.evaluation_failed"))
	}
	return result.result?.value as T
}

function observeScript(): string {
	return `(() => {
		const visible = (el) => {
			const style = window.getComputedStyle(el)
			const rect = el.getBoundingClientRect()
			return style && style.visibility !== "hidden" && style.display !== "none" && rect.width > 0 && rect.height > 0
		}
		const labelFor = (el) => {
			const labels = Array.from(el.labels || []).map((label) => label.innerText.trim()).filter(Boolean)
			return [
				el.getAttribute("aria-label"),
				el.getAttribute("title"),
				el.getAttribute("placeholder"),
				el.innerText,
				el.value,
				...labels,
				el.getAttribute("href"),
				el.name,
				el.id,
			].find((value) => typeof value === "string" && value.trim()) || ""
		}
		const roleFor = (el) => {
			if (el.getAttribute("role")) return el.getAttribute("role")
			const tag = el.tagName.toLowerCase()
			if (tag === "a") return "link"
			if (tag === "button") return "button"
			if (tag === "textarea") return "textbox"
			if (tag === "select") return "combobox"
			if (tag === "input") return el.type || "input"
			if (el.isContentEditable) return "textbox"
			return tag
		}
		const candidates = Array.from(document.querySelectorAll("a,button,input,textarea,select,[role=button],[role=link],[contenteditable=true]"))
			.filter((el) => visible(el))
			.slice(0, ${OBSERVE_ELEMENT_LIMIT})
		const elements = candidates.map((el, index) => {
			const ref = String(index + 1)
			el.setAttribute("data-assistant-ref", ref)
			return {
				ref,
				tag: el.tagName.toLowerCase(),
				role: roleFor(el),
				label: String(labelFor(el)).replace(/\\s+/g, " ").trim().slice(0, 160),
				type: el.getAttribute("type") || undefined,
				value: "value" in el && el.value ? String(el.value).slice(0, 120) : undefined,
				href: el.href || undefined,
			}
		})
		return {
			url: location.href,
			title: document.title,
			text: (document.body?.innerText || "").replace(/\\s+\\n/g, "\\n").replace(/\\n{3,}/g, "\\n\\n").trim().slice(0, ${OBSERVE_TEXT_LIMIT}),
			elements,
		}
	})()`
}

function targetElementScript(target: BrowserTarget, action: "element" | "click" | "type", opts: JsonObject = {}): string {
	const payload = JSON.stringify({
		target,
		action,
		opts,
		errors: {
			targetNotFound: llmString("tool_errors.browser.target_not_found"),
			targetNotEditable: llmString("tool_errors.browser.target_not_editable"),
			unknownAction: llmString("tool_errors.browser.unknown_action"),
		},
	})
	return `(() => {
		const { target, action, opts, errors } = ${payload}
		const visible = (el) => {
			const style = window.getComputedStyle(el)
			const rect = el.getBoundingClientRect()
			return style && style.visibility !== "hidden" && style.display !== "none" && rect.width > 0 && rect.height > 0
		}
		const labelFor = (el) => [
			el.getAttribute("aria-label"),
			el.getAttribute("title"),
			el.getAttribute("placeholder"),
			el.innerText,
			el.value,
			el.getAttribute("href"),
			el.name,
			el.id,
		].find((value) => typeof value === "string" && value.trim()) || ""
		const all = () => Array.from(document.querySelectorAll("a,button,input,textarea,select,[role=button],[role=link],[contenteditable=true]"))
		let el = null
		if (target.ref) el = document.querySelector('[data-assistant-ref="' + CSS.escape(String(target.ref)) + '"]')
		if (!el && target.selector) el = document.querySelector(String(target.selector))
		if (!el && target.text) {
			const needle = String(target.text).toLowerCase()
			el = all().find((candidate) => visible(candidate) && labelFor(candidate).toLowerCase().includes(needle))
		}
		if (!el) {
			if (action === "element") return null
			return { ok: false, error: errors.targetNotFound }
		}
		if (action === "element") return el
		el.scrollIntoView({ block: "center", inline: "center" })
		el.focus()
		if (action === "click") {
			el.click()
			return { ok: true }
		}
		if (action === "type") {
			const text = String(opts.text || "")
			if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
				if (opts.clear !== false) el.value = ""
				el.value += text
				el.dispatchEvent(new Event("input", { bubbles: true }))
				el.dispatchEvent(new Event("change", { bubbles: true }))
				return { ok: true }
			}
			if (el.isContentEditable) {
				if (opts.clear !== false) el.textContent = ""
				el.textContent += text
				el.dispatchEvent(new Event("input", { bubbles: true }))
				return { ok: true }
			}
			return { ok: false, error: errors.targetNotEditable }
		}
		return { ok: false, error: errors.unknownAction }
	})()`
}

function keyCodeFor(key: string): { code: string; keyCode: number } {
	const normalized = key.length === 1 ? key.toUpperCase() : key
	const special: Record<string, { code: string; keyCode: number }> = {
		Enter: { code: "Enter", keyCode: 13 },
		Escape: { code: "Escape", keyCode: 27 },
		Tab: { code: "Tab", keyCode: 9 },
		Backspace: { code: "Backspace", keyCode: 8 },
		Delete: { code: "Delete", keyCode: 46 },
		ArrowUp: { code: "ArrowUp", keyCode: 38 },
		ArrowDown: { code: "ArrowDown", keyCode: 40 },
		ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
		ArrowRight: { code: "ArrowRight", keyCode: 39 },
	}
	if (special[key]) return special[key]
	if (/^[A-Z]$/.test(normalized)) return { code: `Key${normalized}`, keyCode: normalized.charCodeAt(0) }
	return { code: key, keyCode: 0 }
}

class CdpConnection {
	private id = 0
	private pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>()

	private constructor(private readonly ws: WebSocket) {}

	static async open(url: string): Promise<CdpConnection> {
		const ws = new WebSocket(url)
		await new Promise<void>((resolveOpen, rejectOpen) => {
			const timeout = setTimeout(() => rejectOpen(new Error(llmString("tool_errors.browser.cdp_connect_timeout"))), 10_000)
			ws.addEventListener("open", () => {
				clearTimeout(timeout)
				resolveOpen()
			}, { once: true })
			ws.addEventListener("error", () => {
				clearTimeout(timeout)
				rejectOpen(new Error(llmString("tool_errors.browser.cdp_connect_failed")))
			}, { once: true })
		})
		const conn = new CdpConnection(ws)
		ws.addEventListener("message", (event) => conn.handleMessage(event.data))
		ws.addEventListener("close", () => conn.rejectAll(new Error(llmString("tool_errors.browser.cdp_closed"))))
		return conn
	}

	send<T = unknown>(method: string, params: JsonObject = {}): Promise<T> {
		const id = ++this.id
		const payload = JSON.stringify({ id, method, params })
		return new Promise((resolveSend, rejectSend) => {
			this.pending.set(id, { resolve: (value) => resolveSend(value as T), reject: rejectSend })
			this.ws.send(payload)
		})
	}

	async close(): Promise<void> {
		if (this.ws.readyState === WebSocket.OPEN) this.ws.close()
		this.rejectAll(new Error(llmString("tool_errors.browser.cdp_connection_closed")))
	}

	private handleMessage(data: unknown): void {
		const text = typeof data === "string" ? data : Buffer.from(data as ArrayBuffer).toString("utf-8")
		const message = JSON.parse(text) as CdpResponse
		if (!message.id) return
		const pending = this.pending.get(message.id)
		if (!pending) return
		this.pending.delete(message.id)
		if (message.error) {
			pending.reject(new Error([message.error.message, message.error.data].filter(Boolean).join("\n")))
			return
		}
		pending.resolve(message.result)
	}

	private rejectAll(err: Error): void {
		for (const pending of this.pending.values()) pending.reject(err)
		this.pending.clear()
	}
}
