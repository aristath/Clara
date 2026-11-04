import { useEffect, useRef, useState, type KeyboardEvent } from "react"
import { Plus, X, ChevronDown } from "lucide-react"
import { Terminal } from "@xterm/xterm"
import { FitAddon } from "@xterm/addon-fit"
import { IconButton } from "@/ui"
import "@xterm/xterm/css/xterm.css"

const theme = (dark: boolean) =>
	dark
		? { background: "#141414", foreground: "#e8e8e8", cursor: "#e6e6e6", selectionBackground: "#383838" }
		: { background: "#fafafa", foreground: "#181818", cursor: "#1a1a1a", selectionBackground: "#dddddd" }

export default function TerminalPane({
	dark,
	visible,
	onHide,
}: {
	dark: boolean
	visible: boolean
	onHide: () => void
}) {
	const [tabs, setTabs] = useState([1])
	const [activeId, setActiveId] = useState(1)
	const nextId = useRef(2)

	useEffect(() => {
		if (visible && tabs.length === 0) {
			const id = nextId.current++
			setTabs([id])
			setActiveId(id)
		}
	}, [visible, tabs.length])

	function newTab() {
		const id = nextId.current++
		setTabs((current) => [...current, id])
		setActiveId(id)
	}

	function closeTab(id: number) {
		const remaining = tabs.filter((tab) => tab !== id)
		setTabs(remaining)
		if (id === activeId) setActiveId(remaining[Math.min(tabs.indexOf(id), remaining.length - 1)] ?? 0)
		if (remaining.length === 0) onHide()
	}

	function navigateTabs(event: KeyboardEvent<HTMLDivElement>) {
		if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return
		event.preventDefault()
		const index = tabs.indexOf(activeId)
		const next =
			event.key === "Home"
				? tabs[0]
				: event.key === "End"
					? tabs[tabs.length - 1]
					: tabs[(index + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length]
		setActiveId(next)
		requestAnimationFrame(() => document.getElementById(`terminal-tab-${next}`)?.focus())
	}

	return (
		<section id="app-terminal" className="terminal-pane" aria-label="Terminal" hidden={!visible}>
			<div className="terminal-pane-header">
				<div className="terminal-tabs" role="tablist" aria-label="Terminal sessions" onKeyDown={navigateTabs}>
					{tabs.map((id) => (
						<div className={`terminal-tab${id === activeId ? " active" : ""}`} key={id}>
							<button
								type="button"
								role="tab"
								id={`terminal-tab-${id}`}
								aria-controls={`terminal-session-${id}`}
								aria-selected={id === activeId}
								tabIndex={id === activeId ? 0 : -1}
								onClick={() => setActiveId(id)}
							>
								Terminal {id}
							</button>
							<IconButton aria-label={`Close Terminal ${id}`} size="sm" onClick={() => closeTab(id)}>
								<X size={14} />
							</IconButton>
						</div>
					))}
				</div>
				<IconButton aria-label="New terminal session" onClick={newTab} size="sm">
					<Plus size={16} />
				</IconButton>
				<IconButton aria-label="Hide terminal pane" onClick={onHide} size="sm">
					<ChevronDown size={16} />
				</IconButton>
			</div>
			{tabs.map((id) => (
				<TerminalSession key={id} id={id} dark={dark} active={visible && id === activeId} />
			))}
		</section>
	)
}

function TerminalSession({ id, dark, active }: { id: number; dark: boolean; active: boolean }) {
	const host = useRef<HTMLDivElement>(null)
	const instance = useRef<Terminal | null>(null)
	const initialDark = useRef(dark)
	const activeRef = useRef(active)
	const fitRef = useRef<FitAddon | null>(null)
	const [status, setStatus] = useState("Connecting…")
	useEffect(() => {
		activeRef.current = active
	}, [active])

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
		fitRef.current = fit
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
			if (activeRef.current) terminal.focus()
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
				terminal.writeln(`\r\n${reason || "Terminal connection closed. Open a new session to reconnect."}`)
			}
		}
		socket.onerror = () => {
			if (!disposed) setStatus("Connection failed")
		}
		const input = terminal.onData((data) => {
			// Keep large clipboard pastes within the WebSocket message limit.
			for (let offset = 0; offset < data.length; ) {
				let end = Math.min(offset + 8192, data.length)
				if (/[\uD800-\uDBFF]/.test(data.charAt(end - 1)) && /[\uDC00-\uDFFF]/.test(data.charAt(end))) end--
				send({ type: "input", data: data.slice(offset, end) })
				offset = end
			}
		})
		const resize = terminal.onResize(({ cols, rows }) => send({ type: "resize", cols, rows }))
		const observer = new ResizeObserver(() => {
			if (host.current?.clientWidth && host.current.clientHeight) fit.fit()
		})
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
			fitRef.current = null
		}
	}, [])

	useEffect(() => {
		if (instance.current) instance.current.options.theme = theme(dark)
	}, [dark])

	useEffect(() => {
		if (!active) return
		fitRef.current?.fit()
		instance.current?.focus()
	}, [active])

	return (
		<div
			id={`terminal-session-${id}`}
			className="terminal-session"
			role="tabpanel"
			aria-labelledby={`terminal-tab-${id}`}
			hidden={!active}
		>
			<span className="terminal-pane-status" role="status">
				{status}
			</span>
			<div ref={host} className="terminal-pane-body" />
		</div>
	)
}
