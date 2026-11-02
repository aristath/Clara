import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { beforeEach, afterEach, expect, it, vi } from "vitest"
import { AutonomyScheduleStore } from "./schedule"
import { AutonomyScheduler, type ScheduledScope } from "./scheduler"

let directory: string
let store: AutonomyScheduleStore
let scheduler: AutonomyScheduler
const generic: ScheduledScope = { kind: "generic", userId: "clara", intervalMs: 1000 }
const userOne: ScheduledScope = { kind: "user", userId: "user-1", intervalMs: 1000 }
beforeEach(() => {
	vi.useFakeTimers()
	vi.setSystemTime(100000)
	directory = mkdtempSync(join(tmpdir(), "autonomy-scheduler-"))
	store = new AutonomyScheduleStore((userId) => join(directory, userId))
})
afterEach(async () => {
	await scheduler?.stop()
	vi.useRealTimers()
	rmSync(directory, { recursive: true, force: true })
})

it("honors each lane's minimum interval at zero rest and fairly yields to other due sessions", async () => {
	const calls: string[] = []
	let busy = false
	scheduler = new AutonomyScheduler({
		store,
		scopes: () => Promise.resolve([generic, userOne]),
		busy: () => busy,
		completed: () => Date.now(),
		run: async (scope) => {
			calls.push(scope.userId)
			store.begin(scope, "run" + calls.length, Date.now())
			store.request(scope, "run" + calls.length, "rest", 0)
			await Promise.resolve()
			if (calls.length === 3) busy = true
			return { ran: true }
		},
	})
	scheduler.start()
	await vi.advanceTimersByTimeAsync(1000)
	await vi.advanceTimersByTimeAsync(5)
	expect(calls).toEqual(["clara", "user-1"])
	expect(store.read(generic)?.nextWakeAt).toBe(store.read(generic)!.completedAt! + generic.intervalMs)
	await vi.advanceTimersByTimeAsync(1000)
	expect(calls).toEqual(["clara", "user-1", "clara"])
})

it("runs another due topic during a lane's two-hour cooldown without restarting either lane early", async () => {
	const interval = 2 * 60 * 60 * 1000
	const garden = { ...generic, topic: "garden.md", intervalMs: interval }
	const world = { ...garden, topic: "world.md" }
	const calls: string[] = []
	scheduler = new AutonomyScheduler({
		store,
		scopes: () => Promise.resolve([garden, world]),
		busy: () => false,
		completed: () => Date.now(),
		run: (scope) => {
			calls.push(scope.topic!)
			const runId = `run-${calls.length}`
			store.begin(scope, runId, Date.now())
			store.request(scope, runId, "rest", 0)
			return Promise.resolve({ ran: true })
		},
	})
	scheduler.start()
	await vi.advanceTimersByTimeAsync(10)
	expect(calls).toEqual(["garden.md", "world.md"])
	await vi.advanceTimersByTimeAsync(interval - 11)
	expect(calls).toEqual(["garden.md", "world.md"])
	await vi.advanceTimersByTimeAsync(20)
	expect(calls).toEqual(["garden.md", "world.md", "garden.md", "world.md"])
})

it("preserves a due wake through foreground work without accumulating ticks", async () => {
	let busy = true
	const run = vi.fn((scope: ScheduledScope) => {
		store.begin(scope, "run", Date.now())
		return Promise.resolve({ ran: true })
	})
	scheduler = new AutonomyScheduler({
		store,
		scopes: () => Promise.resolve([generic]),
		busy: () => busy,
		completed: () => Date.now(),
		run,
	})
	scheduler.start()
	await vi.advanceTimersByTimeAsync(60000)
	expect(run).not.toHaveBeenCalled()
	expect(store.read(generic)?.nextWakeAt).toBe(101000)
	busy = false
	await vi.advanceTimersByTimeAsync(1000)
	expect(run).toHaveBeenCalledOnce()
	expect(store.read(generic)?.nextWakeAt).toBe(Date.now() + 1000)
})

