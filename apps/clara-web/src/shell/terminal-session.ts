import { Terminal } from "@xterm/xterm"
import { FitAddon } from "@xterm/addon-fit"
import { terminalTheme, terminalInputChunks } from "./terminal-view"

export interface TerminalSessionOptions {
	dark: boolean
	active: () => boolean
	onStatus: (status: string) => void
	expectedUser?: string
}

/** A pane owns one socket and PTY. Hiding never disposes or replays its input. */
export function openBrowserTerminal(host: HTMLElement, options: TerminalSessionOptions) {
	const terminal = new Terminal({
			fontFamily: '"DejaVu Sans Mono", "Liberation Mono", monospace',
			fontSize: 14,
			cursorBlink: true,
			scrollback: 5000,
			theme: terminalTheme(options.dark),
		}),
		fit = new FitAddon()
	terminal.loadAddon(fit)
	terminal.open(host)
	if (host.clientWidth && host.clientHeight) fit.fit()
	const url = new URL("/api/terminal/ws", location.href)
	url.protocol = location.protocol === "https:" ? "wss:" : "ws:"
	url.searchParams.set("cols", String(terminal.cols))
	url.searchParams.set("rows", String(terminal.rows))
	if (options.expectedUser) url.searchParams.set("expectedUser", options.expectedUser)
	let socket: WebSocket
	try {
		socket = new WebSocket(url)
	} catch (error) {
		terminal.dispose()
		throw error
	}
	let disposed = false,
		exited = false
	const send = (message: object) => {
		if (!disposed && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message))
	}
	socket.onopen = () => {
		if (disposed) return
		// Native panes can connect before their first ResizeObserver delivery.
		if (host.clientWidth && host.clientHeight) fit.fit()
		options.onStatus("Connected")
		send({ type: "resize", cols: terminal.cols, rows: terminal.rows })
		if (options.active()) terminal.focus()
	}
	socket.onmessage = ({ data }) => {
		if (disposed || typeof data !== "string") return
		try {
			const message = JSON.parse(data) as { type?: unknown; data?: unknown; exitCode?: unknown }
			if (message?.type === "output" && typeof message.data === "string") {
				const bytes = new TextEncoder().encode(message.data).length
				terminal.write(message.data, () => send({ type: "ack", bytes }))
			} else if (message?.type === "exit") {
				exited = true
				options.onStatus("Shell exited (" + String(message.exitCode) + ")")
			}
		} catch {
			options.onStatus("Unreadable terminal output. Open a new session to reconnect.")
			socket.close(1008, "Unreadable terminal output")
		}
	}
	socket.onclose = ({ code, reason }) => {
		if (disposed || exited) return
		options.onStatus("Disconnected")
		terminal.writeln(
			"\r\n" +
				(reason ||
					(code === 1000
						? "Terminal connection closed."
						: "Terminal connection closed. Open a new session to reconnect.")),
		)
	}
	socket.onerror = () => {
		if (!disposed) options.onStatus("Connection failed")
	}
	const input = terminal.onData((data) => {
			for (const chunk of terminalInputChunks(data)) send({ type: "input", data: chunk })
		}),
		resize = terminal.onResize(({ cols, rows }) => send({ type: "resize", cols, rows })),
		observer = new ResizeObserver(() => {
			if (!disposed && host.clientWidth && host.clientHeight) fit.fit()
		})
	observer.observe(host)
	return {
		fitAndFocus(focus = true) {
			if (!disposed && host.clientWidth && host.clientHeight) {
				fit.fit()
				if (focus) terminal.focus()
			}
		},
		setTheme(dark: boolean) {
			if (!disposed) terminal.options.theme = terminalTheme(dark)
		},
		dispose() {
			if (disposed) return
			disposed = true
			observer.disconnect()
			input.dispose()
			resize.dispose()
			socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null
			socket.close()
			terminal.dispose()
		},
	}
}
