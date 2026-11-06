import { testAutomationStore as createAutomationStore } from "$lib/server/automations/test-support"
import { beforeEach, describe, expect, it, vi } from "vitest"
import * as automationEngine from "../automations/engine"
import * as agendaEngine from "../core/agenda-engine"
import { AutomationStorageError, PendingAutomationSave, closeAutomationFiles } from "../automations/files"
import { restartTestCoreOwner } from "../../../server/test-core-owner"
import { callBuiltinTool } from "./registry"
import { type AutomationStore } from "$lib/server/automations/store"
import { addAutomation, archiveAutomation, automationHistory, changeAutomation, queryAutomations } from "./automations"
import { getBuiltinToolCatalog, getBuiltinToolDefinitions } from "./registry"
describe("automation tools", () => {
	let store: AutomationStore
	beforeEach(() => {
		store = createAutomationStore()
	})
	it("creates, queries, changes, archives, and restores a global governed rule", async () => {
		const created = await addAutomation(
			{
				name: "Morning review",
				trigger: {
					kind: "time",
					at: { year: 2026, month: 8, day: 29, hour: 8, minute: 30, timeZone: "Europe/Athens" },
				},
				action: { kind: "notify", title: "Morning review", body: "Review today's plan." },
				authority: "confirmation",
				cooldown_minutes: 30,
				retention_days: 365,
			},
			store,
		)
		expect(created).toMatchObject({
			name: "Morning review",
			authority: "confirmation",
			cooldown_minutes: 30,
			retention_days: 365,
			revision: 1,
			archived_at: null,
		})
		expect(queryAutomations({ query: "TODAY" }, store)).toHaveLength(1)
		const changed = await changeAutomation(
			{
				id: created.id,
				expected_revision: created.revision,
				name: "Daily review",
				enabled: false,
			},
			store,
		)
		expect(changed).toMatchObject({ name: "Daily review", enabled: false, revision: 2 })
		await expect(
			(async () => await changeAutomation({ id: created.id, expected_revision: 1, enabled: true }, store))(),
		).rejects.toThrow("automation_revision_conflict")
		const archived = archiveAutomation({ id: created.id, expected_revision: changed.revision }, store)
		expect(archived).toMatchObject({ revision: 3 })
		expect(archived.archived_at).toEqual(expect.any(Number))
		expect(queryAutomations({}, store)).toEqual([])
		expect(queryAutomations({ archived: "archived" }, store)).toHaveLength(1)
		const restored = archiveAutomation(
			{ id: created.id, expected_revision: archived.revision, restore: true },
			store,
		)
		expect(restored).toMatchObject({ revision: 4, archived_at: null, enabled: false })
	})
	it("returns bounded immutable run history", async () => {
		const created = await addAutomation(
			{
				name: "Log completed chats",
				trigger: { kind: "clara", eventTypes: ["chat.completed"] },
				action: { kind: "record" },
				authority: "observation",
			},
			store,
		)
		const begun = store.beginRun(created.id, "chat:42", { sessionId: "42" }, 1000)!
		expect(begun.run.status).toBe("observed")
		expect(automationHistory({ id: created.id, limit: 1 }, store)).toEqual([
			expect.objectContaining({
				id: begun.run.id,
				trigger_event_id: "chat:42",
				trigger_kind: "clara",
				authority: "observation",
				status: "observed",
				completed_at: 1000,
			}),
		])
		expect(() => automationHistory({ id: created.id, limit: 501 }, store)).toThrow("automation_run_limit_invalid")
	})
	it("normalizes nested Core trigger dates and event kinds before storing rules", async () => {
		const created = await addAutomation(
			{
				name: "Daily check",
				trigger: {
					kind: "TIME",
					at: { year: "2026", month: "10", day: "6", hour: "20", timeZone: "Europe/Athens" },
				},
				action: { kind: "NOTIFY", title: "Check", body: "Daily check" },
				authority: "confirmation",
			},
			store,
		)
		expect(created).toMatchObject({
			trigger: { kind: "time", at: { year: 2026, month: 10, day: 6, hour: 20 } },
			action: { kind: "notify", title: "Check", body: "Daily check" },
		})
		const changed = await changeAutomation(
			{
				id: created.id,
				expected_revision: "1",
				trigger: { kind: "calendar", event: "CREATED", query: "review" },
			},
			store,
		)
		expect(changed).toMatchObject({ trigger: { kind: "calendar", event: "created", query: "review" } })
	})
	it("registers and fully describes every automation tool", () => {
		const names = new Set([
			"automation_add",
			"automation_change",
			"automation_archive",
			"automation_query",
			"automation_history",
		])
		const definitions = getBuiltinToolDefinitions().flatMap((tool) =>
			tool.type === "function" && names.has(tool.function.name) ? [tool.function] : [],
		)
		expect(definitions).toHaveLength(names.size)
		for (const definition of definitions) {
			expect(definition.description?.trim()).toBeTruthy()
			for (const property of Object.values(definition.parameters?.properties ?? {}) as {
				description?: string
			}[]) {
				expect(property.description?.trim()).toBeTruthy()
			}
		}
		for (const item of getBuiltinToolCatalog().filter((item) => names.has(item.name))) {
			expect(item.category).toBe("Automations")
		}
	})

	it("retains a native callback result through a lost publication reply and owner replacement", async () => {
		const original = automationEngine.automationQuery
		const calls = vi.spyOn(agendaEngine, "automationApplicationQuery")
		let lost = false
		vi.spyOn(automationEngine, "automationQuery").mockImplementation((request, settled) => {
			if (!lost && request.op === "filesCommitPrepared") {
				lost = true
				original(request) // Native publication completed; its reply never reached the host.
				throw new Error("Publication reply lost")
			}
			return original(request, settled)
		})
		try {
			let pending: PendingAutomationSave | undefined
			try {
				await callBuiltinTool("automation_add", {
					name: "Retained result",
					trigger: { kind: "clara", eventTypes: ["chat.finished"] },
					action: { kind: "record" },
					authority: "observation",
				})
			} catch (error) {
				pending = error as PendingAutomationSave
			}
			expect(pending).toBeInstanceOf(PendingAutomationSave)
			await restartTestCoreOwner()
			const accepted = pending!.retry() as { ok: boolean; text: string; data: { rule: { id: string } } }
			expect(accepted.ok).toBe(true)
			expect(accepted.text).toContain("automation")
			expect(queryAutomations({}, store)).toEqual([expect.objectContaining({ id: accepted.data.rule.id })])
			expect(calls.mock.calls.filter(([request]) => request.op === "add")).toHaveLength(1)
		} finally {
			vi.restoreAllMocks()
			closeAutomationFiles()
		}
	})

	it("does not replay a staged application callback after its reply is lost", async () => {
		const original = agendaEngine.automationApplicationQuery
		let calls = 0
		vi.spyOn(agendaEngine, "automationApplicationQuery").mockImplementation((request) => {
			const reply = original(request)
			if (request.op === "add") {
				calls++
				expect(store.listRules()).toHaveLength(1) // The native transaction has staged the rule.
				throw new Error("Staged application reply lost")
			}
			return reply
		})
		try {
			await expect(
				addAutomation(
					{
						name: "Unpublished rule",
						trigger: { kind: "clara", eventTypes: ["chat.finished"] },
						action: { kind: "record" },
						authority: "observation",
					},
					store,
				),
			).rejects.toBeInstanceOf(AutomationStorageError)
			await new Promise<void>((resolve) => setImmediate(resolve))
			expect(calls).toBe(1)
			expect(queryAutomations({}, store)).toEqual([])
		} finally {
			vi.restoreAllMocks()
		}
	})
})
