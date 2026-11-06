import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, renameSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { restartTestCoreOwner } from "../../../server/test-core-owner"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import * as engine from "./engine"
import { AutomationFiles, automationFiles, closeAutomationFiles, relativeRecord, PendingAutomationSave } from "./files"
import { createAutomationStore, getAutomationStore, __setAutomationStoreForTests } from "./store"
import { runWithUserContext } from "../core/users"
import { enqueueAutomationEvent, pendingAutomationEvents } from "./event-outbox"
let root: string
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "clara-automation-files-"))
})
afterEach(() => {
	vi.restoreAllMocks()
	closeAutomationFiles()
	rmSync(root, { recursive: true, force: true })
	__setAutomationStoreForTests(null)
})
const rule = {
	id: "11111111-1111-4111-8111-111111111111",
	name: "Observe",
	trigger: { kind: "clara" as const, eventTypes: ["chat.finished"] },
	action: { kind: "record" as const },
	authority: "observation" as const,
}

it("defers a mutation until the native transaction slot is available", () => {
	const store = createAutomationStore(root),
		original = engine.automationQuery
	store.files.ensure()
	let blocked = true,
		calls = 0
	vi.spyOn(engine, "automationQuery").mockImplementation((request, settled) => {
		if (blocked && request.op === "filesBegin") {
			blocked = false
			return false
		}
		return original(request, settled)
	})
	let pending: PendingAutomationSave | undefined
	try {
		store.atomic(() => {
			calls++
			return "published"
		})
	} catch (error) {
		pending = error as PendingAutomationSave
	}
	expect(pending).toBeInstanceOf(PendingAutomationSave)
	expect(calls).toBe(0)
	expect(pending!.retry()).toBe("published")
	expect(calls).toBe(1)
})
for (const afterCommit of [false, true])
	it(`retains one admission across a lost reply ${afterCommit ? "after" : "before"} commit`, async () => {
		const store = createAutomationStore(root)
		await store.createRule(rule, 1000)
		const original = engine.automationQuery
		let lost = false
		vi.spyOn(engine, "automationQuery").mockImplementation((request, settled) => {
			if (!lost && request.op === "filesCommitPrepared") {
				lost = true
				if (afterCommit) original(request)
				throw new Error("native pipe disconnected")
			}
			return original(request, settled)
		})
		let pending: PendingAutomationSave | undefined
		try {
			store.beginRun(rule.id, "one", { text: "preserved" }, 2000)
		} catch (error) {
			pending = error as PendingAutomationSave
		}
		expect(pending).toBeInstanceOf(PendingAutomationSave)
		expect(lost).toBe(true)
		const result = pending!.retry() as { run: { id: string; createdAt: number } }
		closeAutomationFiles(root)
		const reopened = createAutomationStore(root)
		const duplicate = reopened.beginRun(rule.id, "one", {}, 2100)
		expect(duplicate).toMatchObject({
			duplicate: true,
			run: { id: result.run.id, triggerPayload: { text: "preserved" }, createdAt: 2000 },
		})
		expect(reopened.getRule(rule.id)?.lastFiredAt).toBe(2000)
		expect(reopened.listRuns(rule.id)).toHaveLength(1)
	})

