import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { Database as DatabaseType } from "better-sqlite3"
import { createUserStateDb } from "$lib/server/core/user-db"
import {
	cancelPhoneDeviceCommandsForDevice,
	completePhoneDeviceCommand,
	phoneDeviceCommandAudit,
	phoneDeviceCommandStatus,
} from "$lib/server/phone-device/commands"
import { cancelAutomationRun, evaluateAutomationEvent } from "./evaluator"
import { reconcileAutomationPhoneCommandRuns, settleAutomationRunForPhoneCommand } from "./phone-command-runs"
import { createAutomationStore, type AutomationRun, type AutomationStore } from "./store"

const DEVICE = "automation-command-phone"
const RULE_ID = "82000000-0000-4000-8000-000000000001"

let db: DatabaseType
let store: AutomationStore
let now: number

async function startRun(): Promise<AutomationRun> {
	store.createRule(
		{
			id: RULE_ID,
			name: "Turn on the flashlight",
			devicePubkey: DEVICE,
			trigger: { kind: "clara", eventTypes: ["arrived.home"] },
			action: { kind: "phone_command", request: { kind: "flashlight_set", enabled: true } },
			authority: "execution",
		},
		1_000,
	)
	const evaluated = await evaluateAutomationEvent(
		{
			id: "arrived-home-event",
			kind: "clara",
			occurredAt: 1_500,
			payload: { eventType: "arrived.home" },
		},
		{
			store,
			now: () => now,
			notify: () => 1,
			createTodo: () => ({ id: 1 }),
			askClara: () => Promise.resolve("unused"),
		},
	)
	const run = evaluated.runs[0]
	if (!run) throw new Error("expected automation run")
	return run
}

describe("automation phone command settlement", () => {
	beforeEach(() => {
		db = createUserStateDb(":memory:").db
		store = createAutomationStore(db)
		now = 2_000
	})

	afterEach(() => db.close())

	it("queues atomically and settles an authenticated terminal result exactly once", async () => {
		const pending = await startRun()
		const commandId = String(pending.result?.commandId)
		expect(pending).toMatchObject({
			status: "pending_execution",
			result: { commandId, delivery: "phone_device_command" },
		})
		expect(phoneDeviceCommandStatus(commandId, db, now)).toMatchObject({
			automation_run_id: pending.id,
			status: "pending_execution",
			confirmation_policy: "preauthorized",
		})

		expect(
			completePhoneDeviceCommand(
				{ id: commandId, status: "executed", message: "Flashlight enabled" },
				DEVICE,
				2_100,
				db,
			),
		).toBe(true)
		const settled = settleAutomationRunForPhoneCommand(commandId, store, db)
		expect(settled).toMatchObject({
			status: "executed",
			completedAt: 2_100,
			result: {
				commandId,
				commandStatus: "executed",
				commandResult: { message: "Flashlight enabled" },
			},
		})
		expect(settleAutomationRunForPhoneCommand(commandId, store, db)).toEqual(settled)
	})

	it("rolls back the device command if the run cannot record its command link", async () => {
		store.createRule(
			{
				id: RULE_ID,
				name: "Transactional phone action",
				devicePubkey: DEVICE,
				trigger: { kind: "clara", eventTypes: ["transaction.test"] },
				action: { kind: "phone_command", request: { kind: "flashlight_set", enabled: true } },
				authority: "execution",
			},
			1_000,
		)
		store.annotateRun = () => {
			throw new Error("run annotation unavailable")
		}
		const result = await evaluateAutomationEvent(
			{
				id: "transaction-test-event",
				kind: "clara",
				occurredAt: 1_500,
				payload: { eventType: "transaction.test" },
			},
			{ store, now: () => now, notify: () => 1 },
		)

		expect(result.runs[0]).toMatchObject({ status: "failed", error: "run annotation unavailable" })
		expect(db.prepare(`SELECT COUNT(*) FROM phone_device_commands`).pluck().get()).toBe(0)
		expect(db.prepare(`SELECT COUNT(*) FROM phone_device_command_audit`).pluck().get()).toBe(0)
	})

	it("expires an unreceived command and fails its run through periodic reconciliation", async () => {
		const pending = await startRun()
		const commandId = String(pending.result?.commandId)
		const command = phoneDeviceCommandStatus(commandId, db, now)
		const expiresAt = Number(command?.expires_at)

		expect(reconcileAutomationPhoneCommandRuns(expiresAt, store, db)).toEqual({ expired: 1, settled: 1 })
		expect(store.getRun(pending.id)).toMatchObject({
			status: "failed",
			completedAt: expiresAt,
			error: "phone_command_expired",
			result: { commandId, commandStatus: "expired" },
		})
		expect(phoneDeviceCommandAudit(commandId, db).map((row) => row.event)).toEqual(["queued", "expired"])
		expect(reconcileAutomationPhoneCommandRuns(expiresAt + 1, store, db)).toEqual({ expired: 0, settled: 0 })
	})

	it("settles device-revocation cancellation without executing the action", async () => {
		const pending = await startRun()
		const commandId = String(pending.result?.commandId)

		expect(cancelPhoneDeviceCommandsForDevice(DEVICE, "device_revoke:user-1", 2_100, db)).toBe(1)
		expect(reconcileAutomationPhoneCommandRuns(2_101, store, db)).toEqual({ expired: 0, settled: 1 })
		expect(store.getRun(pending.id)).toMatchObject({
			status: "cancelled",
			completedAt: 2_100,
			result: { commandId, commandStatus: "cancelled" },
		})
	})

	it("cancels the linked command and run together on explicit user cancellation", async () => {
		const pending = await startRun()
		const commandId = String(pending.result?.commandId)

		const cancelled = cancelAutomationRun(pending.id, "user:user-1:web", {
			store,
			now: () => 2_100,
		})
		expect(cancelled).toMatchObject({ status: "cancelled", completedAt: 2_100 })
		expect(phoneDeviceCommandStatus(commandId, db, 2_101)).toMatchObject({
			status: "cancelled",
			completed_at: 2_100,
			completed_by: "user:user-1:web",
		})
		expect(phoneDeviceCommandAudit(commandId, db).map((row) => row.event)).toEqual(["queued", "cancelled"])
	})
})
