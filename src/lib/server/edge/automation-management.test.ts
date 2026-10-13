import { mkdirSync, rmSync } from "node:fs"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

const testPaths = vi.hoisted(() => ({
	root: `/tmp/clara-pipe-automation-management-${process.pid}`,
}))

vi.mock("$lib/server/core/paths", () => ({
	CLARA_DIR: testPaths.root,
	SHARED_DIR: `${testPaths.root}/shared`,
	USERS_DIR: `${testPaths.root}/users`,
	CLARA_SCOPE_ID: "clara",
	GLOBAL_PLAYBOOK_USER_ID: "clara",
	SHARED_MEMORY_USER_ID: "clara",
	PLAYBOOKS_DIR: testPaths.root + "/playbooks",
}))

import { subscribeAutomationScheduleRefresh } from "$lib/server/automations/reschedule-signal"
import { createAutomationStore } from "$lib/server/automations/store"
import { getUserStateHandle } from "$lib/server/core/user-db"
import { runWithUserContext } from "$lib/server/core/users"
import { dispatchPipeWrite } from "./bridge"

const USER = "pipe-automation-management"
const DEVICE_A = "authenticated-automation-phone-a"
const DEVICE_B = "authenticated-automation-phone-b"
const DEVICE_RULE_ID = "91000000-0000-4000-8000-000000000001"
const GLOBAL_RULE_ID = "91000000-0000-4000-8000-000000000002"
const LOCAL_RULE_ID = "91000000-0000-4000-8000-000000000005"

beforeAll(() => mkdirSync(testPaths.root, { recursive: true }))

afterAll(() => {
	getUserStateHandle(USER).db.close()
	rmSync(testPaths.root, { recursive: true, force: true })
})

function deviceRulePayload(id = DEVICE_RULE_ID): Record<string, unknown> {
	return {
		id,
		name: "Notice charging",
		scope: "device",
		trigger: { kind: "charging", state: "connected" },
		action: { kind: "notify", title: "Charging", body: "The phone is charging" },
		authority: "confirmation",
		cooldown_ms: 60_000,
		retention_days: 30,
	}
}