it("recovers a cycle with unfinished jobs before scheduling rest from the actual completion time", async () => {
	store.begin(generic, "old-run", 90000)
	store.request(generic, "old-run", "rest", 30)
	let finished: number | null = null
	const run = vi.fn(() => Promise.resolve({ ran: false }))
	scheduler = new AutonomyScheduler({
		store,
		scopes: () => Promise.resolve([generic]),
		busy: () => false,
		completed: () => finished,
		run,
	})
	scheduler.start()
	await vi.advanceTimersByTimeAsync(10000)
	expect(run).not.toHaveBeenCalled()
	expect(store.read(generic)?.nextWakeAt).toBeNull()
	finished = Date.now()
	await vi.advanceTimersByTimeAsync(1000)
	expect(store.read(generic)?.nextWakeAt).toBe(finished + 30 * 60000)
	await scheduler.stop()
	store = new AutonomyScheduleStore((userId) => join(directory, userId))
	scheduler = new AutonomyScheduler({
		store,
		scopes: () => Promise.resolve([generic]),
		busy: () => false,
		completed: () => finished,
		run,
	})
	scheduler.start()
	await vi.advanceTimersByTimeAsync(10000)
	expect(run).not.toHaveBeenCalled()
})

it("resumes an overdue wake once and does not replay the missed intervals", async () => {
	store.ensure(generic, 1000, 1)
	const run = vi.fn((scope: ScheduledScope) => {
		store.begin(scope, "run", Date.now())
		return Promise.resolve({ ran: true })
	})
	scheduler = new AutonomyScheduler({
		store,
		scopes: () => Promise.resolve([generic]),
		busy: () => false,
		completed: () => Date.now(),
		run,
	})
	scheduler.start()
	await vi.advanceTimersByTimeAsync(0)
	expect(run).toHaveBeenCalledOnce()
	expect(store.read(generic)?.nextWakeAt).toBe(101000)
})

it("retains a disabled session's deadline and avoids spinning when no user context is eligible", async () => {
	store.ensure(generic, 1000, 90000)
	let enabled = false
	const run = vi.fn(() => Promise.resolve({ ran: false }))
	scheduler = new AutonomyScheduler({
		store,
		scopes: () => Promise.resolve(enabled ? [generic] : []),
		busy: () => false,
		completed: () => Date.now(),
		run,
	})
	scheduler.start()
	await vi.advanceTimersByTimeAsync(10000)
	expect(run).not.toHaveBeenCalled()
	expect(store.read(generic)?.nextWakeAt).toBe(91000)
	enabled = true
	scheduler.reload()
	await vi.advanceTimersByTimeAsync(0)
	expect(run).toHaveBeenCalledOnce()
	expect(store.read(generic)?.nextWakeAt).toBe(Date.now() + 1000)
})

it("continues other due sessions after one profile fails", async () => {
	const userTwo = { ...userOne, userId: "user-2" }
	store.ensure(userOne, 1000, 90000)
	store.ensure(userTwo, 1000, 90000)
	const calls: string[] = []
	const error = vi.spyOn(console, "error").mockImplementation(() => undefined)
	scheduler = new AutonomyScheduler({
		store,
		scopes: () => Promise.resolve([userOne, userTwo]),
		busy: () => false,
		completed: () => Date.now(),
		run: (scope) => {
			calls.push(scope.userId)
			if (scope.userId === "user-1") return Promise.reject(new Error("user-1 failed"))
			store.begin(scope, "user-2-run", Date.now())
			return Promise.resolve({ ran: true })
		},
	})
	try {
		scheduler.start()
		await vi.advanceTimersByTimeAsync(5)
		expect(calls).toEqual(["user-1", "user-2"])
	} finally {
		error.mockRestore()
	}
})

it("does not scan live activity for scopes whose wake is still in the future", async () => {
	const busy = vi.fn(() => false)
	scheduler = new AutonomyScheduler({
		store,
		scopes: () => Promise.resolve([generic, ari]),
		busy,
		completed: () => null,
		run: () => Promise.resolve({ ran: false }),
	})
	scheduler.start()
	await vi.advanceTimersByTimeAsync(0)
	expect(busy).not.toHaveBeenCalled()
	await vi.advanceTimersByTimeAsync(1000)
	expect(busy).toHaveBeenCalled()
})
it("waits for the busy retry interval when foreground work arrives during preparation", async () => {
	let busy = false
	const run = vi.fn(() => {
		busy = true
		return Promise.resolve({ ran: false })
	})
	scheduler = new AutonomyScheduler({
		store,
		scopes: () => Promise.resolve([generic]),
		busy: () => busy,
		completed: () => null,
		run,
	})
	scheduler.start()
	await vi.advanceTimersByTimeAsync(1000)
	const observe = vi.spyOn(store, "observe")
	await vi.advanceTimersByTimeAsync(999)
	expect(observe).not.toHaveBeenCalled()
	await vi.advanceTimersByTimeAsync(1)
	expect(observe).toHaveBeenCalledOnce()
	expect(run).toHaveBeenCalledOnce()
})
