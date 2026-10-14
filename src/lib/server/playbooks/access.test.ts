import { expect, it } from "vitest"
import { playbookRunVisibleToUser } from "./access"
it("preserves shared Clara visibility and caller/initiator ownership", () => {
	expect(playbookRunVisibleToUser({ runAsUserId: "clara", triggeringUserId: "user-1" }, "user-2")).toBe(true)
	expect(playbookRunVisibleToUser({ runAsUserId: "user-1", triggeringUserId: "user-1" }, "user-1")).toBe(true)
	expect(playbookRunVisibleToUser({ runAsUserId: "user-1", triggeringUserId: "user-1" }, "user-2")).toBe(false)
	expect(playbookRunVisibleToUser({ runAsUserId: "user-1", triggeringUserId: "user-2" }, "user-2")).toBe(true)
})
