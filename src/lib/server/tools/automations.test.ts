import { testAutomationStore as createAutomationStore } from "$lib/server/automations/test-support"
import { testAppRoot } from "$lib/server/core/app-store/test-support"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { type AutomationStore } from "$lib/server/automations/store"
import { createAppStore, type AppHandle } from "$lib/server/core/app-store"
import { createUserStateDb } from "$lib/server/core/user-db"
import { addAutomation, archiveAutomation, automationHistory, changeAutomation, queryAutomations } from "./automations"
import { getBuiltinToolCatalog, getBuiltinToolDefinitions } from "./registry"

describe("automation tools", () => {
	let app: AppHandle
	let userDb: ReturnType<typeof createUserStateDb>
	let store: AutomationStore

	beforeEach(() => {
		app = createAppStore(testAppRoot())
		userDb = createUserStateDb(":memory:")
		store = createAutomationStore(userDb.db)
	})

	afterEach(() => {
		app.close()
		userDb.db.close()
	})

	it("creates, queries, changes, archives, and restores a global governed rule", () => {
		const created = addAutomation(
			{
				name: "Morning review",
				trigger: {
					kind: "time",
					at: { year: 2026, month: 8, day: 29, hour: 8, minute: 30, timeZone: "Europe/Athens" },
				},
				action: { kind: "notify", title: "Morning review", body: "Review today's plan." },
				authority: "confirmation",
				device_id: null,
				cooldown_minutes: 30,
				retention_days: 365,
			},
			"user-1",
			app,
			store,
		)

		expect(created).toMatchObject({
			name: "Morning review",
			device_id: null,
			authority: "confirmation",
			cooldown_minutes: 30,
			retention_days: 365,
			revision: 1,
			archived_at: null,
		})
		expect(queryAutomations({ query: "TODAY" }, "user-1", app, store)).toHaveLength(1)

		const changed = changeAutomation(
			{
				id: created.id,
				expected_revision: created.revision,
				name: "Daily review",
				enabled: false,
			},
			"user-1",
			app,
			store,
		)
		expect(changed).toMatchObject({ name: "Daily review", enabled: false, revision: 2 })
		expect(() =>
			changeAutomation({ id: created.id, expected_revision: 1, enabled: true }, "user-1", app, store),
		).toThrow("automation_revision_conflict")

		const archived = archiveAutomation({ id: created.id, expected_revision: changed.revision }, "user-1", app, store)
		expect(archived).toMatchObject({ revision: 3 })
		expect(archived.archived_at).toEqual(expect.any(Number))
		expect(queryAutomations({}, "user-1", app, store)).toEqual([])
		expect(queryAutomations({ archived: "archived" }, "user-1", app, store)).toHaveLength(1)

		const restored = archiveAutomation(
			{ id: created.id, expected_revision: archived.revision, restore: true },
			"user-1",
			app,
			store,
		)
		expect(restored).toMatchObject({ revision: 4, archived_at: null, enabled: false })
	})

	it("binds phone triggers to a visible paired-device id without exposing its key", () => {
		const deviceId = app.registerDevice("phone-public-key", "Nothing Phone", "user-1")!
		const created = addAutomation(
			{
				name: "Work messages",
				trigger: { kind: "notification", event: "posted", packageNames: ["com.example.chat"] },
				action: { kind: "ask_clara", prompt: "Tell me whether this needs attention." },
				authority: "recommendation",
			},
			"user-1",
			app,
			store,
		)

		expect(created.device_id).toBe(deviceId)
		expect(created).not.toHaveProperty("devicePubkey")
		expect(JSON.stringify(created)).not.toContain("phone-public-key")
		expect(queryAutomations({ device_id: deviceId }, "user-1", app, store)).toHaveLength(1)
	})

	it("requires unambiguous phone scope and only detaches it explicitly when safe", () => {
		const first = app.registerDevice("phone-a-key", "Phone A", "user-1")!
		app.registerDevice("phone-b-key", "Phone B", "user-1")!
		const args = {
			name: "Charging",
			trigger: { kind: "charging", state: "connected" },
			action: { kind: "notify", title: "Charging", body: "Phone connected." },
			authority: "confirmation",
		}
		expect(() => addAutomation(args, "user-1", app, store)).toThrow("phone_device_required")

		const created = addAutomation({ ...args, device_id: first }, "user-1", app, store)
		expect(() =>
			changeAutomation(
				{ id: created.id, expected_revision: created.revision, device_id: null },
				"user-1",
				app,
				store,
			),
		).toThrow("automation_device_required")

		const detached = changeAutomation(
			{
				id: created.id,
				expected_revision: created.revision,
				trigger: { kind: "clara", eventTypes: ["chat.completed"] },
				device_id: null,
			},
			"user-1",
			app,
			store,
		)
		expect(detached.device_id).toBeNull()
	})

	it("returns bounded immutable run history", () => {
		const created = addAutomation(
			{
				name: "Log completed chats",
				trigger: { kind: "clara", eventTypes: ["chat.completed"] },
				action: { kind: "record" },
				authority: "observation",
			},
			"user-1",
			app,
			store,
		)
		const begun = store.beginRun(created.id, "chat:42", { sessionId: "42" }, 1_000)!
		expect(begun.run.status).toBe("observed")

		expect(automationHistory({ id: created.id, limit: 1 }, store)).toEqual([
			expect.objectContaining({
				id: begun.run.id,
				trigger_event_id: "chat:42",
				trigger_kind: "clara",
				authority: "observation",
				status: "observed",
				completed_at: 1_000,
			}),
		])
		expect(() => automationHistory({ id: created.id, limit: 501 }, store)).toThrow("automation_run_limit_invalid")
	})

	it("normalizes nested trigger dates and phone command states before storing rules", () => {
		app.registerDevice("phone-key", "Phone", "user-1")!
		const created = addAutomation(
			{
				name: "Lights off",
				trigger: {
					kind: "TIME",
					at: { year: "2026", month: "10", day: "6", hour: "20", timeZone: "Europe/Athens" },
				},
				action: { kind: "PHONE_COMMAND", request: { kind: "FLASHLIGHT_SET", enabled: "False" } },
				authority: "confirmation",
			},
			"user-1",
			app,
			store,
		)
		expect(created).toMatchObject({
			trigger: { kind: "time", at: { year: 2026, month: 10, day: 6, hour: 20 } },
			action: { kind: "phone_command", commandKind: "flashlight_set", payload: { enabled: false } },
		})
		const changed = changeAutomation(
			{
				id: created.id,
				expected_revision: "1",
				trigger: { kind: "charging", state: "CONNECTED", batteryPercent: "80" },
			},
			"user-1",
			app,
			store,
		)
		expect(changed).toMatchObject({ trigger: { kind: "charging", state: "connected", batteryPercent: 80 } })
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
})
