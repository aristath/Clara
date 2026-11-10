import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

const fault = vi.hoisted(() => ({ loseReply: false, peer: 0, factsLoss: 0, releaseLosses: 0 }))
import { restartTestCoreOwner } from "../../../server/test-core-owner"
import * as goEngine from "../core/go-engine"

// Wrap the shared disposable transport, preserving its actual Core ownership.
const createQuery = goEngine.createGoQuery
function operation(request: Record<string, unknown>) {
	return (
		request.op ??
		(request.args as { op?: string } | undefined)?.op ??
		(request.request as { op?: string } | undefined)?.op
	)
}
vi.spyOn(goEngine, "createGoQuery").mockImplementation((...args) => {
	const query = createQuery(...args)
	const sync = <T>(request: Record<string, unknown>): T => {
		const op = operation(request)
		if (op === "facts" && fault.factsLoss-- > 0) throw new goEngine.GoTransportError("Facts worker interrupted")
		return query<T>(request)
	}
	return Object.assign(sync, {
		async: async <T>(request: Record<string, unknown>, signal?: AbortSignal): Promise<T> => {
			const op = operation(request)
			if (op === "release" && fault.releaseLosses-- > 0)
				throw new goEngine.GoTransportError("Lease control temporarily unavailable")
			const reply = await query.async<T>(request, signal)
			if (op === "call" && fault.loseReply) {
				fault.loseReply = false
				process.kill(fault.peer, "SIGKILL")
				throw new goEngine.GoTransportError("Reply lost after MCP result")
			}
			return reply
		},
	})
})

const { acquireMcpPool, retainMcpGeneration, shutdownPool } = await import("./mcp-pool")
const { mcpQueryAsync } = await import("./mcp-engine")
const { callMCPToolByRawName } = await import("./mcp")
const media = await import("../chat/media-engine")
const { GoTransportError } = goEngine
const { runWithUserContext, userDataDir } = await import("../core/users")
const { getAsset } = await import("../chat/assets")
let publicationUser = "",
	publicationId = 0
