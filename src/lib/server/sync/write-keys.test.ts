import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createUserStateDb } from "$lib/server/core/user-db"
import { checkWriteKey, pipeWriteKey, recordWriteAck } from "./write-keys"

describe("pipe write idempotency", () => {
	let handle: ReturnType<typeof createUserStateDb>

	beforeEach(() => {
		handle = createUserStateDb(":memory:")
	})

	afterEach(() => {
		handle.db.close()
	})

	it("replays notification acknowledgements only within the issuing device", () => {
		const phoneA = pipeWriteKey("notification.ack", "notification-ack-17", "phone-a")
		const phoneB = pipeWriteKey("notification.ack", "notification-ack-17", "phone-b")

		expect(checkWriteKey(phoneA, handle)).toEqual({ seen: false })
		recordWriteAck(phoneA, { ok: true, ref: { acknowledged: 1 } }, handle)
		expect(checkWriteKey(phoneA, handle)).toEqual({
			seen: true,
			ack: { ok: true, ref: { acknowledged: 1 } },
		})
		expect(checkWriteKey(phoneB, handle)).toEqual({ seen: false })
	})

	it("scopes observed automation event batches to their authenticated device", () => {
		const phoneA = pipeWriteKey("automation.event.batch", "automation-event-17", "phone-a")
		const phoneB = pipeWriteKey("automation.event.batch", "automation-event-17", "phone-b")

		expect(phoneA).not.toBe(phoneB)
		expect(checkWriteKey(phoneA, handle)).toEqual({ seen: false })
		recordWriteAck(phoneA, { ok: true, ref: { accepted: 1, duplicates: 0 } }, handle)
		expect(checkWriteKey(phoneB, handle)).toEqual({ seen: false })
	})

	it("scopes phone command receipt acknowledgements to their authenticated device", () => {
		expect(pipeWriteKey("phone.device.command.ack", "command-ack-0001", "phone-a")).not.toBe(
			pipeWriteKey("phone.device.command.ack", "command-ack-0001", "phone-b"),
		)
		expect(pipeWriteKey("phone.device.command.result", "command-result-0001", "phone-a")).not.toBe(
			pipeWriteKey("phone.device.command.result", "command-result-0001", "phone-b"),
		)
	})

	it("scopes automation management writes to their authenticated device", () => {
		expect(pipeWriteKey("automation.rule.create", "automation-create-1", "phone-a")).not.toBe(
			pipeWriteKey("automation.rule.create", "automation-create-1", "phone-b"),
		)
		expect(pipeWriteKey("automation.run.approve", "automation-approve-1", "phone-a")).not.toBe(
			pipeWriteKey("automation.run.approve", "automation-approve-1", "phone-b"),
		)
	})

	it("retains the legacy namespace for other operations and unauthenticated writes", () => {
		expect(pipeWriteKey("chat.send", "chat-request-1234", "phone-a")).toBe("chat-request-1234")
		expect(pipeWriteKey("notification.ack", "notification-ack-17", undefined)).toBe("notification-ack-17")
	})
})
