import { useEffect, useRef, useState, type KeyboardEvent } from "react"
import { Plus, X, ChevronDown } from "lucide-react"
import { openBrowserTerminal } from "./terminal-session"
import { adjacentTerminal, terminalAfterClose } from "./terminal-view"
import { IconButton } from "@/ui"
import "@xterm/xterm/css/xterm.css"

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
		setActiveId(terminalAfterClose(tabs, activeId, id))
		if (remaining.length === 0) onHide()
	}

	function navigateTabs(event: KeyboardEvent<HTMLDivElement>) {
		const next = adjacentTerminal(tabs, activeId, event.key)
		if (next === undefined) return
		event.preventDefault()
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
	const instance = useRef<ReturnType<typeof openBrowserTerminal> | null>(null)
	const initialDark = useRef(dark)
	const activeRef = useRef(active)
	const [status, setStatus] = useState("Connecting…")
	useEffect(() => {
		activeRef.current = active
	}, [active])
	useEffect(() => {
		if (!host.current) return
		const session = openBrowserTerminal(host.current, {
			dark: initialDark.current,
			active: () => activeRef.current,
			onStatus: setStatus,
		})
		instance.current = session
		return () => {
			session.dispose()
			instance.current = null
		}
	}, [])
	useEffect(() => {
		instance.current?.setTheme(dark)
	}, [dark])
	useEffect(() => {
		if (active) instance.current?.fitAndFocus()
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
