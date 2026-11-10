import { createServer, type ServerResponse } from "node:http"
import { once } from "node:events"
import { randomUUID } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import { jobProviderEffect } from "./native-physical-test-support"
import { decodeGoValues } from "$lib/server/core/go-values"

const directories: string[] = []
const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
const retained: { id: string; receipt: unknown }[] = []
const servers: ReturnType<typeof createServer>[] = []
afterEach(async () => {
	for (const { id, receipt } of retained.splice(0)) await jobProviderEffect({ command: "ack", id, receipt })
	for (const server of servers.splice(0)) {
		server.closeAllConnections()
		await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
	}
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

async function begin(effect: Record<string, unknown>) {
	const id = randomUUID()
	const request = {
		command: "start",
		id,
		input: {
			operation: "tool-effect",
			job: { id: "accepted-job", callId: "accepted-call", owner: { userId: "user-1", runId: "accepted-run" } },
			effect,
		},
	}
	await jobProviderEffect(request)
	return {
		id,
		request,
		async outcome() {
			let reply!: Record<string, unknown>
			await vi.waitFor(async () => {
				reply = decodeGoValues(await jobProviderEffect({ command: "status", id }))
				expect(reply.status).toBe("done")
			})
			retained.push({ id, receipt: reply.receipt })
			return reply
		},
	}
}

it.each([undefined, 0, 123456])(
	"passes the prepared shell request and retains its raw result, timeout=%s",
	async (timeoutMs) => {
		const raw = {
			stdout: "  raw stdout\n",
			stderr: "raw stderr\n",
			// The existing Go process runner also served TS runCommand: OS
			// cancellation keeps output but reports a null exit code. The native
			// receipt tests separately retain the predecessor's late raw 42 result.
			exitCode: null,
			timedOut: false,
			signal: null,
			cancelled: true,
		}
		const cwd = mkdtempSync(join(tmpdir(), "native-shell-request-"))
		directories.push(cwd)
		const source = `
const fs = require("node:fs");
process.on("SIGTERM", () => { process.stdout.write("  raw stdout\\n"); process.stderr.write("raw stderr\\n"); process.exit(42); });
fs.appendFileSync("accepted", "x");
fs.writeFileSync("started", JSON.stringify({cwd:process.cwd(),env:Object.fromEntries(["CLARA_USER_ID","CLARA_DATA_DIR","CLARA_APP_ROOT"].map(k=>[k,process.env[k]]))}));
setInterval(()=>{},1000);
`
		const command = `exec ${shellQuote(process.execPath)} -e ${shellQuote(source)}`

		const env = { CLARA_USER_ID: "user-1", CLARA_DATA_DIR: "/configured/data", CLARA_APP_ROOT: "/configured/app" }
		const call = await begin({
			kind: "shell",
			command,
			cwd,
			timeoutMs,
			env,
		})
		await vi.waitFor(() => expect(JSON.parse(readFileSync(join(cwd, "started"), "utf8"))).toEqual({ cwd, env }))
		await jobProviderEffect({ command: "cancel", id: call.id })

		const reply = await call.outcome()
		expect(reply.value).toEqual(raw)
		expect(decodeGoValues(await jobProviderEffect(call.request))).toEqual(reply)
		expect(readFileSync(join(cwd, "accepted"), "utf8")).toBe("x")
	},
)

async function endpoint(respond: (response: ServerResponse) => void) {
	const requests: { path: string; body: unknown; type: string | undefined }[] = []
	const server = createServer((incoming, outgoing) => {
		void (async () => {
			let body = ""
			for await (const part of incoming) body += String(part)
			requests.push({
				path: incoming.url!,
				body: JSON.parse(body) as unknown,
				type: incoming.headers["content-type"],
			})
			respond(outgoing)
		})()
	})
	servers.push(server)
	server.listen(0, "127.0.0.1")
	await once(server, "listening")
	return { baseURL: `http://127.0.0.1:${(server.address() as { port: number }).port}/configured/`, requests }
}

it.each([{ ok: true, summary: " literal summary " }, null, [1, true]])(
	"returns the exact decoded URL response: %j",
	async (raw) => {
		const server = await endpoint((outgoing) => {
			outgoing.writeHead(200, { "content-type": "application/json" })
			outgoing.end(JSON.stringify(raw))
		})
		const body = { url: "https://example.test/article", refresh: true, includeContent: true }
		const call = await begin({ kind: "url-summarizer", baseURL: server.baseURL, body })
		const reply = await call.outcome()
		expect(reply.value).toEqual({ status: 200, body: raw })
		expect(server.requests).toEqual([{ path: "/configured/v1/articles/read", body, type: "application/json" }])
		expect(decodeGoValues(await jobProviderEffect(call.request))).toEqual(reply)
		expect(server.requests).toHaveLength(1)
	},
)

it("retains an HTTP failure body without interpreting it as a tool result", async () => {
	const server = await endpoint((outgoing) => {
		outgoing.writeHead(503)
		outgoing.end(" raw unavailable response ")
	})
	const call = await begin({ kind: "url-summarizer", baseURL: server.baseURL, body: { url: "https://example.test" } })
	expect((await call.outcome()).value).toEqual({ status: 503, body: " raw unavailable response " })
})

it("retains a malformed JSON failure without repeating the accepted request", async () => {
	const server = await endpoint((outgoing) => {
		outgoing.writeHead(200)
		outgoing.end("not JSON")
	})
	const call = await begin({ kind: "url-summarizer", baseURL: server.baseURL, body: {} })
	const reply = await call.outcome()
	expect(reply.failure).toMatchObject({ message: expect.stringContaining("JSON") as string, storage: false })
	expect(decodeGoValues(await jobProviderEffect(call.request))).toEqual(reply)
	expect(server.requests).toHaveLength(1)
})

it("preserves an already accepted URL request when its caller stops observing", async () => {
	let finish!: () => void
	const server = await endpoint((outgoing) => {
		finish = () => outgoing.end('{"ok":true,"summary":"Saved response"}')
	})
	const call = await begin({ kind: "url-summarizer", baseURL: server.baseURL, body: {} })
	await vi.waitFor(() => expect(server.requests).toHaveLength(1))
	await jobProviderEffect({ command: "cancel", id: call.id })
	finish()
	expect((await call.outcome()).value).toEqual({ status: 200, body: { ok: true, summary: "Saved response" } })
	expect(server.requests).toHaveLength(1)
})
