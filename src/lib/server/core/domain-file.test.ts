import { createServer, type Server, type RequestListener } from "node:http"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"

const address = vi.hoisted(() => ({ socketPath: "" }))
vi.mock("./users.ts", () => ({ currentUserId: () => "user-1" }))
vi.mock("./domain-client.ts", () => ({
	domainOwnerAddress: () => address,
	domainObservations: () => ({ source: { path: "/original", id: "original-id" } }),
}))
import { openDomainFile } from "./domain-file.ts"

let server: Server | undefined
let root = ""
afterEach(async () => {
	if (server) {
		server.closeAllConnections()
		await new Promise<void>((resolve, reject) => server!.close((error) => (error ? reject(error) : resolve())))
		server = undefined
	}
	if (root) {
		await rm(root, { recursive: true, force: true })
		root = ""
	}
})

async function listen(handler: RequestListener) {
	root = await mkdtemp(join(tmpdir(), "clara-owner-file-"))
	address.socketPath = join(root, "core.sock")
	server = createServer(handler)
	await new Promise<void>((resolve) => server!.listen(address.socketPath, resolve))
}

it("streams binary bytes and filename metadata from the private owner socket", async () => {
	const bytes = Buffer.from([0, 255, 1, 2])
	await listen((request, response) => {
		const url = new URL(request.url!, "http://owner")
		expect(url.pathname).toBe("/_clara/domains/file")
		expect(url.searchParams.get("user")).toBe("user-1")
		expect(url.searchParams.get("path")).toBe("users/user-1/alias-α.mp4")
		expect(JSON.parse(url.searchParams.get("source")!) as unknown).toEqual({ path: "/original", id: "original-id" })
		expect(request.headers["x-clara-proxy-owner"]).toBe("1")
		response.writeHead(200, {
			"content-type": "video/mp4",
			"content-length": bytes.length,
			"x-clara-filename": Buffer.from("alias-α.mp4").toString("base64"),
		})
		response.end(bytes)
	})
	const file = await openDomainFile("users/user-1/alias-α.mp4")
	expect(file).toMatchObject({ sizeBytes: bytes.length, mimeType: "video/mp4", filename: "alias-α.mp4" })
	const chunks: Buffer[] = []
	for await (const chunk of file.stream) chunks.push(Buffer.from(chunk as Uint8Array))
	expect(Buffer.concat(chunks)).toEqual(bytes)
})

it("keeps owner errors actionable and aborts an unfinished response", async () => {
	await listen((request, response) => {
		if (request.url?.includes("denied")) {
			response.writeHead(400, { "content-type": "application/json" })
			response.end(JSON.stringify({ message: "Path belongs to another profile" }))
			return
		}
		response.writeHead(200, {
			"content-type": "video/mp4",
			"content-length": 1000000,
			"x-clara-filename": Buffer.from("clip.mp4").toString("base64"),
		})
		response.flushHeaders()
	})
	await expect(openDomainFile("denied")).rejects.toThrow("another profile")
	const controller = new AbortController()
	const file = await openDomainFile("clip.mp4", controller.signal)
	const failed = new Promise<void>((resolve) => file.stream.once("error", () => resolve()))
	controller.abort()
	await failed
	expect(file.stream.destroyed).toBe(true)
})
