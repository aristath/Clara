import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createUserStateDb } from "../core/user-db"
import { createAutomationStore, type AutomationStore } from "./store"
import { __setAutomationPhoneDatabaseForTests } from "./phone-store"
import { AutomationStorageError, closeAutomationFiles } from "./files"
import { automationEffect } from "./effects"
import { automationPipeWrite } from "./pipe-receipts"
import { automationPhoneCleanup, recoverAutomationPhoneCleanups } from "./phone-cleanup"
import { enqueueAutomationEvent, pendingAutomationEvents } from "./event-outbox"
let root: string, store: AutomationStore, db: ReturnType<typeof createUserStateDb>["db"]
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "clara-automation-recovery-"))
	store = createAutomationStore(root)
	db = createUserStateDb(":memory:").db
	__setAutomationPhoneDatabaseForTests(store, db)
})
afterEach(() => {
	vi.restoreAllMocks()
	vi.useRealTimers()
	db.close()
	closeAutomationFiles()
	rmSync(root, { recursive: true, force: true })
})
it("retains returned effects during save retries and reuses them after restart", async () => {
	vi.useFakeTimers()
	const put = store.files.put.bind(store.files)
	vi.spyOn(store.files, "put").mockImplementation((kind, id, value, separate) => {
		if (value.state === "returned" && value.value === 42) {
			store.files.put = put
			throw new AutomationStorageError("temporary disk failure")
		}
		return put(kind, id, value, separate)
	})
	const action = vi.fn(() => 42),
		pending = automationEffect(store, "run", "core-action", action)
	await vi.advanceTimersByTimeAsync(3100)
	expect(await pending).toBe(42)
	expect(action).toHaveBeenCalledOnce()
	closeAutomationFiles(root)
	const reopened = createAutomationStore(root)
	expect(await automationEffect(reopened, "run", "core-action", action)).toBe(42)
	expect(action).toHaveBeenCalledOnce()
})
it("never reissues a model request whose result was lost in a crash", async () => {
	const id = JSON.stringify(["run", "clara-answer"])
	store.files.put(
		"effects",
		id,
		{ id, runId: "run", kind: "clara-answer", state: "running", value: null, startedAt: 1000 },
		["value"],
	)
	const action = vi.fn(() => "must not run")
	await expect(automationEffect(store, "run", "clara-answer", action)).rejects.toThrow("outcome_uncertain")
	expect(action).not.toHaveBeenCalled()
})
it("atomically commits a rule and replay receipt and repairs a failed phone acknowledgement", async () => {
	const apply = vi.fn(() => {
		store.createRule({
			name: "Once",
			trigger: { kind: "clara", eventTypes: ["chat.finished"] },
			action: { kind: "record" },
			authority: "observation",
		})
		return { ok: true }
	})
	const after = vi.fn().mockImplementationOnce(() => {
		throw new Error("phone receipt unavailable")
	})
	await expect(
		automationPipeWrite(
			store,
			"key",
			true,
			apply,
			() => undefined,
			after,
			() => ({ ok: false }),
		),
	).rejects.toThrow("phone receipt unavailable")
	expect(
		await automationPipeWrite(
			store,
			"key",
			true,
			apply,
			() => undefined,
			after,
			() => ({ ok: false }),
		),
	).toEqual({ ok: true })
	expect(apply).toHaveBeenCalledOnce()
	expect(store.listRules()).toHaveLength(1)
})
it("recovers file privacy deletion from committed phone proof without redoing the source", async () => {
	vi.useFakeTimers()
	enqueueAutomationEvent(
		store,
		{
			id: "phone",
			kind: "charging",
			occurredAt: 1000,
			devicePubkey: "device",
			payload: { state: "connected" },
			observation: {
				schemaVersion: 1,
				source: "phone",
				sourceEventId: "one",
				observedAt: 1000,
				sensitivity: "personal",
				retentionDays: 1,
				deletionPolicy: "category_purge",
				deletionCategory: "device_state",
			},
		},
		1000,
	)
	const source = vi.fn(() => ({ deleted: 1 })),
		original = store.files.remove.bind(store.files)
	vi.spyOn(store.files, "remove").mockImplementationOnce(() => {
		throw new AutomationStorageError("deletion unavailable")
	})
	const cleanup = automationPhoneCleanup(store, "purge", "device", ["device_state"], null, source)
	await vi.advanceTimersByTimeAsync(1)
	expect(source).toHaveBeenCalledOnce()
	expect(pendingAutomationEvents(store, 1000)).toHaveLength(1)
	store.files.remove = original
	recoverAutomationPhoneCleanups(store)
	expect(pendingAutomationEvents(store, 1000)).toHaveLength(0)
	await vi.advanceTimersByTimeAsync(3100)
	expect(await cleanup).toMatchObject({ ok: true, ref: { deleted: 1 } })
	expect(source).toHaveBeenCalledOnce()
})
