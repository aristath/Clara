import { startTestPhoneDisplay } from "./native-display-test-support"
import { randomUUID } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeAll, afterAll, afterEach, expect, it, vi } from "vitest"
import { acknowledgeNativeTool, enqueueToolJob, invokeNativeTool, stopToolJobs } from "$lib/server/tools/jobs/service"
import { getToolJobStore } from "$lib/server/tools/jobs/runtime-store"
import {
	domainObservations,
	domainQueryAsync,
	domainTransport,
	executionHostIdentity,
} from "$lib/server/core/domain-client"
import { GoTransportError } from "$lib/server/core/go-engine"
import { nativeImageRenderArgs } from "./native-image-test-support"
import { CLARA_DIR } from "$lib/server/core/paths"
import type { ToolResult } from "$lib/server/tools/types"
import { enableTestCoreEffects, interceptTestCoreEffect, restartTestCoreOwner } from "./test-core-owner"

const directories: string[] = []
let finish: (() => void) | undefined
afterEach(async () => {
	finish?.()
	finish = undefined
	await stopToolJobs()
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
	vi.restoreAllMocks()
	vi.resetAllMocks()
})
function input(name: string, args: Record<string, unknown>) {
	return {
		name,
		args,
		callId: randomUUID(),
		owner: { userId: "user-1", runId: randomUUID(), profile: "playbooks" as const, workspace: "/tmp" },
		resources: [],
		dependencies: [],
		toolContext: { profile: "playbooks", playbookId: "direct-fixture" },
	}
}
function targetPath() {
	const directory = mkdtempSync(join(tmpdir(), "clara-direct-native-"))
	directories.push(directory)
	return join(directory, "original.txt")
}
function key(request: ReturnType<typeof input>) {
	return `${request.owner.runId}:${request.callId}`
}
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
function heldShell(stdout: string) {
	const marker = targetPath(),
		gate = marker + ".continue",
		cancelled = marker + ".cancelled"
	const script = `trap ${quote(`printf x >> ${quote(cancelled)}; printf %s ${quote(stdout)}; exit 0`)} TERM
printf x >> ${quote(marker)}
while [ ! -f ${quote(gate)} ]; do /bin/sleep 0.01; done 2>/dev/null
printf %s ${quote(stdout)}`
	finish = () => writeFileSync(gate, "continue")
	return {
		args: { command: `exec /bin/sh -c ${quote(script)}`, cwd: "/tmp" },
		marker,
		cancelled,
		started: () => vi.waitFor(() => expect(existsSync(marker)).toBe(true)),
	}
}

it("preserves raw string replies through Core loss until explicit publication acknowledgement", async () => {
	const path = targetPath()
	const request = input("write_file", { path, content: "Original α🐾", append: true })
	const original = await invokeNativeTool(request)
	expect(typeof original).toBe("string")
	expect(readFileSync(path, "utf8")).toBe("Original α🐾")
	expect(domainObservations().active.some((pending) => pending.callId === key(request))).toBe(true)
	await restartTestCoreOwner()
	expect(await invokeNativeTool({ ...request, args: { path, content: "Duplicate", append: true } })).toBe(original)
	expect(readFileSync(path, "utf8")).toBe("Original α🐾")
	await acknowledgeNativeTool(request)
	expect(domainObservations().active.some((pending) => pending.callId === key(request))).toBe(false)
})

it("uses the same resource lease as queued jobs while preserving the raw callback result", async () => {
	const marker = targetPath(),
		gate = marker + ".continue"
	finish = () => writeFileSync(gate, "continue")
	const held = await enqueueToolJob({
		...input("image_render", nativeImageRenderArgs(marker, gate)),
		toolContext: undefined,
		resources: ["user-1:files"],
	})
	await vi.waitFor(() => expect(readFileSync(marker, "utf8")).toBe("x"), { timeout: 5000 })
	expect(getToolJobStore().get(held.id)?.status).toBe("running")
	const path = targetPath()
	const request = input("write_file", { path, content: "After original lease", append: true })
	const pending = invokeNativeTool(request)
	await vi.waitFor(() =>
		expect(
			getToolJobStore()
				.listMetadata(["queued"])
				.some((job) => job.name === "write_file" && job.resources.includes("user-1:files")),
		).toBe(true),
	)
	expect(existsSync(path)).toBe(false)
	finish()
	expect(typeof (await pending)).toBe("string")
	expect(readFileSync(path, "utf8")).toBe("After original lease")
	expect(readFileSync(marker, "utf8")).toBe("x")
	await acknowledgeNativeTool(request)
})

