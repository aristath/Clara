import { expect, it } from "vitest"
import { recordContextDiagnostic } from "./context-diagnostics"
import { recentActivity } from "../observability/activity"
import { currentUserId } from "../core/users"
it("keeps scoped bounded diagnostic metadata in the transient activity stream", async () => {
	recordContextDiagnostic("chat.context.recovery", { reason: "x".repeat(2000), messageId: 42 })
	await expect.poll(() => recentActivity().at(-1)?.type).toBe("chat.context.recovery")
	const event = recentActivity().at(-1)!
	expect(event.type).toBe("chat.context.recovery")
	expect(event.event).toMatchObject({ userId: currentUserId(), reason: "x".repeat(1000), messageId: 42 })
})
