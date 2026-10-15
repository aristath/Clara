import { testAutomationStore } from "$lib/server/automations/test-support"
import { testAutomationStore as createAutomationStore } from "$lib/server/automations/test-support"
import Database from "better-sqlite3"
import { createHash } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
	activeAutomationLocalGrant,
	claimAutomationLocalExecution,
	isAutomationLocallyExecutable,
	recordAutomationLocalRun,
	releaseAutomationLocalExecution,
} from "./local-execution"
import { type AutomationRule, type AutomationStore } from "./store"

const RULE_ID = "10000000-0000-4000-8000-000000000001"
const RUN_ID = "20000000-0000-4000-8000-000000000001"
const EVENT_ID = "40000000-0000-4000-8000-000000000001"
const DEVICE = "phone-a"

describe("Android local automation grants", () => {
	let db: Database.Database
	let store: AutomationStore
	let rule: AutomationRule

	beforeEach(() => {
		db = new Database(":memory:")
		store = createAutomationStore(db)
		rule = store.createRule(
			{
				id: RULE_ID,
				name: "Charging reminder",
				devicePubkey: DEVICE,
				trigger: { kind: "charging", state: "connected" },
				action: { kind: "notify", title: "Charging", body: "Battery is connected" },
				authority: "execution",
				createdBy: "user:user-1:android",
			},
			1_000,
		)
	})

	afterEach(() => db.close())

	it("grants only an eligible current device rule and releases it idempotently", () => {
		expect(isAutomationLocallyExecutable(rule)).toBe(true)
		const grant = claimAutomationLocalExecution(
			{ id: RULE_ID, expected_revision: 1 },
			DEVICE,
			store,
			2_000,
			"30000000-0000-4000-8000-000000000001",
		)
		expect(grant).toMatchObject({
			id: "30000000-0000-4000-8000-000000000001",
			ruleId: RULE_ID,
			ruleRevision: 1,
			devicePubkey: DEVICE,
			issuedAt: 2_000,
		})
		expect(grant.ruleDigest).toMatch(/^[0-9a-f]{64}$/)
		expect(activeAutomationLocalGrant(testAutomationStore(db), rule)).toEqual(grant)

		expect(releaseAutomationLocalExecution({ id: RULE_ID, grant_id: grant.id }, DEVICE, store, 3_000)).toBe(true)
		expect(releaseAutomationLocalExecution({ id: RULE_ID, grant_id: grant.id }, DEVICE, store, 3_001)).toBe(false)
		expect(activeAutomationLocalGrant(testAutomationStore(db), rule)).toBeNull()
	})

	it("invalidates ownership on revision change but accepts an auditable offline result under the immutable grant", () => {
		const grant = claimAutomationLocalExecution(
			{ id: RULE_ID, expected_revision: 1 },
			DEVICE,
			store,
			2_000,
			"30000000-0000-4000-8000-000000000001",
		)
		rule = store.updateRule(RULE_ID, { name: "Changed on Core" }, 1, 2_500)
		expect(activeAutomationLocalGrant(testAutomationStore(db), rule)).toBeNull()

		const recorded = recordAutomationLocalRun(
			{
				grant_id: grant.id,
				run_id: RUN_ID,
				rule_id: RULE_ID,
				rule_revision: 1,
				trigger_event_id: EVENT_ID,
				trigger_kind: "charging",
				occurred_at: 2_200,
				trigger_payload: { state: "connected" },
				started_at: 2_201,
				completed_at: 2_202,
				status: "executed",
				result: { notificationId: 42 },
			},
			DEVICE,
			store,
			4_000,
		)
		expect(recorded.duplicate).toBe(false)
		const coreEventId = `phone:${createHash("sha256").update(DEVICE).digest("hex")}:${EVENT_ID}`
		expect(recorded.run).toMatchObject({
			id: RUN_ID,
			ruleId: RULE_ID,
			ruleName: "Charging reminder",
			ruleRevision: 1,
			triggerEventId: coreEventId,
			status: "executed",
			action: { kind: "notify", title: "Charging", body: "Battery is connected" },
		})
		expect(recorded.run.result).toMatchObject({
			notificationId: 42,
			localExecution: {
				grantId: grant.id,
				devicePubkey: DEVICE,
				reportedAt: 4_000,
			},
		})
		expect(
			recordAutomationLocalRun(
				{
					grant_id: grant.id,
					run_id: RUN_ID,
					rule_id: RULE_ID,
					rule_revision: 1,
					trigger_event_id: EVENT_ID,
					trigger_kind: "charging",
					occurred_at: 2_200,
					trigger_payload: { state: "connected" },
					started_at: 2_201,
					completed_at: 2_202,
					status: "executed",
					result: { notificationId: 42 },
				},
				DEVICE,
				store,
				4_001,
			).duplicate,
		).toBe(true)
	})

	it("accepts only deterministic Core-equivalent time, todo, and calendar occurrences", () => {
		const time = Date.UTC(2026, 7, 30, 9)
		const cases = [
			{
				ruleId: "11000000-0000-4000-8000-000000000001",
				grantId: "31000000-0000-4000-8000-000000000001",
				runId: "21000000-0000-4000-8000-000000000001",
				trigger: {
					kind: "time" as const,
					at: { year: 2026, month: 8, day: 30, hour: 9, minute: 0, timeZone: "UTC" },
				},
				occurredAt: time,
				eventId: `time:11000000-0000-4000-8000-000000000001:${time}`,
				payload: {
					source: "android_local_scheduler",
					scheduledFor: time,
					at: { year: 2026, month: 8, day: 30, hour: 9, minute: 0, timeZone: "UTC" },
				},
			},
			{
				ruleId: "11000000-0000-4000-8000-000000000002",
				grantId: "31000000-0000-4000-8000-000000000002",
				runId: "21000000-0000-4000-8000-000000000002",
				trigger: { kind: "todo" as const, event: "due" as const, minutesBefore: 15, todoId: 9 },
				occurredAt: time,
				eventId: `todo-due:11000000-0000-4000-8000-000000000002:9:${time + 900_000}:15`,
				payload: {
					event: "due",
					minutesBefore: 15,
					todoId: 9,
					dueFor: time + 900_000,
					scheduledFor: time,
				},
			},
			{
				ruleId: "11000000-0000-4000-8000-000000000003",
				grantId: "31000000-0000-4000-8000-000000000003",
				runId: "21000000-0000-4000-8000-000000000003",
				trigger: { kind: "calendar" as const, event: "starting" as const, minutesBefore: 30 },
				occurredAt: time,
				eventId: `calendar-start:11000000-0000-4000-8000-000000000003:12:${time + 1_800_000}:30`,
				payload: {
					event: "starting",
					minutesBefore: 30,
					eventId: 12,
					startsAt: time + 1_800_000,
					scheduledFor: time,
				},
			},
		]
		for (const item of cases) {
			const scheduled = store.createRule(
				{
					id: item.ruleId,
					name: `Local ${item.trigger.kind}`,
					devicePubkey: DEVICE,
					trigger: item.trigger,
					action: { kind: "notify", title: "Due", body: "Now" },
					authority: "execution",
				},
				1_000,
			)
			const grant = claimAutomationLocalExecution(
				{ id: scheduled.id, expected_revision: scheduled.revision },
				DEVICE,
				store,
				2_000,
				item.grantId,
			)
			const recorded = recordAutomationLocalRun(
				{
					grant_id: grant.id,
					run_id: item.runId,
					rule_id: scheduled.id,
					rule_revision: scheduled.revision,
					trigger_event_id: item.eventId,
					trigger_kind: item.trigger.kind,
					occurred_at: item.occurredAt,
					trigger_payload: item.payload,
					started_at: item.occurredAt,
					completed_at: item.occurredAt + 1,
					status: "executed",
				},
				DEVICE,
				store,
				item.occurredAt + 2,
			)
			expect(recorded.run.triggerEventId).toBe(item.eventId)
		}

		const timeGrant = cases[0]
		expect(() =>
			recordAutomationLocalRun(
				{
					grant_id: timeGrant.grantId,
					run_id: "21000000-0000-4000-8000-000000000004",
					rule_id: timeGrant.ruleId,
					rule_revision: 1,
					trigger_event_id: `time:${timeGrant.ruleId}:${time + 60_000}`,
					trigger_kind: "time",
					occurred_at: time + 60_000,
					trigger_payload: { ...timeGrant.payload, scheduledFor: time + 60_000 },
					started_at: time + 60_000,
					completed_at: time + 60_001,
					status: "executed",
				},
				DEVICE,
				store,
				time + 60_002,
			),
		).toThrow("automation_local_trigger_mismatch")
	})

	it("validates recurring local wall times across daylight-saving changes", () => {
		const occurrence = Date.UTC(2026, 2, 30, 6)
		const recurring = store.createRule(
			{
				id: "11000000-0000-4000-8000-000000000010",
				name: "Athens morning",
				devicePubkey: DEVICE,
				trigger: {
					kind: "time",
					at: { year: 2026, month: 3, day: 28, hour: 9, minute: 0, timeZone: "Europe/Athens" },
					recurrence: { "@type": "RecurrenceRule", frequency: "daily" },
				},
				action: { kind: "notify", title: "Morning", body: "Nine o'clock" },
				authority: "execution",
			},
			1_000,
		)
		const grant = claimAutomationLocalExecution(
			{ id: recurring.id, expected_revision: recurring.revision },
			DEVICE,
			store,
			2_000,
			"31000000-0000-4000-8000-000000000010",
		)
		const recorded = recordAutomationLocalRun(
			{
				grant_id: grant.id,
				run_id: "21000000-0000-4000-8000-000000000010",
				rule_id: recurring.id,
				rule_revision: recurring.revision,
				trigger_event_id: `time:${recurring.id}:${occurrence}`,
				trigger_kind: "time",
				occurred_at: occurrence,
				trigger_payload: {
					source: "android_local_scheduler",
					scheduledFor: occurrence,
					at: { year: 2026, month: 3, day: 30, hour: 9, minute: 0, timeZone: "Europe/Athens" },
				},
				started_at: occurrence,
				completed_at: occurrence + 1,
				status: "executed",
			},
			DEVICE,
			store,
			occurrence + 2,
		)
		expect(recorded.run.triggerEventId).toBe(`time:${recurring.id}:${occurrence}`)
	})

	it("refuses Core-reasoned, confirmation-gated, global, and unsafe phone actions", () => {
		const cases = [
			store.createRule(
				{
					name: "Ask",
					devicePubkey: DEVICE,
					trigger: { kind: "time", at: { year: 2026, month: 8, day: 30, timeZone: "UTC" } },
					action: { kind: "ask_clara", prompt: "Think" },
					authority: "preparation",
				},
				1_000,
			),
			store.createRule(
				{
					name: "Confirm",
					devicePubkey: DEVICE,
					trigger: { kind: "charging", state: "connected" },
					action: { kind: "notify", title: "A", body: "B" },
					authority: "confirmation",
				},
				1_000,
			),
			store.createRule(
				{
					name: "Global",
					trigger: { kind: "time", at: { year: 2026, month: 8, day: 30, timeZone: "UTC" } },
					action: { kind: "notify", title: "A", body: "B" },
					authority: "execution",
				},
				1_000,
			),
		]
		for (const candidate of cases) expect(isAutomationLocallyExecutable(candidate)).toBe(false)
		for (const commandKind of ["alarm_set", "timer_start"]) {
			expect(
				isAutomationLocallyExecutable({
					...rule,
					action: { kind: "phone_command", commandKind, payload: {} },
				}),
			).toBe(false)
		}

		expect(() =>
			claimAutomationLocalExecution({ id: cases[0].id, expected_revision: 1 }, DEVICE, store, 2_000),
		).toThrow("automation_local_execution_ineligible")
	})
})
