import { request } from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { createEventStore } from "$lib/server/events/store"
import { executionEffect } from "$lib/server/core/execution-client"

const services = vi.hoisted(() => ({ stop: vi.fn<(drained: () => void) => Promise<void>>() }))
vi.mock("./startup", () => ({ startBackgroundServices: vi.fn(), stopBackgroundServices: services.stop }))
vi.mock("./app-websockets", () => ({ attachAppWebSockets: () => vi.fn() }))
vi.mock("../lib/server/core/auth-engine", () => ({ authCall: () => undefined }))
import { startClaraServer } from "./runtime"

it("keeps real owner callbacks reachable while an accepted native write settles during shutdown", async () => {
	const root = mkdtempSync(join(tmpdir(), "clara-drain-"))
	const events = createEventStore(":memory:")
	const socketPath = join(root, "legacy.sock")
	let release: (() => void) | undefined
	let closing: Promise<void> | undefined
	const send = (path: string, value: unknown) =>
		new Promise<{ status: number; body: string }>((resolve, reject) => {
			const client = request(
				{ socketPath, path, method: "POST", agent: false, headers: { "X-Clara-Proxy-Owner": "1" } },
				(response) => {
					let body = ""
					response.on("data", (chunk: Buffer) => {
						body += chunk.toString()
					})
					response.once("error", reject)
					response.once("end", () => resolve({ status: response.statusCode!, body }))
				},
			)
			client.once("error", reject)
			client.end(JSON.stringify(value))
		})
	const server = await startClaraServer({ socketPath, log: false })
	try {
		services.stop.mockImplementation(async (drained) => {
			await events.createItem({ title: "Settled before exit", at: "2026-06-01 09:00" })
			await new Promise<void>((resolve) => {
				release = resolve
			})
			drained()
		})
		closing = server.close()
		await expect.poll(() => typeof release).toBe("function")
		// Observations now belong to the native execution endpoint. Remaining
		// legacy callbacks still need their private listener throughout drain.
		expect(executionEffect("domainObservations")).toHaveProperty("agenda")
		const conversation = await send("/_clara/effects", { action: "conversationContext", userId: "user-1", args: null })
		expect(conversation.status).toBe(200)
		const context = JSON.parse(conversation.body) as { value: { executionHost: string; directory: string } }
		expect(context.value.executionHost).toMatch(/\S+/)
		expect(context.value.directory).toMatch(/\S+/)
		expect(events.getItem(1)?.title).toBe("Settled before exit")
		expect((await send("/api/health", {})).status).toBe(503)
		release!()
		await closing
		await expect(send("/_clara/effects", {})).rejects.toThrow()
	} finally {
		release?.()
		await (closing ?? server.close())
		events.close()
		rmSync(root, { recursive: true, force: true })
	}
})
