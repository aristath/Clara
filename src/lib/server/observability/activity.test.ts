import { afterEach, beforeEach, expect, it, vi } from "vitest"
import {
	activityReplayState,
	activityVisibleToUser,
	emitActivity,
	emitTransientActivity,
	recentActivity,
	subscribeActivity,
} from "./activity"

let since = 0
const subscriptions: (() => Promise<void>)[] = []
beforeEach(() => {
	since = activityReplayState().last
})
afterEach(async () => {
	await Promise.all(subscriptions.splice(0).map((stop) => stop()))
})

it("returns native ordered envelopes with full event payloads and replays after a cursor", async () => {
	const first = await emitActivity({ type: "chat.started", runId: "r1" })
	const second = await emitActivity({ type: "llm.token", runId: "r1", channel: "content", text: "hello" })
	expect(first.seq).toBe(since + 1)
	expect(second.seq).toBe(first.seq + 1)
	expect(second.type).toBe("llm.token")
	expect(second.event).toMatchObject({ type: "llm.token", runId: "r1", channel: "content", text: "hello" })
	expect(typeof second.event.ts).toBe("string")
	expect(recentActivity(first.seq)).toEqual([second])
})

it("keeps profile-scoped activity private while retaining shared system events", async () => {
	const ari = await emitActivity({ type: "llm.token", userId: "user-1", text: "private" })
	const other = await emitActivity({ type: "llm.token", userId: "other", text: "other" })
	const system = await emitActivity({ type: "system.heartbeat" })
	expect(activityVisibleToUser(ari, "user-1")).toBe(true)
	expect(activityVisibleToUser(other, "user-1")).toBe(false)
	expect(activityVisibleToUser(system, "user-1")).toBe(true)
	expect(recentActivity(since).map((event) => event.type)).toEqual(["llm.token", "system.heartbeat"])
})

it("drains accepted callbacks before unsubscribe and ignores later events", async () => {
	const listener = vi.fn()
	const stop = subscribeActivity(listener)
	subscriptions.push(stop)
	await emitActivity({ type: "one" })
	await stop()
	await emitActivity({ type: "two" })
	expect(listener).toHaveBeenCalledTimes(1)
	expect(listener.mock.calls[0][0]).toMatchObject({ type: "one" })
})

it("delivers transient completion notices without retaining replay history", async () => {
	const listener = vi.fn()
	const stop = subscribeActivity(listener)
	subscriptions.push(stop)
	const event = await emitTransientActivity({ type: "media.creation.completed", userId: "user-1", assetIds: ["asset"] })
	expect(listener).toHaveBeenCalledWith(event)
	expect(recentActivity(since)).toEqual([])
})
