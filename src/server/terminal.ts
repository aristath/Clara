import type { ServerType } from "@hono/node-server"
import type { IncomingMessage } from "node:http"
import type { Duplex } from "node:stream"
import { homedir } from "node:os"
import { statSync } from "node:fs"
import { spawn } from "node-pty"
import { WebSocket, WebSocketServer } from "ws"
import { authenticatedUserIdFromCookies } from "$lib/server/core/auth"
import { loadSettings } from "$lib/server/core/settings"
import { runWithUserContext } from "$lib/server/core/users"
import { expandPath } from "$lib/server/core/workspace"
import { createRequestCookies } from "./cookies"

/** Each authenticated browser connection owns an actual interactive PTY. */
export function attachTerminalServer(server: ServerType): () => void {
	const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 })
	let closing = false
	const reject = (socket: Duplex, status: number) => {
		socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
	}
	const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
		socket.on("error", () => socket.destroy())
		void (async () => {
			const url = new URL(request.url ?? "/", "http://localhost")
			if (url.pathname !== "/api/terminal/ws") return reject(socket, 404)
			if (closing) return reject(socket, 503)
			// Browser cookies alone must not permit cross-site WebSocket shell access.
			const origin = request.headers.origin ? new URL(request.headers.origin) : null
			if (!origin || !["http:", "https:"].includes(origin.protocol) || origin.host !== request.headers.host)
				return reject(socket, 403)
			const userId = await authenticatedUserIdFromCookies(createRequestCookies(request.headers.cookie ?? null))
			if (!userId) return reject(socket, 401)
			const cwd = await runWithUserContext(userId, async () => expandPath((await loadSettings()).workspace))
			if (closing || socket.destroyed) return reject(socket, 503)
			wss.handleUpgrade(request, socket, head, (ws) => {
				try {
					connectTerminal(
						ws,
						cwd,
						dimension(url.searchParams.get("cols"), 80),
						dimension(url.searchParams.get("rows"), 24),
					)
				} catch {
					ws.close(1011, "Unable to start terminal")
				}
			})
		})().catch(() => reject(socket, 400))
	}
	server.on("upgrade", upgrade)
	return () => {
		closing = true
		server.off("upgrade", upgrade)
		for (const ws of wss.clients) ws.terminate()
		wss.close()
	}
}

function dimension(value: unknown, fallback: number): number {
	const number = typeof value === "string" ? Number(value) : value
	return typeof number === "number" && Number.isInteger(number) && number >= 2 && number <= 1000 ? number : fallback
}

function connectTerminal(ws: WebSocket, workspace: string, cols: number, rows: number): void {
	let cwd = homedir()
	try {
		if (statSync(workspace).isDirectory()) cwd = workspace
	} catch {
		// A workspace not created yet still gets a usable shell in the OS home.
	}
	const terminal = spawn(process.env.SHELL ?? "/bin/bash", ["-l"], {
		name: "xterm-256color",
		cols,
		rows,
		cwd,
		env: { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor" },
	})
	let disposed = false
	let pending = 0
	let paused = false
	const output = terminal.onData((data) => {
		if (ws.readyState !== WebSocket.OPEN) return
		pending += Buffer.byteLength(data)
		ws.send(JSON.stringify({ type: "output", data }))
		if (pending > 128 * 1024 && !paused) {
			terminal.pause()
			paused = true
		}
	})
	const exit = terminal.onExit(({ exitCode }) => {
		if (ws.readyState === WebSocket.OPEN) {
			ws.send(JSON.stringify({ type: "exit", exitCode }))
			ws.close(1000, "Shell exited")
		}
	})
	const dispose = () => {
		if (disposed) return
		disposed = true
		output.dispose()
		exit.dispose()
		try {
			terminal.kill()
		} catch {
			// The shell may already have exited.
		}
	}
	ws.on("close", dispose)
	ws.on("error", dispose)
	ws.on("message", (raw, binary) => {
		try {
			if (binary) throw new Error("Expected text")
			const bytes = Array.isArray(raw) ? Buffer.concat(raw) : Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
			const message = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>
			if (message.type === "input" && typeof message.data === "string") terminal.write(message.data)
			else if (message.type === "resize")
				terminal.resize(dimension(message.cols, cols), dimension(message.rows, rows))
			else if (
				message.type === "ack" &&
				typeof message.bytes === "number" &&
				Number.isSafeInteger(message.bytes) &&
				message.bytes > 0
			) {
				pending = Math.max(0, pending - message.bytes)
				if (paused && pending < 32 * 1024) {
					terminal.resume()
					paused = false
				}
			} else throw new Error("Invalid terminal message")
		} catch {
			ws.close(1008, "Invalid terminal message")
		}
	})
}
