import { testAutomationStore as createAutomationStore } from "$lib/server/automations/test-support"
import { mkdirSync, rmSync } from "node:fs"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

const testPaths = vi.hoisted(() => ({
	root: `/tmp/clara-pipe-command-ack-${process.pid}`,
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

import { getUserStateHandle } from "$lib/server/core/user-db"
import { runWithUserContext } from "$lib/server/core/users"
import { evaluateAutomationEvent } from "$lib/server/automations/evaluator"
import {} from "$lib/server/automations/store"
import {
	pendingPhoneDeviceCommands,
	phoneDeviceCommandAudit,
	queuePhoneDeviceCommand,
} from "$lib/server/phone-device/commands"
import { dispatchPipeWrite } from "./bridge"

const USER = "pipe-command-ack"
const DEVICE = "authenticated-command-phone"

beforeAll(() => mkdirSync(testPaths.root, { recursive: true }))

afterAll(() => {
	getUserStateHandle(USER).db.close()
	rmSync(testPaths.root, { recursive: true, force: true })
})

describe("phone command receipt Pipe write", () => {
	it("acknowledges only the authenticated target and replays idempotently", async () => {
		const command = runWithUserContext(USER, () => {
			const handle = getUserStateHandle()
			const queued = queuePhoneDeviceCommand(
				DEVICE,
				{ kind: "flashlight_set", enabled: true },
				Date.now(),
				handle.db,
			)
			pendingPhoneDeviceCommands(DEVICE, Date.now(), handle.db)
			return queued
		})

		expect(
			await dispatchPipeWrite(USER, "phone.device.command.ack", { id: command.id }, "command-ack-no-device-1"),
		).toEqual({ ok: false, error: "device_identity_required" })
		expect(
			await dispatchPipeWrite(
				USER,
				"phone.device.command.ack",
				{ id: command.id },
				"command-ack-other-device-1",
				"other-phone",
			),
		).toEqual({ ok: true, ref: { acknowledged: false } })

		const accepted = await dispatchPipeWrite(
			USER,
			"phone.device.command.ack",
			{ id: command.id },
			"command-ack-target-device-1",
			DEVICE,
		)
		expect(accepted).toEqual({ ok: true, ref: { acknowledged: true } })
		expect(
			await dispatchPipeWrite(
				USER,
				"phone.device.command.ack",
				{ id: "not-the-original-command" },
				"command-ack-target-device-1",
				DEVICE,
			),
		).toEqual(accepted)

		const events = runWithUserContext(USER, () =>
			phoneDeviceCommandAudit(command.id, getUserStateHandle().db).map((row) => row.event),
		)
		expect(events).toEqual(["queued", "offered", "acknowledged"])
	})

	it("settles the linked automation in the same transaction as a terminal result", async () => {
		const pending = await runWithUserContext(USER, async () => {
			const store = createAutomationStore(getUserStateHandle().db)
			const rule = store.createRule({
				id: "83000000-0000-4000-8000-000000000001",
				name: "Pause media",
				devicePubkey: DEVICE,
				trigger: { kind: "clara", eventTypes: ["focus.started"] },
				action: { kind: "phone_command", request: { kind: "media_control", action: "pause" } },
				authority: "execution",
			})
			const result = await evaluateAutomationEvent(
				{
					id: "focus-started",
					kind: "clara",
					occurredAt: Date.now(),
					payload: { eventType: "focus.started" },
				},
				{
					store,
					notify: () => 1,
					createTodo: () => ({ id: 1 }),
					askClara: () => Promise.resolve("unused"),
				},
			)
			return { run: result.runs[0], store, rule }
		})
		const run = pending.run
		if (!run) throw new Error("expected automation run")
		const commandId = String(run.result?.commandId)

		expect(
			await dispatchPipeWrite(
				USER,
				"phone.device.command.result",
				{ id: commandId, status: "executed", message: "Paused" },
				"command-result-other-device-1",
				"other-phone",
			),
		).toEqual({ ok: true, ref: { completed: false } })
		expect(pending.store.getRun(run.id)?.status).toBe("pending_execution")

		const completed = await dispatchPipeWrite(
			USER,
			"phone.device.command.result",
			{ id: commandId, status: "executed", message: "Paused" },
			"command-result-target-device-1",
			DEVICE,
		)
		expect(completed).toEqual({
			ok: true,
			ref: { completed: true, automation_run_id: run.id, automation_run_status: "executed" },
		})
		expect(pending.store.getRun(run.id)).toMatchObject({
			status: "executed",
			result: { commandId, commandStatus: "executed", commandResult: { message: "Paused" } },
		})
	})
})
