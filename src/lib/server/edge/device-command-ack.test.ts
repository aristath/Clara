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
	GLOBAL_TASK_USER_ID: "clara",
	SHARED_MEMORY_USER_ID: "clara",
}))

import { getSessionsHandle } from "$lib/server/core/user-db"
import { runWithUserContext } from "$lib/server/core/users"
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
	getSessionsHandle(USER).db.close()
	rmSync(testPaths.root, { recursive: true, force: true })
})

describe("phone command receipt Pipe write", () => {
	it("acknowledges only the authenticated target and replays idempotently", async () => {
		const command = runWithUserContext(USER, () => {
			const handle = getSessionsHandle()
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
			phoneDeviceCommandAudit(command.id, getSessionsHandle().db).map((row) => row.event),
		)
		expect(events).toEqual(["queued", "offered", "acknowledged"])
	})
})
