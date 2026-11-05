import { Alert, Button, Group, Modal, Stack, Text, Textarea } from "@mantine/core"
import { Expand, Monitor, Power, Clipboard } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { apiUrl } from "../client"
import { openDesktopSession, type DesktopSession } from "../features/desktop/session"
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
	const paste = useRef<((text: string) => void) | null>(null)

	useEffect(() => {
		if (!generation || !surface.current) return
		const controller = new AbortController()
		let session: DesktopSession | null = null
		void openDesktopSession(surface.current, {
			signal: controller.signal,
			tunnelUrl: apiUrl("/api/desktop/ws"),
			checkAccess: async () => {
				const response = await fetch(apiUrl("/api/desktop"), {
					credentials: "same-origin",
					signal: controller.signal,
				})
				if (!response.ok) throw new Error("Could not check desktop access. Sign in again and retry.")
				const status = (await response.json()) as { available: boolean }
				if (!status.available) throw new Error("Desktop access is not configured for this account.")
			},
			onState: (state) => {
				if (!controller.signal.aborted) {
					setConnection(state)
					if (state === "disconnected") setGeneration(0)
				}
			},
			onError: (message) => {
				if (!controller.signal.aborted) setError(message)
			},
			onClipboard: (text) => {
				if (!controller.signal.aborted) setClipboard(text)
			},
		})
			.then((connected) => {
				session = connected
				if (controller.signal.aborted) connected.disconnect()
				else paste.current = connected.paste
			})
			.catch((reason: unknown) => {
				if (!controller.signal.aborted) {
					setError(reason instanceof Error ? reason.message : "Could not connect to the desktop.")
					setConnection("disconnected")
					setGeneration(0)
				}
			})
		return () => {
			controller.abort()
			session?.disconnect()
			paste.current = null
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