function objectField(value: unknown, field: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field} must be an object`)
	const nested = (value as Record<string, unknown>)[field]
	if (!nested || typeof nested !== "object" || Array.isArray(nested)) throw new Error(`${field} must be an object`)
	return nested as Record<string, unknown>
}

describe("automation management Pipe writes", () => {
	it("requires a device, injects its scope and actor, and schedules each rule mutation", async () => {
		expect(
			await dispatchPipeWrite(
				USER,
				"automation.rule.create",
				deviceRulePayload(),
				"automation-create-without-device-1",
			),
		).toEqual({ ok: false, error: "device_identity_required" })

		const refresh = vi.fn()
		const unsubscribe = subscribeAutomationScheduleRefresh(refresh)
		const created = await dispatchPipeWrite(
			USER,
			"automation.rule.create",
			deviceRulePayload(),
			"automation-create-device-a-1",
			DEVICE_A,
		)
		await Promise.resolve()
		expect(created).toMatchObject({
			ok: true,
			ref: {
				rule: {
					id: DEVICE_RULE_ID,
					scope: "device",
					revision: 1,
				},
			},
		})
		expect(String(objectField(created.ref, "rule").created_by)).toMatch(
			/^user:pipe-automation-management:android:[0-9a-f]{16}$/,
		)
		expect(refresh).toHaveBeenCalledTimes(1)

		const updated = await dispatchPipeWrite(
			USER,
			"automation.rule.update",
			{ id: DEVICE_RULE_ID, expected_revision: 1, name: "Charging notice" },
			"automation-update-device-a-1",
			DEVICE_A,
		)
		await Promise.resolve()
		expect(updated).toMatchObject({
			ok: true,
			ref: { rule: { id: DEVICE_RULE_ID, name: "Charging notice", scope: "device", revision: 2 } },
		})
		expect(refresh).toHaveBeenCalledTimes(2)

		const archived = await dispatchPipeWrite(
			USER,
			"automation.rule.archive",
			{ id: DEVICE_RULE_ID, expected_revision: 2 },
			"automation-archive-device-a-1",
			DEVICE_A,
		)
		await Promise.resolve()
		expect(archived).toMatchObject({
			ok: true,
			ref: { rule: { id: DEVICE_RULE_ID, revision: 3 } },
		})
		expect(typeof objectField(archived.ref, "rule").archived_at).toBe("number")
		expect(refresh).toHaveBeenCalledTimes(3)

		const restored = await dispatchPipeWrite(
			USER,
			"automation.rule.restore",
			{ id: DEVICE_RULE_ID, expected_revision: 3 },
			"automation-restore-device-a-1",
			DEVICE_A,
		)
		await Promise.resolve()
		expect(restored).toMatchObject({
			ok: true,
			ref: { rule: { id: DEVICE_RULE_ID, revision: 4, archived_at: null } },
		})
		expect(refresh).toHaveBeenCalledTimes(4)
		unsubscribe()

		const stored = runWithUserContext(USER, () =>
			createAutomationStore(getUserStateHandle().db).getRule(DEVICE_RULE_ID),
		)
		if (!stored) throw new Error("expected stored automation rule")
		expect(stored.devicePubkey).toBe(DEVICE_A)
		expect(stored.createdBy).toContain(":android:")
	})

	it("supports explicit global Core rules but rejects global phone capabilities and spoofed authority fields", async () => {
		const global = await dispatchPipeWrite(
			USER,
			"automation.rule.create",
			{
				id: GLOBAL_RULE_ID,
				name: "Daily review",
				scope: "global",
				trigger: {
					kind: "time",
					at: { year: 2026, month: 9, day: 1, hour: 18, timeZone: "Europe/Athens" },
				},
				action: { kind: "notify", title: "Review", body: "Review today" },
				authority: "confirmation",
			},
			"automation-create-global-a-1",
			DEVICE_A,
		)
		expect(global).toMatchObject({ ok: true, ref: { rule: { id: GLOBAL_RULE_ID, scope: "global" } } })

		const globalPhoneRule = await dispatchPipeWrite(
			USER,
			"automation.rule.create",
			{ ...deviceRulePayload("91000000-0000-4000-8000-000000000003"), scope: "global" },
			"automation-create-global-phone-a-1",
			DEVICE_A,
		)
		expect(globalPhoneRule).toEqual({ ok: false, error: "automation_device_required", retryable: false })

		const spoofed = await dispatchPipeWrite(
			USER,
			"automation.rule.create",
			{ ...deviceRulePayload("91000000-0000-4000-8000-000000000004"), device_pubkey: DEVICE_B },
			"automation-create-spoofed-device-a-1",
			DEVICE_A,
		)
		expect(spoofed).toEqual({ ok: false, error: "automation_payload_field_invalid", retryable: false })
	})

	it("claims one safe local owner and records its offline execution through authenticated Pipe writes", async () => {
		const created = await dispatchPipeWrite(
			USER,
			"automation.rule.create",
			{
				...deviceRulePayload(LOCAL_RULE_ID),
				name: "Local charging notice",
				authority: "execution",
			},
			"automation-local-create-a-1",
			DEVICE_A,
		)
		expect(created).toMatchObject({ ok: true, ref: { rule: { id: LOCAL_RULE_ID, revision: 1 } } })

		const claimed = await dispatchPipeWrite(
			USER,
			"automation.local.claim",
			{ id: LOCAL_RULE_ID, expected_revision: 1 },
			"automation-local-claim-a-1",
			DEVICE_A,
		)
		expect(claimed).toMatchObject({
			ok: true,
			ref: { rule_id: LOCAL_RULE_ID, rule_revision: 1 },
		})
		const grantId = String(claimed.ref!.grant_id)
		expect(grantId).toMatch(/^[0-9a-f-]{36}$/)

		expect(
			await dispatchPipeWrite(
				USER,
				"automation.local.run",
				{
					grant_id: grantId,
					run_id: "93000000-0000-4000-8000-000000000001",
					rule_id: LOCAL_RULE_ID,
					rule_revision: 1,
					trigger_event_id: "94000000-0000-4000-8000-000000000001",
					trigger_kind: "charging",
					occurred_at: 20_000,
					trigger_payload: { state: "connected" },
					started_at: 20_001,
					completed_at: 20_002,
					status: "executed",
					result: { notificationId: 42 },
				},
				"automation-local-run-a-1",
				DEVICE_A,
			),
		).toMatchObject({
			ok: true,
			ref: { run_id: "93000000-0000-4000-8000-000000000001", status: "executed", duplicate: false },
		})

		expect(
			await dispatchPipeWrite(
				USER,
				"automation.local.release",
				{ id: LOCAL_RULE_ID, grant_id: grantId },
				"automation-local-release-a-1",
				DEVICE_A,
			),
		).toEqual({ ok: true, ref: { released: true } })
	})

	it("prevents stale changes and hides another phone's rule from every mutation", async () => {
		expect(
			await dispatchPipeWrite(
				USER,
				"automation.rule.update",
				{ id: DEVICE_RULE_ID, expected_revision: 3, name: "Stale overwrite" },
				"automation-update-stale-a-1",
				DEVICE_A,
			),
		).toEqual({ ok: false, error: "automation_revision_conflict", retryable: false })

		for (const [op, payload, key] of [
			[
				"automation.rule.update",
				{ id: DEVICE_RULE_ID, expected_revision: 4, name: "Stolen" },
				"automation-update-device-b-1",
			],
			["automation.rule.archive", { id: DEVICE_RULE_ID, expected_revision: 4 }, "automation-archive-device-b-1"],
			["automation.rule.restore", { id: DEVICE_RULE_ID, expected_revision: 4 }, "automation-restore-device-b-1"],
		] as const) {
			expect(await dispatchPipeWrite(USER, op, payload, key, DEVICE_B)).toEqual({
				ok: false,
				error: "automation_not_found",
				retryable: false,
			})
		}
	})

	it("approves, denies, and cancels only runs visible to the authenticated phone", async () => {
		const runs = runWithUserContext(USER, () => {
			const store = createAutomationStore(getUserStateHandle().db)
			const ids = [
				"92000000-0000-4000-8000-000000000001",
				"92000000-0000-4000-8000-000000000002",
				"92000000-0000-4000-8000-000000000003",
			]
			return ids.map((id, index) => {
				const rule = store.createRule({
					id,
					name: `Decision ${index}`,
					devicePubkey: DEVICE_A,
					trigger: { kind: "charging", state: "connected" },
					action: { kind: "notify", title: "Decision", body: `Run ${index}` },
					authority: index === 2 ? "confirmation" : "preparation",
				})
				return store.beginRun(rule.id, `decision-event-${index}`, { state: "connected" })?.run
			})
		})
		const [approvedRun, deniedRun, cancelledRun] = runs
		if (!approvedRun || !deniedRun || !cancelledRun) throw new Error("expected open automation runs")

		expect(
			await dispatchPipeWrite(
				USER,
				"automation.run.approve",
				{ id: approvedRun.id },
				"automation-approve-device-b-1",
				DEVICE_B,
			),
		).toEqual({ ok: false, error: "automation_run_not_found", retryable: false })

		const approved = await dispatchPipeWrite(
			USER,
			"automation.run.approve",
			{ id: approvedRun.id },
			"automation-approve-device-a-1",
			DEVICE_A,
		)
		expect(approved).toMatchObject({
			ok: true,
			ref: {
				run: {
					id: approvedRun.id,
					status: "executed",
				},
			},
		})
		const approvedResult = objectField(objectField(approved.ref, "run").result, "approval")
		expect(String(approvedResult.by)).toMatch(/:android:[0-9a-f]{16}$/)

		const denied = await dispatchPipeWrite(
			USER,
			"automation.run.deny",
			{ id: deniedRun.id },
			"automation-deny-device-a-1",
			DEVICE_A,
		)
		expect(denied).toMatchObject({ ok: true, ref: { run: { id: deniedRun.id, status: "denied" } } })

		const cancelled = await dispatchPipeWrite(
			USER,
			"automation.run.cancel",
			{ id: cancelledRun.id },
			"automation-cancel-device-a-1",
			DEVICE_A,
		)
		expect(cancelled).toMatchObject({ ok: true, ref: { run: { id: cancelledRun.id, status: "cancelled" } } })
	})
})
