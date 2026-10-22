import { Alert, Button, Group, Modal, Stack, Text, Textarea } from "@mantine/core"
import { Expand, Monitor, Power, Clipboard } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { apiUrl } from "../client"
import { loadGuacamole, type Client } from "../features/desktop/guacamole"
import "./Desktop.css"

type Connection = "disconnected" | "connecting" | "connected"
export function Desktop() {
	const [connection, setConnection] = useState<Connection>("disconnected")
	const [error, setError] = useState("")
	const [clipboardOpen, setClipboardOpen] = useState(false)
	const [clipboard, setClipboard] = useState("")
	const [generation, setGeneration] = useState(0)
	const surface = useRef<HTMLDivElement>(null)
	const container = useRef<HTMLDivElement>(null)
	const client = useRef<Client | null>(null)
	const paste = useRef<((text: string) => void) | null>(null)

	useEffect(() => {
		if (!generation || !surface.current) return
		const target = surface.current
		let cancelled = false
		let stop = () => undefined as void
		void (async () => {
			const response = await fetch(apiUrl("/api/desktop"), { credentials: "same-origin" })
			if (!response.ok) throw new Error("Could not check desktop access. Sign in again and retry.")
			const status = (await response.json()) as { available: boolean }
			if (!status.available) throw new Error("Desktop access is not configured for this account.")
			const guac = await loadGuacamole()
			if (cancelled) return
			const url = new URL(apiUrl("/api/desktop/ws"), window.location.href)
			url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
			const remote = new guac.Client(new guac.WebSocketTunnel(url.href))
			client.current = remote
			const display = remote.getDisplay()
			const element = display.getElement()
			element.tabIndex = 0
			target.append(element)
			const fit = () => {
				if (display.getWidth() && display.getHeight())
					display.scale(
						Math.min(target.clientWidth / display.getWidth(), target.clientHeight / display.getHeight(), 1),
					)
			}
			display.onresize = fit
			const observer = new ResizeObserver(fit)
			observer.observe(target)
			const mouse = new guac.Mouse(element)
			const touch = new guac.Mouse.Touchscreen(element)
			for (const input of [mouse, touch])
				input.onEach(["mousedown", "mousemove", "mouseup"], (event) => remote.sendMouseState(event.state, true))
			const keyboard = new guac.Keyboard(element)
			keyboard.onkeydown = (key) => {
				remote.sendKeyEvent(1, key)
				return false
			}
			keyboard.onkeyup = (key) => remote.sendKeyEvent(0, key)
			const blur = () => keyboard.reset()
			element.addEventListener("blur", blur)
			const focus = () => element.focus({ preventScroll: true })
			target.addEventListener("pointerdown", focus)
			remote.onerror = (status) => {
				if (!cancelled) setError(status.message ?? "Desktop connection failed. Try reconnecting.")
			}
			remote.onstatechange = (state) => {
				if (cancelled) return
				if (state === 3) {
					setConnection("connected")
					element.focus({ preventScroll: true })
				} else if (state === 5) {
					setConnection("disconnected")
					setGeneration(0)
				}
			}
			remote.onclipboard = (stream, mimetype) => {
				if (mimetype !== "text/plain") return
				const reader = new guac.StringReader(stream)
				let text = ""
				reader.ontext = (part) => {
					if (text.length < 1024 * 1024) text += part
				}
				reader.onend = () => {
					if (!cancelled) setClipboard(text)
				}
			}
			paste.current = (text) => {
				const writer = new guac.StringWriter(remote.createClipboardStream("text/plain"))
				writer.sendText(text)
				writer.sendEnd()
			}
			stop = () => {
				observer.disconnect()
				keyboard.reset()
				keyboard.onkeydown = null
				keyboard.onkeyup = null
				element.removeEventListener("blur", blur)
				target.removeEventListener("pointerdown", focus)
				remote.onerror = null
				remote.onstatechange = null
				remote.onclipboard = null
				remote.disconnect()
				element.remove()
				if (client.current === remote) client.current = null
				paste.current = null
			}
			remote.connect(
				`width=${Math.max(200, Math.round(target.clientWidth))}&height=${Math.max(200, Math.round(target.clientHeight))}`,
			)
		})().catch((reason: unknown) => {
			if (!cancelled) {
				setError(reason instanceof Error ? reason.message : "Could not connect to the desktop.")
				setConnection("disconnected")
				setGeneration(0)
			}
		})
		return () => {
			cancelled = true
			stop()
		}
	}, [generation])

	function connect() {
		setError("")
		setConnection("connecting")
		setGeneration((value) => value + 1)
	}
	function disconnect() {
		setGeneration(0)
		setConnection("disconnected")
		setClipboardOpen(false)
	}
	async function fullscreen() {
		try {
			if (document.fullscreenElement) await document.exitFullscreen()
			else await container.current?.requestFullscreen()
		} catch {
			setError("Fullscreen is unavailable in this browser.")
		}
	}
	return (
		<Stack className="desktop-view" gap="sm" ref={container}>
			<Group justify="space-between" className="desktop-toolbar">
				<Text size="sm" role="status">
					{connection === "connected"
						? "Connected"
						: connection === "connecting"
							? "Connecting…"
							: "Disconnected"}
				</Text>
				<Group gap="xs">
					<Button
						variant="subtle"
						leftSection={<Clipboard size={16} />}
						disabled={connection !== "connected"}
						onClick={() => setClipboardOpen(true)}
					>
						Clipboard
					</Button>
					<Button variant="subtle" leftSection={<Expand size={16} />} onClick={fullscreen}>
						Fullscreen
					</Button>
					{connection === "disconnected" ? (
						<Button leftSection={<Monitor size={16} />} onClick={connect}>
							Connect
						</Button>
					) : (
						<Button variant="default" leftSection={<Power size={16} />} onClick={disconnect}>
							Disconnect
						</Button>
					)}
				</Group>
			</Group>
			{error ? (
				<Alert color="red" title="Desktop unavailable">
					{error}
				</Alert>
			) : null}
			<div className="desktop-surface" ref={surface} tabIndex={0} role="region" aria-label="Clara desktop">
				{connection === "disconnected" ? (
					<div className="desktop-placeholder">
						<Monitor size={36} />
						<Text>Clara’s desktop</Text>
						<Text size="sm" c="dimmed">
							Connect to view and control the running desktop.
						</Text>
					</div>
				) : null}
			</div>
			<Modal
				withinPortal={false}
				opened={clipboardOpen}
				onClose={() => setClipboardOpen(false)}
				title="Desktop clipboard"
			>
				<Stack>
					<Text size="sm" c="dimmed">
						Copy text received from the desktop, or paste text here to send it.
					</Text>
					<Textarea
						aria-label="Clipboard text"
						value={clipboard}
						onChange={(event) => setClipboard(event.currentTarget.value)}
						autosize
						minRows={5}
						maxRows={14}
					/>
					<Button
						onClick={() => {
							paste.current?.(clipboard)
							setClipboardOpen(false)
							surface.current?.querySelector<HTMLElement>("[tabindex]")?.focus()
						}}
					>
						Send to desktop
					</Button>
				</Stack>
			</Modal>
		</Stack>
	)
}
