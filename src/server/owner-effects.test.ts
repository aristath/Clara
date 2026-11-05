import { afterEach, expect, it, vi } from "vitest"
import type { Cookies } from "$lib/server/http-kit"
const effects = vi.hoisted(() => ({ seed: vi.fn(), logout: vi.fn<(user: string, cookies: Cookies) => void>() }))
vi.mock("$lib/server/core/identity", () => ({ seedSoul: effects.seed }))
vi.mock("$lib/server/notifications/push", () => ({ removeBrowserPushOnLogout: effects.logout }))
vi.mock("$lib/server/mobile", () => ({
	mobileAccessState: () => ({ enabled: true, host: "paired.example", port: 44444 }),
}))
import { ownerEffect } from "./owner-effects"

afterEach(() => vi.restoreAllMocks())

it("preserves deferred identity initialization without holding login open", async () => {
	let complete!: () => void
	effects.seed.mockImplementationOnce((_user: string, deferred: () => void) => {
		deferred()
		return new Promise<void>((resolve) => {
			complete = resolve
		})
	})
	const response = await ownerEffect(
		new Request("http://private/_clara/effects", {
			method: "POST",
			body: JSON.stringify({ action: "seedSoul", userId: "user-1", args: { deferredOK: true } }),
		}),
	)
	expect(response.status).toBe(200)
	expect(await response.json()).toEqual({ value: null })
	expect(effects.seed).toHaveBeenCalledWith("user-1", expect.any(Function))
	complete()
})
it.each([false, true])("handles identity rejection after deferral: %s", async (deferredFirst) => {
	let reject!: (error: Error) => void
	effects.seed.mockImplementationOnce((_user: string, deferred: () => void) => {
		if (deferredFirst) deferred()
		return new Promise<void>((_resolve, fail) => {
			reject = fail
		})
	})
	const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
	const pending = ownerEffect(
		new Request("http://private/_clara/effects", {
			method: "POST",
			body: JSON.stringify({ action: "seedSoul", userId: "user-1", args: { deferredOK: true } }),
		}),
	)
	await vi.waitFor(() => expect(reject).toBeTypeOf("function"))
	if (deferredFirst) expect((await pending).status).toBe(200)
	reject(new Error("seed needs repair"))
	expect((await pending).status).toBe(200)
	await vi.waitFor(() => expect(warning).toHaveBeenCalledWith("SOUL initialization deferred:", "seed needs repair"))
})
it("keeps transport state and logout cleanup with their existing owner", async () => {
	const state = await ownerEffect(
		new Request("http://private/_clara/effects", {
			method: "POST",
			body: JSON.stringify({ action: "mobileState", userId: "user-2" }),
		}),
	)
	expect(await state.json()).toEqual({ value: { enabled: true, host: "paired.example", port: 44444 } })
	const logout = await ownerEffect(
		new Request("http://private/_clara/effects", {
			method: "POST",
			body: JSON.stringify({ action: "logoutPush", userId: "user-2", args: { cookie: "clara_auth=signed" } }),
		}),
	)
	expect(logout.status).toBe(200)
	expect(effects.logout).toHaveBeenCalledOnce()
	expect(effects.logout.mock.calls[0][0]).toBe("user-2")
	expect(effects.logout.mock.calls[0][1].get("clara_auth")).toBe("signed")
})
it("does not dispatch arbitrary actions", async () => {
	const response = await ownerEffect(
		new Request("http://private/_clara/effects", {
			method: "POST",
			body: JSON.stringify({ action: "constructor", userId: "user-1", args: {} }),
		}),
	)
	expect(response.status).toBe(404)
})