it("preserves a pending admission across explicit close and reopening", async () => {
	const store = createAutomationStore(root)
	await store.createRule(rule, 1000)
	const pendingDirectory = join(root, "pending")
	const savedDirectory = join(root, "pending-saved")
	let pending: PendingAutomationSave | undefined
	try {
		store.atomic(() => {
			const result = store.beginRun(rule.id, "one", { text: "preserved" }, 2000)
			renameSync(pendingDirectory, savedDirectory)
			writeFileSync(pendingDirectory, "temporarily unavailable")
			return result
		})
	} catch (error) {
		pending = error as PendingAutomationSave
	}
	expect(pending).toBeInstanceOf(PendingAutomationSave)
	closeAutomationFiles(root)
	expect(() => pending!.retry()).toThrow(PendingAutomationSave)
	rmSync(pendingDirectory)
	renameSync(savedDirectory, pendingDirectory)
	const result = pending!.retry() as { run: { id: string } }
	const reopened = createAutomationStore(root)
	expect(reopened.getRun(result.run.id)).toMatchObject({
		triggerEventId: "one",
		triggerPayload: { text: "preserved" },
		createdAt: 2000,
	})
	expect(reopened.beginRun(rule.id, "one", {}, 2100)).toMatchObject({
		duplicate: true,
		run: { id: result.run.id },
	})
	expect(reopened.getRule(rule.id)?.lastFiredAt).toBe(2000)
	expect(reopened.listRuns(rule.id)).toHaveLength(1)
})

it("reports damaged canonical payloads and erases them on privacy deletion", () => {
	const files = automationFiles(root)
	files.put("events", "unsafe/../id", { id: "unsafe/../id", deliveredAt: null, event: { text: "private" } }, [
		"event",
	])
	const path = join(root, relativeRecord("events", "unsafe/../id"), "body.json")
	writeFileSync(path, "damaged private bytes")
	expect(() => files.read("events", "unsafe/../id")).toThrow()
	expect(readFileSync(path, "utf8")).toBe("damaged private bytes")
	files.remove("events", "unsafe/../id")
	expect(readFileSync(path, "utf8")).not.toContain("private")
})

it("does not admit a second live writer", () => {
	const files = automationFiles(join(root, "new"))
	files.ensure()
	const other = new AutomationFiles(join(root, "new"))
	expect(() => other.ensure()).toThrow("live writer")
	other.close()
	expect(files.read("rules", "none")).toBeNull()
})
it("polls active work and performs dedupe without reading historical bodies", async () => {
	const store = createAutomationStore(root)
	await store.createRule(rule, 1000)
	store.atomic(() => {
		for (let i = 0; i < 120; i++) store.beginRun(rule.id, `old:${i}`, { large: "x".repeat(16000) }, 2000 + i)
	})
	enqueueAutomationEvent(
		store,
		{ id: "active", kind: "clara", occurredAt: 4000, payload: { eventType: "chat.finished" } },
		4000,
	)
	store.files.metadata("runs")
	for (const meta of store.files.metadata("runs"))
		writeFileSync(join(root, relativeRecord("runs", meta.id), "body.json"), "damaged history")
	expect(store.findRunForEvent(rule.id, "new")).toBeNull()
	expect(store.listOpenRuns()).toEqual([])
	expect(pendingAutomationEvents(store, 4000)).toHaveLength(1)
})
it("resolves separate explicit and async user contexts without reusing the first user", async () => {
	__setAutomationStoreForTests(null)
	const one = getAutomationStore(`files-one-${process.pid}`),
		two = runWithUserContext(`files-two-${process.pid}`, () => getAutomationStore())
	expect(one).not.toBe(two)
	expect(one.userId).not.toBe(two.userId)
	mkdirSync(root, { recursive: true })
	await one.createRule(rule, 1000)
	expect(two.getRule(rule.id)).toBeNull()
})

