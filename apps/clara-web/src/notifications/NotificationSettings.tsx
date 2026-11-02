import { Alert, Button, Card, Stack, Text } from "@mantine/core"
import { useEffect, useState } from "react"
import { useAuthStatus } from "../components/auth-context"

declare global {
	interface Window {
		ClaraNotifications?: { status(): string; enable(): void; disable(): void }
	}
}
export function NotificationSettings() {
	const userId = useAuthStatus()?.activeUserId
	const [status, setStatus] = useState("disabled")
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState("")
	useEffect(() => {
		if (!userId) return
		const update = () => {
			if (window.ClaraNotifications) setStatus(window.ClaraNotifications.status())
			else
				try {
					setStatus(
						(localStorage.getItem(`clara.push.enabled.${userId}`) === "true" ||
							localStorage.getItem(`clara.push.pending.${userId}`) === "true") &&
							"Notification" in window &&
							Notification.permission === "granted"
							? localStorage.getItem(`clara.push.enabled.${userId}`) === "true"
								? "enabled"
								: "pending"
							: "disabled",
					)
				} catch {
					setStatus("disabled")
				}
		}
		update()
		window.addEventListener("focus", update)
		window.addEventListener("clara-notifications-changed", update)
		window.addEventListener("clara-push-preferences-changed", update)
		window.addEventListener("clara-push-status-changed", update)
		const timer = window.ClaraNotifications ? setInterval(update, 2000) : undefined
		return () => {
			window.removeEventListener("focus", update)
			window.removeEventListener("clara-notifications-changed", update)
			window.removeEventListener("clara-push-preferences-changed", update)
			window.removeEventListener("clara-push-status-changed", update)
			clearInterval(timer)
		}
	}, [userId])
	const change = async () => {
		if (!userId) return
		setError("")
		setBusy(true)
		try {
			const disabling = status !== "disabled"
			if (window.ClaraNotifications) {
				if (disabling) window.ClaraNotifications.disable()
				else window.ClaraNotifications.enable()
				setStatus(window.ClaraNotifications.status())
			} else {
				if (!disabling && (!("Notification" in window) || !window.isSecureContext))
					throw new Error("Open Clara over HTTPS to enable browser notifications.")
				const permission = disabling ? undefined : Notification.requestPermission()
				const browser = await import("./browser")
				if (disabling) await browser.disableBrowserPush(userId)
				else await browser.enableBrowserPush(userId, permission)
				setStatus(disabling ? "disabled" : "enabled")
			}
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : "Could not update notifications. Try again.")
		} finally {
			setBusy(false)
		}
	}
	return (
		<Card withBorder padding="lg">
			<Stack gap="sm">
				<Text fw={600}>Notifications on this device</Text>
				<Text size="sm" c="dimmed">
					Get an alert when Clara posts to your Notifications conversation. Message contents stay in Clara.
				</Text>
				{status === "pending" && <Text size="sm">Waiting to connect. Registration retries automatically.</Text>}
				{error && <Alert color="red">{error}</Alert>}
				<Button
					loading={busy}
					variant={status === "enabled" ? "light" : "filled"}
					onClick={() => void change()}
				>
					{status === "disabled" ? "Enable notifications" : "Disable notifications"}
				</Button>
			</Stack>
		</Card>
	)
}

/** Renew a granted browser subscription on open, focus and reconnection without prompting. */
export function NotificationRegistration({ userId }: { userId: string | null }) {
	useEffect(() => {
		if (!userId || window.ClaraNotifications) return
		let timer: ReturnType<typeof setTimeout> | undefined
		let active = true
		const sync = () => {
			let desired: boolean
			try {
				desired =
					localStorage.getItem(`clara.push.enabled.${userId}`) === "true" ||
					localStorage.getItem(`clara.push.pending.${userId}`) === "true"
			} catch {
				return
			}
			if (!desired || !("Notification" in window) || Notification.permission !== "granted") return
			void import("./browser")
				.then((browser) => browser.syncBrowserPush(userId))
				.catch(() => {
					console.warn("Notification registration deferred until Clara is reachable.")
					if (active) {
						clearTimeout(timer)
						timer = setTimeout(sync, 30_000)
					}
				})
		}
		sync()
		window.addEventListener("focus", sync)
		window.addEventListener("online", sync)
		window.addEventListener("clara-push-preferences-changed", sync)
		return () => {
			active = false
			clearTimeout(timer)
			window.removeEventListener("focus", sync)
			window.removeEventListener("online", sync)
			window.removeEventListener("clara-push-preferences-changed", sync)
		}
	}, [userId])
	return null
}
