import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { DEFAULT_ACTIVITY_HEARTBEAT_MS } from "@clara/shared"
import {
	activityReplayState,
	activityVisibleToUser,
	configureActivityHeartbeat,
	emitActivity,
	emitTransientActivity,
	heartbeatEvent,
	recentActivity,
	startActivityHeartbeat,
	stopActivityHeartbeat,
	subscribeActivity,
} from "./activity"

let since = 0
const subscriptions: (() => Promise<void>)[] = []
beforeEach(() => {
	stopActivityHeartbeat()
	configureActivityHeartbeat(DEFAULT_ACTIVITY_HEARTBEAT_MS)
	since = activityReplayState().last
})
afterEach(async () => {
	stopActivityHeartbeat()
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

it("builds lightweight heartbeat payloads", () => {
	expect(heartbeatEvent(1234)).toMatchObject({
		type: "system.heartbeat",
		scope: "system",
		status: "ok",
		now: 1234,
		heartbeatMs: 1500,
	})
	const memory = heartbeatEvent().memory as Record<string, unknown>
	expect(typeof memory.rss).toBe("number")
	expect(typeof memory.heapUsed).toBe("number")
})

it("starts heartbeat once and emits startup activity", async () => {
	startActivityHeartbeat()
	startActivityHeartbeat()
	await expect
		.poll(() => recentActivity(since).map((event) => event.type))
		.toEqual(["system.started", "system.heartbeat"])
})

it("uses the configured heartbeat interval before startup", async () => {
	startActivityHeartbeat(1750)
	await expect.poll(() => recentActivity(since).length).toBe(2)
	expect(recentActivity(since)[0].event.heartbeatMs).toBe(1750)
	expect(heartbeatEvent().heartbeatMs).toBe(1750)
})

it("publishes a heartbeat when the running interval changes", async () => {
	startActivityHeartbeat()
	configureActivityHeartbeat(2200)
	await expect
		.poll(() => recentActivity(since).map((event) => event.type))
		.toEqual(["system.started", "system.heartbeat", "system.heartbeat"])
	expect(recentActivity(since)[2].event.heartbeatMs).toBe(2200)
})
