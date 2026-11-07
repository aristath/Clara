import type { ServerType } from "@hono/node-server"
import { attachAuthenticatedWebSockets } from "./websockets"
import { openTerminalSocket } from "./terminal"
import { openDesktopSocket } from "./desktop"

export function attachAppWebSockets(server: ServerType): () => void {
	return attachAuthenticatedWebSockets(server, {
		"/api/terminal/ws": openTerminalSocket,
		"/api/desktop/ws": openDesktopSocket,
	})
}
