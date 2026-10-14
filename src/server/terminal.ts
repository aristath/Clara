import type { ServerType } from "@hono/node-server"
import { homedir } from "node:os"
import { statSync } from "node:fs"
import { spawn } from "node-pty"
import { WebSocket } from "ws"
import { loadSettings } from "$lib/server/core/settings"
import { runWithUserContext } from "$lib/server/core/users"
import { expandPath } from "$lib/server/core/workspace"
import { attachAuthenticatedWebSockets } from "./websockets"

/** Kept for embedders that only need the terminal route. */
export function attachTerminalServer(server: ServerType): () => void {
	return attachAuthenticatedWebSockets(server, { "/api/terminal/ws": openTerminalSocket })
}

export async function openTerminalSocket(ws: WebSocket, userId: string, url: URL): Promise<void> {
	const cwd = await runWithUserContext(userId, async () => expandPath((await loadSettings()).workspace))
	if (ws.readyState !== WebSocket.OPEN) return
	connectTerminal(ws, cwd, dimension(url.searchParams.get("cols"), 80), dimension(url.searchParams.get("rows"), 24))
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