it("keeps immediate controls runnable when all ordinary slots are occupied", async () => {
	const marker = targetPath(),
		gate = marker + ".continue"
	finish = () => writeFileSync(gate, "continue")
	const jobs = []
	for (let index = 0; index < 8; index++)
		jobs.push(
			await enqueueToolJob({
				...input("image_render", nativeImageRenderArgs(marker, gate)),
				toolContext: undefined,
			}),
		)
	await vi.waitFor(() => expect(readFileSync(marker, "utf8")).toBe("xxxxxxxx"), { timeout: 5000 })
	const status = input("tool_job_status", { job_id: jobs[0].id })
	expect(await invokeNativeTool(status)).toMatchObject({ ok: true, data: { status: "running" } })
	await acknowledgeNativeTool(status)
	const wait = input("tool_job_wait", { job_id: jobs[0].id, timeout_seconds: "0" })
	await expect(invokeNativeTool(wait)).rejects.toThrow("waiting timed out")
	await acknowledgeNativeTool(wait)
	expect(readFileSync(marker, "utf8")).toBe("xxxxxxxx")
	finish()
})

it("preserves raw callback errors and errno through repair and Core replacement", async () => {
	const path = targetPath()
	const request = input("read_file", { path })
	await expect(invokeNativeTool(request)).rejects.toMatchObject({ code: "ENOENT" })
	writeFileSync(path, "Now healthy")
	await restartTestCoreOwner()
	await expect(invokeNativeTool(request)).rejects.toMatchObject({ code: "ENOENT" })
	await acknowledgeNativeTool(request)
	const fresh = { ...request, callId: randomUUID() }
	expect(await invokeNativeTool(fresh)).toBe("Now healthy")
	await acknowledgeNativeTool(fresh)
})

it("retains cancellation that arrives before the original raw invocation", async () => {
	await enableTestCoreEffects(CLARA_DIR)
	await domainQueryAsync({
		domain: "execution-host",
		command: "start",
		user: "user-1",
		executionHost: executionHostIdentity,
	})
	const marker = targetPath()
	const request = input("run_shell", { command: `printf x > ${quote(marker)}` })
	const cancelled = await domainQueryAsync({
		domain: "execution-host",
		command: "cancel-invoke",
		user: "user-1",
		executionHost: executionHostIdentity,
		input: request,
		toolContext: request.toolContext,
	})
	expect(cancelled.error).toBeUndefined()
	const retained = domainObservations().active.find((pending) => pending.callId === key(request))!
	const original = (retained.completed as { result: ToolResult }).result
	expect(original.ok).toBe(false)
	expect(original.text).toContain("cancelled")
	await restartTestCoreOwner()
	expect(await invokeNativeTool(request)).toEqual(original)
	expect(existsSync(marker)).toBe(false)
	await acknowledgeNativeTool(request)
})

it("preserves unavailable-tool null and does not claim a rejected cancellation succeeded", async () => {
	const unknown = input("unknown_builtin", {})
	expect(await invokeNativeTool(unknown)).toBeNull()
	await acknowledgeNativeTool(unknown)
	await stopToolJobs()
	const marker = targetPath()
	const rejected = await domainQueryAsync({
		domain: "execution-host",
		command: "cancel-invoke",
		user: "user-1",
		executionHost: executionHostIdentity,
		input: input("run_shell", { command: `printf x > ${quote(marker)}` }),
	})
	expect(rejected.error).toContain("shutting down")
	expect(rejected.result).not.toBe(true)
	expect(existsSync(marker)).toBe(false)
})

it("explicitly cancels the same invocation while keeping its accepted physical outcome", async () => {
	const raw = { stdout: "Accepted once", stderr: "", exitCode: 0 }
	const shell = heldShell(raw.stdout)
	const request = input("run_shell", shell.args)
	const controller = new AbortController()
	const pending = invokeNativeTool({ ...request, signal: controller.signal })
	await shell.started()
	controller.abort(new Error("Explicit caller cancellation"))
	await expect(pending).rejects.toThrow("Explicit caller cancellation")
	await vi.waitFor(() => expect(existsSync(shell.cancelled)).toBe(true))
	// Real process cancellation preserves bytes and reports null exit. Exact
	// late success from an uninterruptible provider is independently ported to
	// TestRawInvocationKeepsLateAcceptedShellResultAfterCancelAndCoreReplacement.
	expect(await invokeNativeTool(request)).toMatchObject({
		ok: false,
		data: { ...raw, stderr: "The operation was aborted", exitCode: null, cancelled: true },
	})
	expect(readFileSync(shell.marker, "utf8")).toBe("x")
	await acknowledgeNativeTool(request)
})

