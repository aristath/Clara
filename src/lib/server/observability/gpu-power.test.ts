import { createServer, type Server } from "node:net"
import * as net from "node:net"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"

vi.mock("node:net", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:net")>()
	return { ...actual, createConnection: vi.fn(actual.createConnection) }
})

let server: Server | undefined
let directory: string | undefined
afterEach(async () => {
	if (server) await new Promise<void>((resolve) => server!.close(() => resolve()))
	if (directory) await rm(directory, { recursive: true, force: true })
	server = undefined
	directory = undefined
	vi.resetAllMocks()
})

async function host(respond: (action: string) => unknown) {
	directory = await mkdtemp(join(tmpdir(), "clara-gpu-power-"))
	const path = join(directory, "control.sock")
	server = createServer((socket) => {
		socket.once("data", (data) => {
			const { action } = JSON.parse(data.toString()) as { action: string }
			socket.end(`${JSON.stringify(respond(action))}\n`)
		})
	})
	await new Promise<void>((resolve) => server!.listen(path, resolve))
	const actual = await vi.importActual<typeof import("node:net")>("node:net")
	vi.mocked(net.createConnection).mockImplementation(() => actual.createConnection(path))
	return import("./gpu-power")
}

const status = (watts: number) => ({
	gpuId: "0000:01:00.0",
	powerLimitWatts: watts,
	normalPowerLimitWatts: 275,
	turboPowerLimitWatts: 350,
})

it("reads actual state and sends only fixed Turbo/normal actions over the host socket", async () => {
	const actions: string[] = []
	let watts = 275
	const client = await host((action) => {
		actions.push(action)
		if (action === "turbo") watts = 350
		if (action === "normal") watts = 275
		return status(watts)
	})
	expect(await client.readGpuPower()).toEqual(status(275))
	expect(await client.setGpuTurbo(true)).toEqual(status(350))
	expect(await client.setGpuTurbo(false)).toEqual(status(275))
	expect(actions).toEqual(["status", "turbo", "normal"])
})

it("does not claim success when the GPU did not apply the selected limit", async () => {
	const client = await host(() => status(275))
	await expect(client.setGpuTurbo(true)).rejects.toThrow("not applied")
})

it("hides unavailable controls and reports failed writes instead of inventing state", async () => {
	const client = await host(() => ({ error: "driver unavailable" }))
	expect(await client.readGpuPower()).toBeNull()
	await expect(client.setGpuTurbo(false)).rejects.toThrow("failed")
})

it("rejects an invalid or unexpected host response", async () => {
	const client = await host(() => ({ ...status(350), turboPowerLimitWatts: 400 }))
	expect(await client.readGpuPower()).toBeNull()
	await expect(client.setGpuTurbo(true)).rejects.toThrow("Invalid")
})