let directory: string, log: string, ownerFile: string
beforeEach(() => {
	publicationUser = `mcp-publication-${publicationId++}`
	directory = mkdtempSync(join(tmpdir(), "clara-mcp-recovery-"))
	log = join(directory, "calls.jsonl")
	ownerFile = join(directory, "owner.json")
	fault.loseReply = false
	fault.peer = 0
	fault.factsLoss = 0
	fault.releaseLosses = 0
})
afterEach(async () => {
	fault.loseReply = false
	vi.restoreAllMocks()
	await shutdownPool()
	rmSync(directory, { recursive: true, force: true })
	rmSync(userDataDir(publicationUser), { recursive: true, force: true })
})
async function fixture() {
	const lease = await acquireMcpPool([
		{
			name: "fixture",
			command: process.execPath,
			args: [resolve("packages/mcp-client/testdata/server.mjs"), log, `--owner=${ownerFile}`],
		},
	])
	const processes = JSON.parse(readFileSync(ownerFile, "utf8")) as { owner: number; child: number }
	fault.peer = processes.child
	expect(processes.owner).toBeGreaterThan(1)
	return { lease, processes, handle: lease.handles()[0] }
}
function invocationCount() {
	try {
		return readFileSync(log, "utf8").trim().split("\n").length
	} catch {
		return 0
	}
}
function running(pid: number) {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

it("retains the connection through Core loss and restores its lease after MCP provider loss before dispatch", async () => {
	const { lease, handle, processes } = await fixture()
	await restartTestCoreOwner("SIGKILL")
	const retained = await lease.ensureConnected("fixture")
	expect(retained?.generation).toBe(handle.generation)
	expect(retained?.id).toBe(handle.id)
	expect(running(processes.child)).toBe(true)
	process.kill(processes.child, "SIGKILL")
	await vi.waitFor(() => expect(running(processes.child)).toBe(false))
	const restored = await lease.ensureConnected("fixture")
	expect(restored?.generation).toBe(handle.generation)
	expect(restored?.id).not.toBe(handle.id)
	expect(invocationCount()).toBe(0)
	await expect(callMCPToolByRawName(restored!, "echo", { limit: 3 })).resolves.toBe('{"limit":3}')
	expect(invocationCount()).toBe(1)
	await lease.release()
})
it("restores a retired selected connection after its caller releases and the actual provider process is killed", async () => {
	const { lease, handle, processes } = await fixture()
	const selected = retainMcpGeneration(handle.generation!)
	const replacementLog = join(directory, "replacement-calls.jsonl")
	const current = await acquireMcpPool([
		{
			name: "fixture",
			command: process.execPath,
			args: [resolve("packages/mcp-client/testdata/server.mjs"), replacementLog],
		},
	])
	try {
		await lease.release()
		process.kill(processes.child, "SIGKILL")
		await vi.waitFor(() => expect(running(processes.child)).toBe(false))
		const restored = await selected.ensureConnected("fixture", { wait: true })
		expect(restored?.generation).toBe(handle.generation)
		expect(restored?.id).not.toBe(handle.id)
		await expect(
			mcpQueryAsync("call", { generation: restored!.generation, name: "echo", args: { source: "selected" } }),
		).resolves.toMatchObject({ text: '{"source":"selected"}' })
		expect(invocationCount()).toBe(1)
		expect(() => readFileSync(replacementLog, "utf8")).toThrow(expect.objectContaining({ code: "ENOENT" }))
		await selected.release()
		expect(() => retainMcpGeneration(handle.generation!)).toThrow("Selected MCP connection is unavailable")
		const replacement = await current.ensureConnected("fixture", { wait: true })
		expect(replacement?.generation).not.toBe(handle.generation)
		await mcpQueryAsync("call", { generation: replacement!.generation, name: "echo", args: { source: "current" } })
		expect(readFileSync(replacementLog, "utf8").trim().split("\n")).toHaveLength(1)
		expect(invocationCount()).toBe(1)
	} finally {
		await selected.release()
		await current.release()
		await lease.release()
	}
})
it.each(["during call", "after result"] as const)(
	"never replays an external action when the MCP provider is lost %s",
	async (when) => {
		const { lease, handle, processes } = await fixture()
		if (when === "after result") fault.loseReply = true
		const waiting = callMCPToolByRawName(
			handle,
			when === "during call" ? "delay" : "echo",
			when === "during call" ? { ms: 5000 } : { limit: 3 },
		)
		if (when === "during call") {
			await vi.waitFor(() => expect(invocationCount()).toBe(1))
			process.kill(processes.child, "SIGKILL")
		}
		await expect(waiting).rejects.toMatchObject({ outcomeUnknown: true })
		await vi.waitFor(() => expect(running(processes.child)).toBe(false))
		expect(invocationCount()).toBe(1)
		const restored = await lease.ensureConnected("fixture")
		expect(restored).toBeTruthy()
		expect(invocationCount()).toBe(1)
		await expect(callMCPToolByRawName(restored!, "echo", { limit: 4 })).resolves.toBe('{"limit":4}')
		expect(invocationCount()).toBe(2)
		await lease.release()
	},
)

it.each(["before publication", "after publication"] as const)(
	"recovers local image saving %s without repeating the MCP call",
	async (when) => {
		const { lease, handle } = await fixture()
		const upload = media.mediaUpload
		const spy = vi.spyOn(media, "mediaUpload").mockImplementationOnce(async (...args) => {
			if (when === "after publication") await upload(...args)
			throw when === "before publication"
				? Object.assign(new Error("Temporary storage failure"), { errno: -5 })
				: new GoTransportError("Lost media publication reply")
		})
		const result = await runWithUserContext(publicationUser, () => callMCPToolByRawName(handle, "shot", {}))
		if (typeof result === "string") throw new Error("Image attachment missing")
		expect(result.ok).toBe(true)
		expect(result.attachments).toHaveLength(1)
		expect(invocationCount()).toBe(1)
		expect(spy).toHaveBeenCalledTimes(2)
		const ids = spy.mock.calls.map(([request]) => (request.options as { id: string }).id)
		expect(ids[0]).toBe(ids[1])
		runWithUserContext(publicationUser, () => expect(getAsset(ids[0])?.id).toBe(ids[0]))
		expect(
			readdirSync(join(userDataDir(publicationUser), "assets")).filter((file) => file.endsWith(".meta.json")),
		).toHaveLength(1)
		await lease.release()
	},
)

it.each([1, 3])("recovers %s lost MIME-facts calculations without repeating the MCP producer", async (losses) => {
	const { lease, handle } = await fixture()
	fault.factsLoss = losses
	const result = await runWithUserContext(publicationUser, () => callMCPToolByRawName(handle, "shot", {}))
	if (typeof result === "string") throw new Error("Image attachment missing")
	expect(result.ok).toBe(true)
	expect(result.attachments?.[0].assetId).toEqual(expect.any(String))
	expect(fault.factsLoss).toBeLessThanOrEqual(0)
	expect(invocationCount()).toBe(1)
	await lease.release()
})

it("retains a produced result through repeated lease-release transport loss", async () => {
	const { lease, handle } = await fixture()
	fault.releaseLosses = 2
	const work = async () => {
		try {
			return await callMCPToolByRawName(handle, "echo", { limit: 3 })
		} finally {
			await lease.release()
		}
	}
	await expect(work()).resolves.toBe('{"limit":3}')
	expect(invocationCount()).toBe(1)
}, 15000)
