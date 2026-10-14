import { expect, it } from "vitest"
import { playbookRunVisibleToUser } from "./access"
it("preserves shared Clara visibility and caller/initiator ownership", () => {
	expect(playbookRunVisibleToUser({ runAsUserId: "clara", triggeringUserId: "ari" }, "dafni")).toBe(true)
	expect(playbookRunVisibleToUser({ runAsUserId: "ari", triggeringUserId: "ari" }, "ari")).toBe(true)
	expect(playbookRunVisibleToUser({ runAsUserId: "ari", triggeringUserId: "ari" }, "dafni")).toBe(false)
	expect(playbookRunVisibleToUser({ runAsUserId: "ari", triggeringUserId: "dafni" }, "dafni")).toBe(true)
})
