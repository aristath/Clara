import { createConnection } from "node:net"
import { randomUUID } from "node:crypto"
import { StringDecoder } from "node:string_decoder"
import { WebSocket } from "ws"
import { desktopConfig } from "$lib/server/desktop/config"
import { GuacamoleParser, instruction } from "$lib/server/desktop/protocol"

const CLIENT_OPS = new Set(["sync", "mouse", "key", "size", "clipboard", "blob", "end", "ack", "disconnect", "nop"])

/** Server owns the entire handshake: clients cannot select hosts or supply credentials. */
export function openDesktopSocket(ws: WebSocket, userId: string, url: URL): void {
	const config = desktopConfig(userId)
	if (!config) {
		ws.close(1008)
		return
	}
	const size = (name: string, fallback: number) => {
		const value = Number(url.searchParams.get(name))
		return Number.isInteger(value) && value >= 200 && value <= 7680 ? value : fallback
	}
	const tcp = createConnection({ host: "127.0.0.1", port: config.guacdPort })
	const decoder = new StringDecoder("utf8")
	let connected = false
	let argsReceived = false
	let ended = false
	const timeout = setTimeout(() => fail("Desktop connection timed out. Check that the desktop is unlocked."), 15000)
	function send(data: string) {
		if (ws.readyState !== WebSocket.OPEN) return
		if (ws.bufferedAmount > 8 * 1024 * 1024) return fail("Desktop connection is too slow. Reconnect to try again.")
		ws.send(data)
	}
	function dispose() {
		if (ended) return
		ended = true
		clearTimeout(timeout)
		tcp.destroy()
	}
	function fail(message: string) {
		sendError(message)
		dispose()
	}
	function sendError(message: string) {
		if (ws.readyState !== WebSocket.OPEN) return
		ws.send(instruction("error", message, "512"))
		ws.close(1011)
	}
	const handshake = new GuacamoleParser(([op, ...args]) => {
		if (op === "args" && !argsReceived) {
			argsReceived = true
			const parameters: Record<string, string> = {
				hostname: config.hostname,
				port: String(config.port),
				username: config.username,
				password: config.password,
				security: "nla",
				"ignore-cert": "true",
				"enable-audio-input": "false",
				"disable-audio": "true",
				"enable-drive": "false",
				"resize-method": "display-update",
				"server-layout": "en-us-qwerty",
				"enable-wallpaper": "true",
				"enable-font-smoothing": "true",
				"disable-copy": "false",
				"disable-paste": "false",
			}
			if (args[0]?.startsWith("VERSION_")) parameters[args[0]] = args[0]
			tcp.write(instruction("size", String(size("width", 1280)), String(size("height", 800)), "96"))
			tcp.write(instruction("audio"))
			tcp.write(instruction("video"))
			tcp.write(instruction("image", "image/png", "image/jpeg", "image/webp"))
			tcp.write(instruction("connect", ...args.map((name) => parameters[name] ?? "")))
		} else if (op === "ready" && argsReceived) {
			connected = true
			clearTimeout(timeout)
			send(instruction("", randomUUID()))
		} else if (op === "error") fail("Could not connect to the desktop. Check that it is logged in and unlocked.")
		else if (connected) send(instruction(op, ...args))
		else throw new Error("Unexpected desktop handshake")
	})
	tcp.on("connect", () => tcp.write(instruction("select", "rdp")))
	tcp.on("data", (data) => {
		try {
			// Parsing complete instructions also preserves ready + graphics in one TCP packet.
			handshake.push(decoder.write(data))
		} catch {
			fail("The desktop gateway returned an invalid response.")
		}
	})
	tcp.on("error", () => fail("Desktop gateway is unavailable. Try connecting again."))
	tcp.on("close", () => {
		if (!ended) {
			dispose()
			if (ws.readyState === WebSocket.OPEN) ws.close(1000)
		}
	})
	const client = new GuacamoleParser(([op, ...args]) => {
		if (op === "" && args[0] === "ping") {
			send(instruction("", ...args))
			return
		}
		if (!connected || !CLIENT_OPS.has(op)) throw new Error("Invalid desktop input")
		if (tcp.writableLength > 1024 * 1024) throw new Error("Desktop input backlog")
		tcp.write(instruction(op, ...args))
	})
	ws.on("message", (data, binary) => {
		try {
			if (binary) throw new Error("Expected text")
			const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data)
			client.push(bytes.toString("utf8"))
		} catch {
			ws.close(1008)
			dispose()
		}
	})
	ws.on("close", dispose)
	ws.on("error", dispose)
}
