import { WebSocket } from "ws"
import { loadSettings } from "$lib/server/core/settings"
import { runWithUserContext } from "$lib/server/core/users"
import { expandPath } from "$lib/server/core/workspace"
import { openNativeProcess } from "$lib/server/integrations/process-runtime"

export async function openTerminalSocket(ws: WebSocket, userId: string, url: URL): Promise<void> {
	const cwd = await runWithUserContext(userId, async () => expandPath((await loadSettings()).workspace))
	if (ws.readyState !== WebSocket.OPEN) return
	const native = openNativeProcess({
		terminal: true,
		cwd,
		cols: url.searchParams.get("cols"),
		rows: url.searchParams.get("rows"),
	})
	ws.once("close", native.close)
	ws.once("error", native.close)
	ws.on("message", (raw, binary) => {
		try {
			if (binary) throw new Error("Expected text")
			const bytes = Array.isArray(raw) ? Buffer.concat(raw) : Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
			const message = JSON.parse(bytes.toString("utf8")) as { type?: unknown } | null
			if (!message || typeof message.type !== "string" || !["input", "resize", "ack"].includes(message.type))
				throw new Error("Invalid terminal message")
			if (!native.send(message, () => ws.resume())) ws.pause()
		} catch {
			ws.close(1008, "Invalid terminal message")
			native.close()
		}
	})
	try {
		for await (const event of native.events) {
			if (ws.readyState !== WebSocket.OPEN) {
				native.close()
				continue
			}
			if (event.type === "output") ws.send(JSON.stringify({ type: "output", data: event.data }))
			else if (event.type === "exit") {
				ws.send(JSON.stringify({ type: "exit", exitCode: event.exitCode }))
				ws.close(1000, "Shell exited")
			} else if (event.type === "invalid") {
				ws.close(1008, "Invalid terminal message")
				native.close()
			}
		}
	} finally {
		native.close()
		ws.off("close", native.close)
		ws.off("error", native.close)
	}
}
