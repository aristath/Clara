import { mkdtempSync, writeFileSync, readFileSync, readdirSync, mkdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import * as records from "../files/records"
import {
	AutomationFiles,
	automationFiles,
	closeAutomationFiles,
	relativeRecord,
	PendingAutomationSave,
	AutomationStorageError,
} from "./files"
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
it("recovers an interrupted atomic cooldown/run write on restart without repeating admission", () => {
	const store = createAutomationStore(root)
	store.createRule(rule, 1000)
	const original = records.writeCopies
	let fail = true
	vi.spyOn(records, "writeCopies").mockImplementation((path, copy) => {
		if (fail && path.includes("/rules/") && copy.revision > 1) throw new Error("disk unavailable")
		return original(path, copy)
	})
	expect(() => store.beginRun(rule.id, "one", { text: "preserved" }, 2000)).toThrow(PendingAutomationSave)
	expect(() => store.getRule(rule.id)).toThrow(AutomationStorageError)
	fail = false
	closeAutomationFiles(root)
	const reopened = createAutomationStore(root)
	expect(reopened.beginRun(rule.id, "one", {}, 2100)).toMatchObject({
		duplicate: true,
		run: { triggerPayload: { text: "preserved" }, createdAt: 2000 },
	})
	expect(reopened.getRule(rule.id)?.lastFiredAt).toBe(2000)
	expect(reopened.listRuns(rule.id)).toHaveLength(1)
})
it("repairs one damaged copy, preserves damaged bytes, and erases payloads on privacy deletion", () => {
	const files = automationFiles(root)
	files.put("events", "unsafe/../id", { id: "unsafe/../id", deliveredAt: null, event: { text: "private" } }, [
		"event",
	])
	const path = join(root, relativeRecord("events", "unsafe/../id"), "body.json")
	writeFileSync(path, "damaged private bytes")
	expect(files.read("events", "unsafe/../id")).toMatchObject({ event: { text: "private" } })
	expect(
		readdirSync(join(root, relativeRecord("events", "unsafe/../id"))).some((name) => name.endsWith(".damaged")),
	).toBe(true)
	files.remove("events", "unsafe/../id")
	expect(readFileSync(path, "utf8")).not.toContain("private")
	expect(
		readdirSync(join(root, relativeRecord("events", "unsafe/../id"))).some((name) => name.endsWith(".damaged")),
	).toBe(false)
})
it("does not initialize empty over a legacy source or admit a second writer", () => {
	const source = join(root, ".state.sqlite")
	writeFileSync(source, "backup")
	expect(() => new AutomationFiles(join(root, "blocked"), source).ensure()).toThrow("migration is required")
	const files = automationFiles(join(root, "new"))
	files.ensure()
	const other = new AutomationFiles(join(root, "new"))
	expect(() => other.ensure()).toThrow("live writer")
	other.close()
	expect(files.read("rules", "none")).toBeNull()
})
it("polls active work and performs dedupe without reading historical bodies", () => {
	const store = createAutomationStore(root)
	store.createRule(rule, 1000)
	store.atomic(() => {
		for (let i = 0; i < 120; i++) store.beginRun(rule.id, `old:${i}`, { large: "x".repeat(16000) }, 2000 + i)
	})
	enqueueAutomationEvent(
		store,
		{ id: "active", kind: "clara", occurredAt: 4000, payload: { eventType: "chat.finished" } },
		4000,
	)
	store.files.metadata("runs")
	const read = vi.spyOn(records, "readCopies")
	expect(store.findRunForEvent(rule.id, "new")).toBeNull()
	expect(store.listOpenRuns()).toEqual([])
	expect(pendingAutomationEvents(store, 4000)).toHaveLength(1)
	expect(read.mock.calls.filter(([path]) => path.includes("/runs/"))).toEqual([])
})
it("resolves separate explicit and async user contexts without reusing the first user", () => {
	__setAutomationStoreForTests(null)
	const one = getAutomationStore(`files-one-${process.pid}`),
		two = runWithUserContext(`files-two-${process.pid}`, () => getAutomationStore())
	expect(one).not.toBe(two)
	expect(one.userId).not.toBe(two.userId)
	mkdirSync(root, { recursive: true })
	one.createRule(rule, 1000)
	expect(two.getRule(rule.id)).toBeNull()
})

it("paginates creation-time ties in stable ID order across reopening", () => {
	const store = createAutomationStore(root)
	store.createRule(rule, 1000)
	for (let i = 0; i < 4; i++) store.beginRun(rule.id, `tie:${i}`, {}, 2000)
	const all = store.listRuns(rule.id)
	expect(store.listRuns(rule.id, 2, all[0].id)).toEqual(all.slice(1, 3))
	closeAutomationFiles(root)
	expect(createAutomationStore(root).listRuns(rule.id)).toEqual(all)
})
