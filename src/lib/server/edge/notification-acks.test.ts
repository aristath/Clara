import { describe, it, expect, vi } from "vitest"
import { dispatchPipeWrite } from "./bridge"
import { getNotificationStore } from "../notifications/store"
import { runWithUserContext } from "../core/users"
describe("notification acknowledgment recovery", () => {
	it("retries temporary file failures with the same phone request ID and preserves successful replay", async () => {
		const user = "notification-ack-recovery",
			phone = "notification-phone-a"
		const queue = getNotificationStore(user)
		const id = runWithUserContext(user, () =>
			queue.enqueue({
				dedupeKey: "bridge-ack",
				kind: "chat",
				title: "Clara",
				body: "Message",
				destination: "CHAT",
			}),
		)
		const original = queue.files.records.write.bind(queue.files.records)
		const fail = vi.spyOn(queue.files.records, "write").mockImplementation((path, value, parse) => {
			if (path.startsWith("operations/")) throw new Error("temporary storage failure")
			return original(path, value, parse)
		})
		try {
			const first = await dispatchPipeWrite(
				user,
				"notification.ack",
				{ ids: [id] },
				"notification-ack-retry",
				phone,
			)
			expect(first).toMatchObject({ ok: false, retryable: true, error: "notification_storage_unavailable" })
			fail.mockRestore()
			const recovered = await dispatchPipeWrite(
				user,
				"notification.ack",
				{ ids: [id] },
				"notification-ack-retry",
				phone,
			)
			expect(recovered).toEqual({ ok: true, ref: { acknowledged: 1 } })
			expect(
				await dispatchPipeWrite(user, "notification.ack", { ids: [id] }, "notification-ack-retry", phone),
			).toEqual(recovered)
			expect(queue.pending(phone)).toEqual([])
			expect(queue.pending("notification-phone-b")).toHaveLength(1)
		} finally {
			fail.mockRestore()
		}
	})
})
