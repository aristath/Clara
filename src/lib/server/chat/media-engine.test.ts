import { afterEach, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { once } from "node:events"
import { join } from "node:path"
import { tmpdir } from "node:os"
const fixture = vi.hoisted(() => ({ socket: "" }))
vi.mock("../core/domain-client", () => ({
	domainOwnerAddress: () => ({ socketPath: fixture.socket }),
	domainObservations: () => ({}),
	domainTransport: {},
}))
import { mediaUpload } from "./media-engine"

const roots: string[] = []
afterEach(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true })
})

it("reports a mid-transfer storage failure without waiting for another input chunk", async () => {
	const root = mkdtempSync(join(tmpdir(), "clara-media-failure-"))
	roots.push(root)
	fixture.socket = join(root, "owner.sock")
	const owner = createServer((input, output) => {
		input.once("data", () => {
			output.writeHead(200, { "Content-Type": "application/x-ndjson" })
			output.write('{"ready":true}\n')
			input.once("data", () => output.end('{"error":"no space left on device","errno":-28}\n'))
		})
	})
	owner.listen(fixture.socket)
	await once(owner, "listening")
	let release!: () => void
	const resumed = new Promise<void>((resolve) => {
		release = resolve
	})
	let returned = false
	async function* source() {
		try {
			yield Buffer.alloc(8192)
			await resumed
			yield Buffer.from("later")
		} finally {
			returned = true
		}
	}
	try {
		await expect(mediaUpload({}, source())).rejects.toMatchObject({
			code: "ENOSPC",
			message: "no space left on device",
		})
	} finally {
		release()
		owner.closeAllConnections()
		await new Promise<void>((resolve, reject) => owner.close((error) => (error ? reject(error) : resolve())))
	}
	await vi.waitFor(() => expect(returned).toBe(true))
})
