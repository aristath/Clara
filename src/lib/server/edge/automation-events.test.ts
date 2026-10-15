import { getAutomationStore } from "$lib/server/automations/store"
import { mkdirSync, rmSync } from "node:fs"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

const testPaths = vi.hoisted(() => ({
	root: `/tmp/clara-pipe-automation-${process.pid}`,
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

import { pendingAutomationEvents } from "$lib/server/automations/event-outbox"
import { getUserStateHandle } from "$lib/server/core/user-db"
import { runWithUserContext } from "$lib/server/core/users"
import { dispatchPipeWrite } from "./bridge"

const USER = "pipe-automation"
const DEVICE = "authenticated-phone-key"
const EVENT_ID = "71000000-0000-4000-8000-000000000001"

function payload(): Record<string, unknown> {
	return {
		schema_version: 1,
		events: [
			{
				id: EVENT_ID,
				kind: "charging",
				occurred_at: 10_000,
				observed_at: 10_001,
				payload: { state: "connected", batteryPercent: 42 },
				retention_days: 14,
			},
		],
	}
}

beforeAll(() => mkdirSync(testPaths.root, { recursive: true }))

afterAll(() => {
	getUserStateHandle(USER).db.close()
	rmSync(testPaths.root, { recursive: true, force: true })
})

describe("automation event Pipe write", () => {
	it("requires authenticated device identity and injects it into a durable event", async () => {
		const missingDevice = await dispatchPipeWrite(
			USER,
			"automation.event.batch",
			payload(),
			"automation-event-no-device-1",
		)
		expect(missingDevice).toEqual({ ok: false, error: "device_identity_required" })

		const accepted = await dispatchPipeWrite(
			USER,
			"automation.event.batch",
			payload(),
			"automation-event-device-1",
			DEVICE,
		)
		expect(accepted).toEqual({ ok: true, ref: { accepted: 1, duplicates: 0 } })
		const stored = runWithUserContext(USER, () => pendingAutomationEvents(getAutomationStore(), Date.now() + 1_000))
		expect(stored).toHaveLength(1)
		expect(stored[0]?.event).toMatchObject({
			kind: "charging",
			devicePubkey: DEVICE,
			observation: { sourceEventId: EVENT_ID, source: "android.battery_receiver" },
		})

		const replay = await dispatchPipeWrite(
			USER,
			"automation.event.batch",
			{ completely: "different" },
			"automation-event-device-1",
			DEVICE,
		)
		expect(replay).toEqual(accepted)
		expect(
			runWithUserContext(USER, () => pendingAutomationEvents(getAutomationStore(), Date.now() + 1_000)),
		).toHaveLength(1)

		const otherDevice = await dispatchPipeWrite(
			USER,
			"automation.event.batch",
			payload(),
			"automation-event-device-1",
			"authenticated-phone-key-b",
		)
		expect(otherDevice).toEqual({ ok: true, ref: { accepted: 1, duplicates: 0 } })
		expect(
			runWithUserContext(USER, () => pendingAutomationEvents(getAutomationStore(), Date.now() + 1_000)),
		).toHaveLength(2)

		const purged = await dispatchPipeWrite(
			USER,
			"phone.context.purge",
			{ scope: "device_state" },
			"automation-event-purge-1",
			DEVICE,
		)
		expect(purged).toMatchObject({ ok: true, ref: { observations: 0, automationEvents: 1 } })
		expect(
			runWithUserContext(USER, () => pendingAutomationEvents(getAutomationStore(), Date.now() + 1_000)),
		).toHaveLength(1)
	})
})
