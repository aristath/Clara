import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { AutonomyScheduleStore, restMinutes } from "./schedule.test-support"

let directory: string
let store: AutonomyScheduleStore
const generic = { kind: "generic" as const, userId: "clara" }
const userOne = { kind: "user" as const, userId: "user-1" }
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "autonomy-rest-"))
	store = new AutonomyScheduleStore((userId) => join(directory, userId))
})
afterEach(() => rmSync(directory, { recursive: true, force: true }))
describe("durable autonomy rest choices", () => {
	it.each([15, 120, 240])("uses a configured %s-minute minimum instead of a fixed two hours", (minutes) => {
		store.begin(generic, "cycle", 1000)
		store.request(generic, "cycle", "rest", 0)
		expect(store.complete(generic, minutes * 60000, 2000).nextWakeAt).toBe(2000 + minutes * 60000)
	})
	it.each([0, 5, 60])("keeps the two-hour cooldown after completion despite a %s-minute rest", (minutes) => {
		const interval = 2 * 60 * 60 * 1000
		store.begin(generic, "cycle", 1000)
		store.request(generic, "cycle", "rest", minutes)
		const finished = 30 * 60 * 1000
		expect(store.complete(generic, interval, finished).nextWakeAt).toBe(finished + interval)
	})
	it("extends existing deadlines from their completion time and preserves longer rests on reopening", () => {
		const interval = 2 * 60 * 60 * 1000
		const garden = { ...generic, topic: "garden.md" }
		const world = { ...generic, topic: "world.md" }
		store.begin(garden, "garden", 1000)
		store.request(garden, "garden", "rest", 0)
		store.complete(garden, 600000, 2000)
		store.begin(world, "world", 1000)
		store.request(world, "world", "rest", 180)
		store.complete(world, 600000, 3000)
		store = new AutonomyScheduleStore((userId) => join(directory, userId))
		expect(store.ensure(garden, interval, 10000).nextWakeAt).toBe(2000 + interval)
		expect(store.ensure(world, interval, 10000).nextWakeAt).toBe(3000 + 180 * 60000)
		expect(store.ensure(garden, interval, 20000).nextWakeAt).toBe(2000 + interval)
	})
	it.each([
		[undefined, 5],
		[null, 5],
		["", 5],
		["nonsense", 5],
		[Infinity, 5],
		[NaN, 5],
		["30", 30],
		[0, 0],
		[480, 480],
		[-3, 0],
		[900, 480],
		[0.5, 0.5],
	])("normalizes %s to %s minutes", (input, expected) => {
		expect(restMinutes(input)).toBe(expected)
	})
	it("anchors rest to completion, keeps the last saved request, and does not replay an older invocation", () => {
		store.begin(generic, "cycle", 1000)
		store.request(generic, "cycle", "first", 480)
		store.request(generic, "cycle", "last", 30)
		store.request(generic, "cycle", "first", 480)
		expect(store.read(generic)?.nextWakeAt).toBeNull()
		const result = store.complete(generic, 300000, 120000)
		expect(result.nextWakeAt).toBe(120000 + 30 * 60000)
		expect(result.lastRestMinutes).toBe(30)
		store.begin(generic, "next-cycle", result.nextWakeAt!)
		expect(store.complete(generic, 300000, result.nextWakeAt! + 50).nextWakeAt).toBe(
			result.nextWakeAt! + 50 + 300000,
		)
	})
	it("isolates sessions and preserves both pending choices and deadlines across store restarts", () => {
		store.ensure(userOne, 10000, 1000)
		store.begin(generic, "cycle", 1000)
		store.request(generic, "cycle", "rest", 480)
		store = new AutonomyScheduleStore((userId) => join(directory, userId))
		expect(store.read(generic)?.cycle?.requests.at(-1)?.minutes).toBe(480)
		store.complete(generic, 10000, 5000)
		store = new AutonomyScheduleStore((userId) => join(directory, userId))
		expect(store.read(generic)?.nextWakeAt).toBe(5000 + 8 * 3600000)
		expect(store.read(userOne)?.nextWakeAt).toBe(11000)
	})
	it("does not erase a damaged record or the last successful choice after a failed write", () => {
		store.begin(generic, "cycle", 1000)
		store.request(generic, "cycle", "rest", 30)
		expect(() => store.request(generic, "wrong-cycle", "oops", 0)).toThrow()
		expect(store.read(generic)?.cycle?.requests).toHaveLength(1)
		const path = join(directory, "clara/autonomy/generic.json")
		writeFileSync(path, '{"broken":true}')
		expect(() => store.ensure(generic, 5000, 2000)).toThrow()
		expect(readFileSync(path, "utf8")).toBe('{"broken":true}')
	})
})

it("persists separate topic rests across reopening the schedule store", () => {
	const topicDirectory = (userId: string) => join(directory, userId)
	const schedules = new AutonomyScheduleStore(topicDirectory)
	const garden = { kind: "generic" as const, userId: "clara", topic: "garden.md" }
	const news = { ...garden, topic: "news.md" }
	expect(schedules.ensure(garden, 300000, 1000).nextWakeAt).toBe(1000)
	expect(schedules.ensure(news, 300000, 1000).nextWakeAt).toBe(1000)
	schedules.begin(garden, "garden-run", 1000)
	schedules.request(garden, "garden-run", "rest-garden", 20)
	schedules.complete(garden, 300000, 2000)
	schedules.begin(news, "news-run", 1000)
	schedules.request(news, "news-run", "rest-news", 120)
	schedules.complete(news, 300000, 3000)
	const reopened = new AutonomyScheduleStore(topicDirectory)
	expect(reopened.read(garden)?.nextWakeAt).toBe(2000 + 20 * 60000)
	expect(reopened.read(news)?.nextWakeAt).toBe(3000 + 120 * 60000)
	expect(reopened.read({ kind: "generic", userId: "clara" })).toBeNull()
})