it("paginates creation-time ties in stable ID order across reopening", async () => {
	const store = createAutomationStore(root)
	await store.createRule(rule, 1000)
	for (let i = 0; i < 4; i++) store.beginRun(rule.id, `tie:${i}`, {}, 2000)
	const all = store.listRuns(rule.id)
	expect(store.listRuns(rule.id, 2, all[0].id)).toEqual(all.slice(1, 3))
	closeAutomationFiles(root)
	expect(createAutomationStore(root).listRuns(rule.id)).toEqual(all)
})
it("reinstates an unpublished admission guard before another request reaches a fresh native owner", async () => {
	const store = createAutomationStore(root)
	await store.createRule(rule, 1000)
	const original = engine.automationQuery
	let first = true
	let context: Record<string, unknown> = {}
	vi.spyOn(engine, "automationQuery").mockImplementation((request, settled) => {
		if (first && request.op === "filesCommitPrepared") {
			first = false
			context = { directory: request.directory, handle: request.handle }
			throw new Error("worker died before journal publication")
		}
		return original(request, settled)
	})
	let pending: PendingAutomationSave | undefined
	try {
		store.beginRun(rule.id, "one", { text: "preserved" }, 2000)
	} catch (error) {
		pending = error as PendingAutomationSave
	}
	expect(pending).toBeInstanceOf(PendingAutomationSave)
	original({ ...context, op: "close" })
	expect(() => store.beginRun(rule.id, "one", { text: "later" }, 2100)).toThrow("admission will retry")
	const firstRun = pending!.retry() as { run: { id: string } }
	expect(store.beginRun(rule.id, "one", {}, 2200)).toMatchObject({
		duplicate: true,
		run: { id: firstRun.run.id, triggerPayload: { text: "preserved" } },
	})
	expect(store.listRuns(rule.id)).toHaveLength(1)
})
it("releases a retained publication after native recovery confirms it and does not rewrite it", async () => {
	const store = createAutomationStore(root)
	await store.createRule(rule, 1000)
	const original = engine.automationQuery
	let failed = false
	let saved: Record<string, unknown> = {}
	const requests: Record<string, unknown>[] = []
	vi.spyOn(engine, "automationQuery").mockImplementation((request, settled) => {
		requests.push(request)
		if (!failed && request.op === "filesCommitPrepared") {
			failed = true
			saved = request
			throw new Error("reply unavailable")
		}
		return original(request, settled)
	})
	let pending: PendingAutomationSave | undefined
	try {
		store.beginRun(rule.id, "one", {}, 2000)
	} catch (error) {
		pending = error as PendingAutomationSave
	}
	expect(pending).toBeInstanceOf(PendingAutomationSave)
	original(saved)
	expect(store.getRule(rule.id)?.lastFiredAt).toBe(2000)
	const count = requests.filter((request) => request.op === "filesCommitPrepared").length
	const result = pending!.retry() as { run: { id: string } }
	expect(requests.filter((request) => request.op === "filesCommitPrepared")).toHaveLength(count)
	expect(store.getRun(result.run.id)?.triggerEventId).toBe("one")
	expect(requests.at(-1)?.retained).toEqual([])
})
it("keeps unpublished admission protected after actual Core owner replacement", async () => {
	const store = createAutomationStore(root)
	await store.createRule(rule, 1000)
	const original = engine.automationQuery
	let failed = false
	let context: Record<string, unknown> = {}
	vi.spyOn(engine, "automationQuery").mockImplementation((request, settled) => {
		if (!failed && request.op === "filesCommitPrepared") {
			failed = true
			context = { directory: request.directory, handle: request.handle }
			throw new Error("journal not yet published")
		}
		return original(request, settled)
	})
	let pending: PendingAutomationSave | undefined
	try {
		store.beginRun(rule.id, "one", { text: "preserved" }, 2000)
	} catch (error) {
		pending = error as PendingAutomationSave
	}
	expect(pending).toBeInstanceOf(PendingAutomationSave)
	const writer = JSON.parse(readFileSync(join(root, "writer.json"), "utf8")) as { pid: number }
	const replaced = await restartTestCoreOwner()
	expect(replaced.before).toBe(writer.pid)
	expect(replaced.after).not.toBe(writer.pid)
	original({ ...context, op: "filesEnsure" })
	expect(() => store.beginRun(rule.id, "one", { text: "later" }, 2100)).toThrow("admission will retry")
	const first = pending!.retry() as { run: { id: string } }
	expect(store.beginRun(rule.id, "one", {}, 2200)).toMatchObject({
		duplicate: true,
		run: { id: first.run.id, triggerPayload: { text: "preserved" } },
	})
	expect(store.listRuns(rule.id)).toHaveLength(1)
}, 15000)
