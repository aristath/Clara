import { randomUUID } from "node:crypto"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import { CLARA_DIR } from "$lib/server/core/paths"
import { acknowledgeNativeTool, invokeNativeTool, stopToolJobs } from "$lib/server/tools/jobs/service"
import { restartTestCoreOwner } from "./test-core-owner"
import { presenceQuery } from "$lib/server/presence/engine"
import { callTestTool } from "$lib/server/tools/native-tool-test-support"
import type { ToolResult } from "$lib/server/tools/types"

const files: string[] = []
afterEach(async () => {
	vi.restoreAllMocks()
	for (const path of files.splice(0)) rmSync(path, { force: true })
	await stopToolJobs()
})

it("completes distinct conversions in one presence read when another entry arrives", async () => {
	const directory = presenceQuery<string>("directory")
	mkdirSync(directory, { recursive: true })
	const records = ["Fri, 06 Nov 2026 12:00:00 GMT", "Sat, 07 Nov 2026 12:00:00 GMT"].map((created_at, index) => {
		const id = randomUUID().replaceAll("-", "").padEnd(64, "0")
		const path = join(directory, id + ".md")
		files.push(path)
		const content = "---\n" + JSON.stringify({ id, created_at }) + "\n---\nOriginal entry " + index
		writeFileSync(path, content)
		return { path, content }
	})
	const args = { limit: 100 }
	const expected = await callTestTool("presence_read", args)
	rmSync(records[1].path)
	let arrived = false
	const native = await import("./native-observation-test-support")
	const observe = native.nativeObservation
	const observer = vi.spyOn(native, "nativeObservation").mockImplementation(async (state) => {
		observer.mockClear()
		const result = await observe(state)
		const pending = (state as { pending?: { effect?: { kind?: string } } } | undefined)?.pending
		if (!arrived && pending?.effect?.kind === "presence-dates") {
			arrived = true
			writeFileSync(records[1].path, records[1].content)
		}
		return result
	})
	const request = {
		name: "presence_read",
		args,
		callId: randomUUID(),
		owner: { userId: "user-1", runId: randomUUID(), profile: "playbooks" as const, workspace: "/tmp" },
		resources: [],
		dependencies: [],
	}
	expect(await invokeNativeTool(request)).toEqual(expected)
	expect(arrived).toBe(true)
	observer.mockRestore()
	for (const { path } of records) rmSync(path)
	await restartTestCoreOwner()
	expect(await invokeNativeTool(request)).toEqual(expected)
	await acknowledgeNativeTool(request)
})

it("keeps the existing date conversion and original presence result across Core replacement", async () => {
	const directory = presenceQuery<string>("directory")
	mkdirSync(directory, { recursive: true })
	const id = randomUUID().replaceAll("-", "").padEnd(64, "0")
	const path = join(directory, id + ".md")
	files.push(path)
	writeFileSync(
		path,
		"---\n" + JSON.stringify({ id, created_at: "Fri, 06 Nov 2026 12:00:00 GMT" }) + "\n---\nOriginal presence α",
	)
	const args = { id }
	const expected = await callTestTool("presence_read", args)
	const request = {
		name: "presence_read",
		args,
		callId: randomUUID(),
		owner: { userId: "user-1", runId: randomUUID(), profile: "playbooks" as const, workspace: "/tmp" },
		resources: [],
		dependencies: [],
	}
	expect((expected as ToolResult).ok).toBe(true)
	expect(await invokeNativeTool(request)).toEqual(expected)
	rmSync(path)
	await restartTestCoreOwner()
	expect(await invokeNativeTool(request)).toEqual(expected)
	await acknowledgeNativeTool(request)
})

it("retains the original JSON diagnostic through source repair and Core replacement", async () => {
	const directory = join(CLARA_DIR, "scratchpad/user-1")
	mkdirSync(directory, { recursive: true })
	const name = randomUUID() + ".json"
	const path = join(directory, name)
	files.push(path)
	const raw = '{"original": malformed}'
	writeFileSync(path, raw)
	let message = ""
	try {
		JSON.parse(raw)
	} catch (error) {
		message = (error as Error).message
	}
	expect(message).not.toBe("")
	const request = {
		name: "scratchpad_json_read",
		args: { path: name },
		callId: randomUUID(),
		owner: { userId: "user-1", runId: randomUUID(), profile: "playbooks" as const, workspace: "/tmp" },
		resources: [],
		dependencies: [],
	}
	await expect(invokeNativeTool(request)).rejects.toThrow(message)
	await expect(invokeNativeTool(request)).rejects.toBeInstanceOf(SyntaxError)
	writeFileSync(path, '{"repaired":true}')
	await restartTestCoreOwner()
	await expect(invokeNativeTool(request)).rejects.toThrow(message)
	await expect(invokeNativeTool(request)).rejects.toBeInstanceOf(SyntaxError)
	await acknowledgeNativeTool(request)
	const repaired = { ...request, callId: randomUUID() }
	expect(await invokeNativeTool(repaired)).toMatchObject({ ok: true, data: { value: { repaired: true } } })
	await acknowledgeNativeTool(repaired)
})
