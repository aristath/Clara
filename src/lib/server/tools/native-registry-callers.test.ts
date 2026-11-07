import { randomUUID } from "node:crypto"
import { mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import {
	callBuiltinTool,
	acknowledgeTool,
	getBuiltinToolDefinitions,
	type ToolContext,
	type ToolPublication,
	type ToolResult,
} from "./registry"
import { CLARA_DIR } from "../core/paths"
import { enableTestCoreEffects } from "../../../server/test-core-owner"
import { dispatchToolJob, stopToolJobs } from "./jobs/service"
import { domainObservations } from "../core/domain-client"
import { createTodoStore } from "../todos/store"
import { createEventStore } from "../events/store"
const publications: ToolPublication[] = []
const files: string[] = []
function context(): ToolContext {
	return {
		invocation: {
			callId: randomUUID(),
			owner: { userId: "user-1", runId: randomUUID(), workspace: join(CLARA_DIR, "users/user-1") },
		},
		publications,
	}
}
afterEach(async () => {
	for (const publication of publications.splice(0)) await acknowledgeTool(publication)
	await stopToolJobs()
	for (const file of files.splice(0)) rmSync(file, { force: true })
})
it.each([Infinity, -Infinity, NaN])(
	"keeps invalid offset %s through retained invocation and replay",
	async (offset) => {
		await enableTestCoreEffects(CLARA_DIR)
		const ctx = context()
		await expect(callBuiltinTool("media_list", { offset }, ctx)).rejects.toThrow("offset")
		const retained = domainObservations().active.find(
			(row) => row.callId === `${ctx.invocation!.owner.runId}:${ctx.invocation!.callId}`,
		)
		expect((retained?.completed as Record<string, unknown>)?.error).toContain("offset")
		// Replaying a completed failure cannot replace the original input or result.
		await expect(callBuiltinTool("media_list", { offset: 0 }, ctx)).rejects.toThrow("offset")
	},
)
it("distinguishes unknown names from registered contextual tools which cannot be advertised", async () => {
	await enableTestCoreEffects(CLARA_DIR)
	expect(await callBuiltinTool("retired_unknown_tool", {})).toBeNull()
	expect(
		getBuiltinToolDefinitions().some((tool) => tool.type === "function" && tool.function.name === "load_skill"),
	).toBe(false)
	const result = (await callBuiltinTool("load_skill", { name: "unavailable-skill" }, context())) as ToolResult
	expect(result.ok).toBe(false)
	expect(result.text).toContain("unavailable-skill")
})
it("preserves original JavaScript JSON values and validates before invoking toJSON", async () => {
	await enableTestCoreEffects(CLARA_DIR)
	let conversions = 0
	const value = {
		date: new Date("2026-11-07T01:02:03Z"),
		toJSON() {
			conversions++
			return { date: this.date, missing: undefined }
		},
	}
	await expect(callBuiltinTool("scratchpad_json_write", { path: " ", value }, context())).rejects.toThrow()
	expect(conversions).toBe(0)
	const path = `native-facade-${randomUUID()}.json`
	expect(await callBuiltinTool("scratchpad_json_write", { path, value }, context())).toMatchObject({ ok: true })
	expect(conversions).toBe(1)
	const read = (await callBuiltinTool("scratchpad_json_read", { path }, context())) as ToolResult
	expect(read.data?.value).toEqual({ date: "2026-11-07T01:02:03.000Z" })
	expect(conversions).toBe(1)
})
it("preserves omitted JSON values and rejects their invalid saved representation with the original JavaScript error type", async () => {
	await enableTestCoreEffects(CLARA_DIR)
	const path = `native-facade-${randomUUID()}.json`
	expect(await callBuiltinTool("scratchpad_json_write", { path }, context())).toMatchObject({ ok: true })
	const read = context()
	await expect(callBuiltinTool("scratchpad_json_read", { path }, read)).rejects.toBeInstanceOf(SyntaxError)
	await expect(callBuiltinTool("scratchpad_json_read", { path }, read)).rejects.toBeInstanceOf(SyntaxError)
})
it("does not expand a path again after the caller's live resolver prepared it", async () => {
	await enableTestCoreEffects(CLARA_DIR)
	const ctx = context()
	mkdirSync(ctx.invocation!.owner.workspace, { recursive: true })
	const path = join(ctx.invocation!.owner.workspace, `${randomUUID()}-{{playbook-id}}.txt`)
	files.push(path)
	writeFileSync(path, "Literal prepared path")
	ctx.playbookId = "must-not-replace-the-literal"
	ctx.pathsPrepared = true
	expect(await callBuiltinTool("read_file", { path }, ctx)).toBe("Literal prepared path")
})

it("routes admitted todo and event tools to shared agenda stores rather than the authorization chat directory", async () => {
	await enableTestCoreEffects(CLARA_DIR)
	const todo = (await callBuiltinTool("todo_add", { title: "Canonical shared todo" }, context())) as ToolResult
	expect(todo).toMatchObject({ ok: true, data: { item: { id: 1 } } })
	expect(createTodoStore().getItem(1)?.title).toBe("Canonical shared todo")
	const event = (await callBuiltinTool(
		"event_item_add",
		{
			title: "Canonical shared event",
			at: { year: 2026, month: 11, day: 8, hour: 9, timeZone: "Europe/Athens" },
		},
		context(),
	)) as ToolResult
	expect(event).toMatchObject({ ok: true, data: { item: { id: 1 } } })
	const events = createEventStore()
	try {
		expect(events.getItem(1)?.title).toBe("Canonical shared event")
	} finally {
		events.close()
	}
	expect(existsSync(join(CLARA_DIR, "users/user-1/chats"))).toBe(false)
})

it("preserves prepared literal paths when a queued caller uses the registry's default context", async () => {
	await enableTestCoreEffects(CLARA_DIR)
	const ctx = context()
	mkdirSync(ctx.invocation!.owner.workspace, { recursive: true })
	const path = join(ctx.invocation!.owner.workspace, `${randomUUID()}-PLAYBOOK_CWD.txt`)
	files.push(path)
	writeFileSync(path, "Literal queued path")
	const result = await dispatchToolJob({
		name: "read_file",
		args: { path },
		callId: randomUUID(),
		owner: { ...ctx.invocation!.owner, profile: "playbooks" },
		resources: [],
		dependencies: [],
	})
	expect(result).toMatchObject({ ok: true, text: "Literal queued path" })
})
