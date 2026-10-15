import { testAutomationStore as createAutomationStore } from "$lib/server/automations/test-support"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { Database as DatabaseType } from "better-sqlite3"
import { createUserStateDb } from "$lib/server/core/user-db"
import { type AutomationStore, type AutomationTriggerInput } from "./store"

const RULE_ID = "11111111-1111-4111-8111-111111111111"
const SECOND_RULE_ID = "22222222-2222-4222-8222-222222222222"
const PLACE_ID = "33333333-3333-4333-8333-333333333333"
const DEVICE = "automation-phone-device-key"
let db: DatabaseType
let store: AutomationStore

function notificationRule(overrides: Record<string, unknown> = {}) {
	return {
		id: RULE_ID,
		name: "Messages from family",
		devicePubkey: DEVICE,
		trigger: {
			kind: "notification" as const,
			event: "posted" as const,
			packageNames: ["com.example.messages"],
			query: "family",
		},
		action: { kind: "notify" as const, title: "Family message", body: "A family message arrived." },
		authority: "recommendation" as const,
		...overrides,
	}
}

describe("user-defined automation store", () => {
	beforeEach(() => {
		db = createUserStateDb(":memory:").db
		store = createAutomationStore(db)
	})

	afterEach(() => db.close())

	it("stores a normalized recurring time rule and rejects stale concurrent edits", () => {
		const created = store.createRule(
			{
				id: RULE_ID.toUpperCase(),
				name: "  Morning review  ",
				trigger: {
					kind: "time",
					at: { year: 2026, month: 8, day: 29, hour: 8, minute: 30, timeZone: "Europe/Athens" },
					recurrence: { "@type": "RecurrenceRule", frequency: "daily", interval: 1 },
				},
				action: { kind: "ask_clara", prompt: "  Review today and tell me what needs attention.  " },
				authority: "recommendation",
				cooldownMs: 60_000,
				retentionDays: 365,
			},
			1_000,
		)

		expect(created).toMatchObject({
			id: RULE_ID,
			name: "Morning review",
			enabled: true,
			devicePubkey: null,
			authority: "recommendation",
			cooldownMs: 60_000,
			retentionDays: 365,
			revision: 1,
			createdAt: 1_000,
		})
		expect(created.trigger).toEqual({
			kind: "time",
			at: { year: 2026, month: 8, day: 29, hour: 8, minute: 30, timeZone: "Europe/Athens" },
			recurrence: { "@type": "RecurrenceRule", frequency: "daily", interval: 1 },
		})
		expect(created.action).toEqual({
			kind: "ask_clara",
			prompt: "Review today and tell me what needs attention.",
		})

		const updated = store.updateRule(created.id, { name: "Morning brief", enabled: false }, 1, 2_000)
		expect(updated).toMatchObject({ name: "Morning brief", enabled: false, revision: 2, updatedAt: 2_000 })
		expect(() => store.updateRule(created.id, { enabled: true }, 1, 3_000)).toThrow("automation_revision_conflict")
	})

	it("accepts every committed trigger family with bounded typed filters", () => {
		const triggers: AutomationTriggerInput[] = [
			{ kind: "calendar", event: "starting", minutesBefore: 15, query: "dentist", calendarIds: ["work"] },
			{ kind: "todo", event: "due", minutesBefore: 30, todoId: 9, tags: ["calls"] },
			{ kind: "notification", event: "updated", packageNames: ["com.example.app"], channelIds: ["orders"] },
			{ kind: "location", transition: "enter", placeId: PLACE_ID },
			{ kind: "activity", transition: "enter", activities: ["walking", "cycling"] },
			{ kind: "charging", state: "connected", batteryPercent: 40 },
			{ kind: "connectivity", state: "online", networkTypes: ["wifi", "ethernet"] },
			{ kind: "health", event: "created", recordTypes: ["steps", "heart_rate"] },
			{ kind: "clara", eventTypes: ["chat.finished", "todo.created"] },
		]

		triggers.forEach((trigger, index) => {
			const devicePubkey = [
				"notification",
				"location",
				"activity",
				"charging",
				"connectivity",
				"health",
			].includes(trigger.kind)
				? DEVICE
				: null
			const rule = store.createRule(
				{
					id: `${String(index + 1).padStart(8, "0")}-0000-4000-8000-000000000001`,
					name: `Rule ${index}`,
					devicePubkey,
					trigger,
					action: { kind: "record" },
					authority: "observation",
				},
				1_000 + index,
			)
			expect(rule.trigger.kind).toBe(trigger.kind)
		})

		expect(store.listRules({ archived: false })).toHaveLength(triggers.length)
	})

	it("requires device scope for phone data and refuses authority escalation", () => {
		expect(() => store.createRule({ ...notificationRule(), devicePubkey: null })).toThrow(
			"automation_device_required",
		)
		expect(() =>
			store.createRule({
				...notificationRule(),
				action: { kind: "record" },
				authority: "execution",
			}),
		).toThrow("automation_record_authority_invalid")
		expect(() =>
			store.createRule({
				...notificationRule(),
				action: { kind: "phone_command", request: { kind: "message_compose", recipient: "+30123456789" } },
				authority: "execution",
			}),
		).toThrow("automation_phone_command_requires_confirmation")
		for (const request of [
			{ kind: "alarm_set" as const, hour: 7, minutes: 30 },
			{ kind: "timer_start" as const, seconds: 300 },
		]) {
			expect(() =>
				store.createRule({
					...notificationRule(),
					action: { kind: "phone_command", request },
					authority: "execution",
				}),
			).toThrow("automation_phone_command_requires_confirmation")
		}
		expect(() =>
			store.createRule({
				...notificationRule(),
				action: { kind: "phone_command", request: { kind: "flashlight_set", enabled: true } },
				authority: "recommendation",
			}),
		).toThrow("automation_recommendation_action_invalid")

		const safe = store.createRule({
			...notificationRule(),
			action: { kind: "phone_command", request: { kind: "flashlight_set", enabled: true } },
			authority: "execution",
		})
		expect(safe.action).toEqual({
			kind: "phone_command",
			commandKind: "flashlight_set",
			payload: { enabled: true },
		})
	})

	it("deduplicates trigger events, applies cooldown, and completes pending work once", () => {
		const rule = store.createRule(
			{
				...notificationRule(),
				action: { kind: "notify", title: "Order", body: "An order changed." },
				authority: "confirmation",
				cooldownMs: 10_000,
			},
			1_000,
		)
		const first = store.beginRun(rule.id, "notification:event:1", { title: "Shipped" }, 2_000)
		expect(first).toMatchObject({ duplicate: false, run: { status: "pending_confirmation", completedAt: null } })
		expect(store.beginRun(rule.id, "notification:event:1", { title: "Changed replay" }, 2_100)).toEqual({
			run: first?.run,
			duplicate: true,
		})

		const cooled = store.beginRun(rule.id, "notification:event:2", { title: "Delivered" }, 3_000)
		expect(cooled).toMatchObject({
			duplicate: false,
			run: { status: "skipped", error: "cooldown", completedAt: 3_000 },
		})

		const completed = store.completeRun(first!.run.id, "executed", { notificationId: 42 }, null, 4_000)
		expect(completed).toMatchObject({ status: "executed", result: { notificationId: 42 }, completedAt: 4_000 })
		expect(store.completeRun(first!.run.id, "executed", { notificationId: 42 }, null, 5_000)).toEqual(completed)
		expect(() => store.completeRun(first!.run.id, "failed", null, "late failure", 5_000)).toThrow(
			"automation_run_already_completed",
		)
	})

	it("settles recommendations and audits preparation or confirmation approval before execution", () => {
		const recommendedRule = store.createRule(notificationRule(), 1_000)
		const recommended = store.beginRun(recommendedRule.id, "notification:recommended", {}, 2_000)!.run
		expect(recommended).toMatchObject({
			status: "recommended",
			completedAt: null,
			ruleName: "Messages from family",
			ruleRevision: 1,
		})
		store.updateRule(recommendedRule.id, { name: "Renamed later" }, 1, 2_050)
		const delivered = store.completeRun(recommended.id, "recommended", { notificationId: 7 }, null, 2_100)
		expect(delivered).toMatchObject({
			status: "recommended",
			completedAt: 2_100,
			ruleName: "Messages from family",
			ruleRevision: 1,
		})

		const preparedRule = store.createRule(
			{
				...notificationRule(),
				id: SECOND_RULE_ID,
				authority: "preparation",
			},
			3_000,
		)
		const prepared = store.beginRun(preparedRule.id, "notification:prepared", {}, 4_000)!.run
		expect(store.annotateRun(prepared.id, { preview: "Family message" })).toMatchObject({
			status: "prepared",
			result: { preview: "Family message" },
		})
		expect(store.listOpenRuns({ devicePubkey: DEVICE })).toHaveLength(1)
		const approved = store.approveRun(prepared.id, "user:user-1:web", 5_000)
		expect(approved).toMatchObject({
			status: "pending_execution",
			result: { preview: "Family message", approval: { by: "user:user-1:web", at: 5_000 } },
		})
		expect(() => store.approveRun(prepared.id, "user:user-1:web", 5_100)).toThrow("automation_run_not_approvable")
		expect(store.completeRun(prepared.id, "executed", { delivered: true }, null, 6_000)).toMatchObject({
			status: "executed",
			completedAt: 6_000,
			result: {
				preview: "Family message",
				approval: { by: "user:user-1:web", at: 5_000 },
				delivered: true,
			},
		})
	})

	it("archives and restores rules without erasing their authority or audit history", () => {
		const rule = store.createRule(notificationRule(), 1_000)
		const run = store.beginRun(rule.id, "notification:event:1", {}, 2_000)!.run
		const archived = store.archiveRule(rule.id, 1, 3_000)
		expect(archived).toMatchObject({ enabled: true, revision: 2, archivedAt: 3_000 })
		expect(store.beginRun(rule.id, "notification:event:2", {}, 4_000)).toBeNull()
		expect(store.listRules()).toEqual([])
		expect(store.listRules({ archived: true })).toHaveLength(1)
		expect(store.listRuns(rule.id)).toEqual([run])

		const restored = store.restoreRule(rule.id, 2, 5_000)
		expect(restored).toMatchObject({ enabled: true, revision: 3, archivedAt: null })
	})

	it("prunes completed audit rows using each rule retention while preserving pending confirmation", () => {
		const short = store.createRule({ ...notificationRule(), retentionDays: 1 }, 1_000)
		const long = store.createRule({ ...notificationRule(), id: SECOND_RULE_ID, retentionDays: 30 }, 1_000)
		const shortDone = store.beginRun(short.id, "short:done", {}, 2_000)!.run
		const longDone = store.beginRun(long.id, "long:done", {}, 2_000)!.run
		store.completeRun(shortDone.id, "recommended", null, null, 2_100)
		store.completeRun(longDone.id, "recommended", null, null, 2_100)
		store.updateRule(short.id, { authority: "confirmation" }, 1, 3_000)
		store.beginRun(short.id, "short:pending", {}, 4_000)

		expect(store.pruneRuns(2_000 + 2 * 86_400_000)).toBe(1)
		expect(store.listRuns(short.id).map((run) => run.triggerEventId)).toEqual(["short:pending"])
		expect(store.listRuns(long.id).map((run) => run.triggerEventId)).toEqual(["long:done"])
	})

	it("rejects malformed filters, impossible wall dates, and unknown fields", () => {
		expect(() =>
			store.createRule({
				id: RULE_ID,
				name: "Impossible",
				trigger: {
					kind: "time",
					at: { year: 2026, month: 2, day: 30, hour: 8, timeZone: "Europe/Athens" },
				},
				action: { kind: "record" },
				authority: "observation",
			}),
		).toThrow("automation_time_day_invalid")
		expect(() =>
			store.createRule({
				id: RULE_ID,
				name: "Skipped local time",
				trigger: {
					kind: "time",
					at: { year: 2026, month: 3, day: 29, hour: 3, minute: 30, timeZone: "Europe/Athens" },
				},
				action: { kind: "record" },
				authority: "observation",
			}),
		).toThrow("automation_time_invalid")
		expect(() =>
			store.createRule({
				...notificationRule(),
				trigger: { kind: "notification", event: "posted", packageNames: ["not a package"] },
			}),
		).toThrow("automation_notification_package_invalid")
		expect(() =>
			store.createRule({
				...notificationRule(),
				trigger: { kind: "health", event: "created", recordTypes: ["diagnosis"] },
			}),
		).toThrow("automation_health_record_type_invalid")
		expect(() =>
			store.createRule({
				...notificationRule(),
				trigger: { kind: "charging", state: "connected", secret: true } as never,
			}),
		).toThrow("automation_trigger_field_invalid")
	})
	it("retains approval details when a delayed review save annotates the same run", () => {
		store.createRule({ ...notificationRule(), authority: "confirmation" }, 1000)
		const begun = store.beginRun(RULE_ID, "review-race", {}, 2000)!
		store.approveRun(begun.run.id, "user:user-1:web", 2100)
		store.annotateRun(begun.run.id, { preview: { kind: "notify" }, reviewNotificationId: 1 })
		expect(store.getRun(begun.run.id)).toMatchObject({
			status: "pending_execution",
			result: { approval: { by: "user:user-1:web", at: 2100 }, reviewNotificationId: 1 },
		})
	})
})
