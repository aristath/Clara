import { useEffect, useRef, useState } from "react"
import { X } from "lucide-react"
import { Terminal } from "@xterm/xterm"
import { FitAddon } from "@xterm/addon-fit"
import { IconButton } from "@/ui"
import "@xterm/xterm/css/xterm.css"

const theme = (dark: boolean) =>
	dark
		? { background: "#111514", foreground: "#e8e1d2", cursor: "#7fe0c3", selectionBackground: "#254d43" }
		: { background: "#f7f4eb", foreground: "#141817", cursor: "#0b6e4f", selectionBackground: "#cce5dc" }

export default function TerminalPane({ dark, onClose }: { dark: boolean; onClose: () => void }) {
	const host = useRef<HTMLDivElement>(null)
	const instance = useRef<Terminal | null>(null)
	const initialDark = useRef(dark)
	const [status, setStatus] = useState("Connecting…")

	useEffect(() => {
		if (!host.current) return
		const terminal = new Terminal({
			fontFamily: '"DejaVu Sans Mono", "Liberation Mono", monospace',
			fontSize: 14,
			cursorBlink: true,
			scrollback: 5000,
			theme: theme(initialDark.current),
		})
		instance.current = terminal
		const fit = new FitAddon()
		terminal.loadAddon(fit)
		terminal.open(host.current)
		fit.fit()
		const url = new URL("/api/terminal/ws", window.location.href)
		url.protocol = window.location.protocol === "https:" ? "wss:" : "ws:"
		url.searchParams.set("cols", String(terminal.cols))
		url.searchParams.set("rows", String(terminal.rows))
		const socket = new WebSocket(url)
		let disposed = false
		const send = (message: object) => {
			if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message))
		}
		socket.onopen = () => {
			setStatus("Connected")
			send({ type: "resize", cols: terminal.cols, rows: terminal.rows })
			terminal.focus()
		}
		socket.onmessage = ({ data }) => {
			if (typeof data !== "string") return
			const message = JSON.parse(data) as { type: string; data?: string; exitCode?: number }
			if (message.type === "output" && typeof message.data === "string") {
				const bytes = new TextEncoder().encode(message.data).length
				terminal.write(message.data, () => send({ type: "ack", bytes }))
			} else if (message.type === "exit") {
				setStatus(`Shell exited (${message.exitCode})`)
			}
		}
		socket.onclose = ({ code, reason }) => {
			if (disposed) return
			if (code !== 1000) {
				setStatus("Disconnected")
				terminal.writeln(`\r\n${reason || "Terminal connection closed. Close and reopen to reconnect."}`)
			}
		}
		socket.onerror = () => {
			if (!disposed) setStatus("Connection failed")
		}
		const input = terminal.onData((data) => {
			// Keep large clipboard pastes within the WebSocket message limit.
			for (let offset = 0; offset < data.length; offset += 8192)
				send({ type: "input", data: data.slice(offset, offset + 8192) })
		})
		const resize = terminal.onResize(({ cols, rows }) => send({ type: "resize", cols, rows }))
		const observer = new ResizeObserver(() => fit.fit())
		observer.observe(host.current)
		return () => {
			disposed = true
			observer.disconnect()
			input.dispose()
			resize.dispose()
			socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null
			socket.close()
			terminal.dispose()
			instance.current = null
		}
	}, [])

	useEffect(() => {
		if (instance.current) instance.current.options.theme = theme(dark)
	}, [dark])

	return (
		<section id="app-terminal" className="terminal-pane" aria-label="Terminal">
			<div className="terminal-pane-header">
				<span>Terminal</span>
				<span className="terminal-pane-status" role="status">
					{status}
				</span>
				<IconButton aria-label="Close terminal pane" onClick={onClose} size="sm">
					<X size={16} />
				</IconButton>
			</div>
			<div ref={host} className="terminal-pane-body" />
		</section>
	)
}
