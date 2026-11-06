import { loadGuacamole, type GuacamoleLibrary } from "./guacamole"
export type DesktopConnection = "disconnected" | "connecting" | "connected"
interface DesktopSessionOptions {
	tunnelUrl?: string
	signal: AbortSignal
	checkAccess: () => Promise<void>
	onState: (state: DesktopConnection) => void
	onError: (message: string) => void
	onClipboard: (text: string) => void
}
export interface DesktopSession {
	disconnect: () => void
	paste: (text: string) => void
	focus: () => void
}
/** The shared remote display/input boundary used by both web UIs. */
export async function openDesktopSession(target: HTMLElement, options: DesktopSessionOptions): Promise<DesktopSession> {
	await options.checkAccess()
	options.signal.throwIfAborted()
	const guac = await loadGuacamole()
	options.signal.throwIfAborted()
	const url = new URL(options.tunnelUrl ?? "/api/desktop/ws", window.location.href)
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
	const remote = new guac.Client(new guac.WebSocketTunnel(url.href))
	const display = remote.getDisplay(),
		element = display.getElement()
	let closed = false,
		observer: ResizeObserver | undefined,
		keyboard: InstanceType<GuacamoleLibrary["Keyboard"]> | undefined
	const focus = () => element.focus({ preventScroll: true }),
		blur = () => keyboard?.reset()
	const disconnect = () => {
		if (closed) return
		closed = true
		observer?.disconnect()
		keyboard?.reset()
		if (keyboard) keyboard.onkeydown = keyboard.onkeyup = null
		element.removeEventListener("blur", blur)
		target.removeEventListener("pointerdown", focus)
		options.signal.removeEventListener("abort", disconnect)
		display.onresize = null
		remote.onerror = remote.onstatechange = remote.onclipboard = null
		remote.disconnect()
		element.remove()
	}
	try {
		element.tabIndex = 0
		target.append(element)
		const fit = () => {
			if (display.getWidth() && display.getHeight())
				display.scale(
					Math.min(target.clientWidth / display.getWidth(), target.clientHeight / display.getHeight(), 1),
				)
		}
		display.onresize = fit
		observer = new ResizeObserver(fit)
		observer.observe(target)
		const mouse = new guac.Mouse(element),
			touch = new guac.Mouse.Touchscreen(element)
		for (const input of [mouse, touch])
			input.onEach(["mousedown", "mousemove", "mouseup"], (event) => remote.sendMouseState(event.state, true))
		keyboard = new guac.Keyboard(element)
		keyboard.onkeydown = (key) => {
			remote.sendKeyEvent(1, key)
			return false
		}
		keyboard.onkeyup = (key) => remote.sendKeyEvent(0, key)
		element.addEventListener("blur", blur)
		target.addEventListener("pointerdown", focus)
		remote.onerror = (status) => {
			if (!closed) options.onError(status.message ?? "Desktop connection failed. Try reconnecting.")
		}
		remote.onstatechange = (state) => {
			if (closed) return
			if (state === 3) {
				options.onState("connected")
				focus()
			} else if (state === 5) {
				options.onState("disconnected")
				disconnect()
			}
		}
		remote.onclipboard = (stream, mimetype) => {
			if (mimetype !== "text/plain") return
			const reader = new guac.ArrayBufferReader(stream),
				decoder = new TextDecoder()
			let text = ""
			reader.ondata = (data) => {
				text += decoder.decode(data, { stream: true }).slice(0, Math.max(0, 1024 * 1024 - text.length))
			}
			reader.onend = () => {
				text += decoder.decode().slice(0, Math.max(0, 1024 * 1024 - text.length))
				if (!closed) options.onClipboard(text.replace(/[\uD800-\uDBFF]$/, ""))
			}
		}
		options.signal.addEventListener("abort", disconnect, { once: true })
		remote.connect(
			`width=${Math.max(200, Math.round(target.clientWidth))}&height=${Math.max(200, Math.round(target.clientHeight))}`,
		)
		return {
			disconnect,
			focus,
			paste(text) {
				if (closed) throw new Error("Desktop is disconnected. Reconnect before sending the clipboard.")
				const writer = new guac.ArrayBufferWriter(remote.createClipboardStream("text/plain"))
				writer.sendData(new TextEncoder().encode(text))
				writer.sendEnd()
			},
		}
	} catch (error) {
		disconnect()
		throw error
	}
}