it("keeps physical work alive when its request connection is lost", async () => {
	const shell = heldShell("Original connected result")
	const original = domainTransport.async
	let disconnected = false
	vi.spyOn(domainTransport, "async").mockImplementation(async (request, signal) => {
		if (!disconnected && request.domain === "execution-host" && request.command === "invoke") {
			disconnected = true
			const link = new AbortController()
			const running = original(request, link.signal)
			await shell.started()
			link.abort(new Error("Controlled request connection lost"))
			await running.catch(() => undefined)
			throw new GoTransportError("Controlled raw-invocation reply lost")
		}
		return original(request, signal)
	})
	const request = input("run_shell", shell.args)
	const pending = invokeNativeTool(request)
	await shell.started()
	await vi.waitFor(() => expect(disconnected).toBe(true))
	expect(existsSync(shell.cancelled)).toBe(false)
	finish!()
	expect(await pending).toMatchObject({ ok: true, text: "Original connected result" })
	expect(readFileSync(shell.marker, "utf8")).toBe("x")
	expect(existsSync(shell.cancelled)).toBe(false)
	await acknowledgeNativeTool(request)
})

it.each(["SIGKILL", "SIGTERM"] as const)(
	"reattaches an accepted raw callback through actual Core %s replacement",
	async (signal) => {
		const shell = heldShell("Original running result")
		const request = input("run_shell", shell.args)
		const pending = invokeNativeTool(request)
		await shell.started()
		const replacement = await restartTestCoreOwner(signal)
		expect(replacement.after).not.toBe(replacement.before)
		expect(existsSync(shell.cancelled)).toBe(false)
		finish!()
		expect(await pending).toMatchObject({ ok: true, text: "Original running result" })
		expect(existsSync(shell.cancelled)).toBe(false)
		expect(readFileSync(shell.marker, "utf8")).toBe("x")
		await acknowledgeNativeTool(request)
	},
)

it("reattaches a user-cancelled physical callback through graceful Core replacement", async () => {
	const shell = heldShell("Accepted despite cancellation")
	const request = input("run_shell", shell.args)
	const controller = new AbortController()
	const pending = invokeNativeTool({ ...request, signal: controller.signal })
	await shell.started()
	controller.abort(new Error("Explicit user cancellation before replacement"))
	await expect(pending).rejects.toThrow("Explicit user cancellation before replacement")
	await vi.waitFor(() => expect(existsSync(shell.cancelled)).toBe(true))
	const replacement = await restartTestCoreOwner("SIGTERM")
	expect(replacement.after).not.toBe(replacement.before)
	expect(readFileSync(shell.marker, "utf8")).toBe("x")
	expect(await invokeNativeTool(request)).toMatchObject({
		ok: false,
		data: { stdout: "Accepted despite cancellation", exitCode: null, cancelled: true },
	})
	expect(readFileSync(shell.marker, "utf8")).toBe("x")
	await acknowledgeNativeTool(request)
})

it("retains an accepted append when graceful replacement interrupts its registry reply", async () => {
	const path = targetPath()
	const request = input("write_file", { path, content: "Accepted once", append: true })
	let blocked = false
	let acknowledgementDeferred = false
	const original = domainTransport.async
	vi.spyOn(domainTransport, "async").mockImplementation(async (packet, signal) => {
		const reply = await original<{ retryable?: boolean }>(packet, signal)
		if (packet.domain === "execution-host" && packet.command === "ack-invoke" && reply.retryable)
			acknowledgementDeferred = true
		return reply
	})
	const released = new Promise<void>((resolve) => {
		finish = resolve
	})
	interceptTestCoreEffect(async (packet) => {
		const retained = (packet.args as { pending?: { callId?: string; completed?: unknown } })?.pending
		if (
			!blocked &&
			packet.action === "domainObservations" &&
			retained?.callId === key(request) &&
			retained.completed
		) {
			blocked = true
			await released
		}
	})
	try {
		const pending = invokeNativeTool(request)
		await vi.waitFor(() => expect(blocked).toBe(true))
		expect(readFileSync(path, "utf8")).toBe("Accepted once")
		expect(typeof (await invokeNativeTool(request))).toBe("string")
		const acknowledged = acknowledgeNativeTool(request)
		await vi.waitFor(() => expect(acknowledgementDeferred).toBe(true))
		expect(domainObservations().active.some((pending) => pending.callId === key(request))).toBe(true)
		const replacement = await restartTestCoreOwner("SIGTERM")
		expect(replacement.after).not.toBe(replacement.before)
		finish!()
		expect(typeof (await pending)).toBe("string")
		expect(readFileSync(path, "utf8")).toBe("Accepted once")
		await acknowledged
	} finally {
		finish!()
		interceptTestCoreEffect()
	}
})

let phone: Awaited<ReturnType<typeof startTestPhoneDisplay>>
beforeAll(async () => {
	phone = await startTestPhoneDisplay({ online: true, mode: "media" })
})
afterAll(async () => {
	await phone?.close()
})
