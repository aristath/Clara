import { describe, expect, it, beforeEach } from "vitest"
import { recentActivity, activityReplayState } from "$lib/server/observability/activity"
import { POST } from "./route"

let since = 0
beforeEach(() => {
	since = activityReplayState().last
})

describe("activity test endpoint", () => {
	it("emits bounded debug activity events", async () => {
		const res = await POST({
			request: new Request("http://localhost/api/activity/test", {
				method: "POST",
				body: JSON.stringify({ type: "llm.token", channel: "content", count: 3 }),
			}),
		} as unknown as Parameters<typeof POST>[0])

		expect(await res.json()).toMatchObject({ ok: true, emitted: 3 })
		expect(recentActivity(since).map((event) => event.type)).toEqual(["llm.token", "llm.token", "llm.token"])
		expect(recentActivity(since)[0].event).toMatchObject({ debug: true, channel: "content" })
	})

	it("rejects invalid count values", async () => {
		await expect(
			POST({
				request: new Request("http://localhost/api/activity/test", {
					method: "POST",
					body: JSON.stringify({ count: "many" }),
				}),
			} as unknown as Parameters<typeof POST>[0]),
		).rejects.toMatchObject({ status: 400 })
		expect(recentActivity(since)).toHaveLength(0)
	})

	it("keeps debug event fields authoritative", async () => {
		await POST({
			request: new Request("http://localhost/api/activity/test", {
				method: "POST",
				body: JSON.stringify({ scope: "external", runId: "wrong", type: "llm.token" }),
			}),
		} as unknown as Parameters<typeof POST>[0])

		expect(recentActivity(since)[0].event).toMatchObject({
			scope: "debug",
			runId: "debug-activity",
			debug: true,
		})
	})
})
