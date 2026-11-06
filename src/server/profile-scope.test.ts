import { beforeEach, expect, it, vi } from "vitest"
import { EXPECTED_USER_HEADER } from "@clara/shared"
const create = vi.hoisted(() => vi.fn())
vi.mock("$lib/server/playbooks/definitions", async (original) => ({
	...(await original<typeof import("$lib/server/playbooks/definitions")>()),
	createPlaybook: create,
}))
import { createApp } from "./app"
beforeEach(() => create.mockReset())
// The public Go host owns authenticated profile admission. A browser must never
// bypass it by claiming an expected user on the private execution host.
it.each(["user-1", "user-2", undefined])("rejects direct execution requests with claimed scope %s", async (expected) => {
	const response = await createApp().request("http://test/api/playbooks", {
		method: "POST",
		headers: { "Content-Type": "application/json", ...(expected ? { [EXPECTED_USER_HEADER]: expected } : {}) },
		body: JSON.stringify({ name: "Fixture" }),
	})
	expect(response.status).toBe(403)
	expect(create).not.toHaveBeenCalled()
})
