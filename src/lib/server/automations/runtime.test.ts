import { restartTestCoreOwner } from "../../../server/test-core-owner"
import { expect, it, vi } from "vitest"
import { testAutomationStore } from "./test-support"
import { testTodoStore } from "../todos/test-support"
import { createEventStore } from "../events/store"
import { executeAutomation } from "./execution"
import { automationQueryAsync } from "./engine"
import { enqueueAutomationEvent, pendingAutomationEvents } from "./event-outbox"
import { getAutomationStore } from "./store"
import { currentUserId } from "../core/users"
import { randomUUID } from "node:crypto"
import { renameSync, existsSync, rmSync, readFileSync, realpathSync } from "node:fs"
import { dirname, join } from "node:path"
import { closeAutomationFiles } from "./files"

it("discovers a newly configured user before acknowledging a shared event", async () => {
	const alice = testAutomationStore(),
		todos = testTodoStore(),
		calendar = createEventStore(":memory:")
	await alice.createRule({
		id: "11111111-1111-4111-8111-111111111111",
		name: "Ready",
		trigger: { kind: "clara", eventTypes: ["chat.finished"] },
		action: { kind: "notify", title: "Ready", body: "Ready" },
		authority: "execution",
	})
	enqueueAutomationEvent(alice, {
		id: "ready",
		kind: "clara",
		occurredAt: Date.now(),
		payload: { eventType: "chat.finished" },
	})
	const notices: { user: string; title: string }[] = []
	const runtime = executeAutomation<void>(
		"executionRuntime",
		{ todosDirectory: todos.root, eventsDirectory: calendar.files.root, eventHandle: calendar.files.handle },
		{
			store: alice,
			now: Date.now,
			notify: (input) => {
				notices.push({ user: currentUserId(), title: input.title ?? "" })
				return notices.length
			},
			createTodo: () => ({ id: 1 }),
			askClara: () => Promise.resolve("unused"),
		},
	)
	let bob: ReturnType<typeof getAutomationStore> | undefined
	try {
		await vi.waitFor(() => expect(notices).toContainEqual({ user: alice.userId, title: "Ready" }))
		bob = getAutomationStore(`new-bob-${randomUUID()}`)
		await bob.createRule({
			id: "22222222-2222-4222-8222-222222222222",
			name: "New user",
			trigger: { kind: "todo", event: "created" },
			action: { kind: "notify", title: "New user", body: "Observed" },
			authority: "execution",
		})
		await todos.createItem({ title: "After new user" })
		await automationQueryAsync({ op: "executionWake" })
		await vi.waitFor(() => expect(notices).toContainEqual({ user: bob!.userId, title: "New user" }))
		await vi.waitFor(() => expect(todos.outbox.pending()).toEqual([]))
	} finally {
		await automationQueryAsync({ op: "executionRuntimeStop" })
		await runtime
		calendar.close()
		if (bob) {
			closeAutomationFiles(bob.files.root)
			rmSync(dirname(bob.files.root), { recursive: true, force: true })
		}
	}
})

it("keeps shared events pending for an unavailable user while healthy work continues", async () => {
	const alice = testAutomationStore(),
		bob = getAutomationStore(`storage-bob-${randomUUID()}`),
		todos = testTodoStore(),
		calendar = createEventStore(":memory:")
	const ruleId = "11111111-1111-4111-8111-111111111111"
	for (const store of [alice, bob])
		await store.createRule({
			id: ruleId,
			name: "Shared",
			trigger: { kind: "todo", event: "created" },
			action: { kind: "notify", title: "Shared", body: "Created" },
			authority: "execution",
		})
	await alice.createRule({
		id: "22222222-2222-4222-8222-222222222222",
		name: "Healthy",
		trigger: { kind: "clara", eventTypes: ["chat.finished"] },
		action: { kind: "notify", title: "Healthy", body: "Continue" },
		authority: "execution",
	})
	await todos.createItem({ title: "Shared event" })
	const offline = bob.files.root + "-offline"
	renameSync(bob.files.root, offline)
	let restored = false
	const notices: { user: string; title: string }[] = []
	const running = executeAutomation<void>(
		"executionRuntime",
		{ todosDirectory: todos.root, eventsDirectory: calendar.files.root, eventHandle: calendar.files.handle },
		{
			store: alice,
			now: Date.now,
			notify: (input) => {
				notices.push({ user: currentUserId(), title: input.title ?? "" })
				return notices.length
			},
			createTodo: () => ({ id: 1 }),
			askClara: () => Promise.resolve("unused"),
		},
	)
	try {
		await vi.waitFor(() => expect(notices).toContainEqual({ user: alice.userId, title: "Shared" }))
		expect(existsSync(bob.files.root)).toBe(false)
		expect(todos.outbox.pending()).toHaveLength(1)
		const owner = JSON.parse(readFileSync(join(alice.files.root, "writer.json"), "utf8")) as { pid: number }
		expect(realpathSync(`/proc/${owner.pid}/exe`)).toBe(realpathSync(".bin/core-test-owner"))
		await restartTestCoreOwner()
		const event = {
			id: "healthy-during-outage",
			kind: "clara" as const,
			occurredAt: Date.now(),
			payload: { eventType: "chat.finished" },
		}
		await vi.waitFor(() => enqueueAutomationEvent(alice, event), { timeout: 6000 })
		await automationQueryAsync({ op: "executionWake" })
		await vi.waitFor(() => expect(notices).toContainEqual({ user: alice.userId, title: "Healthy" }), {
			timeout: 6000,
		})
		expect(existsSync(bob.files.root)).toBe(false)
		renameSync(offline, bob.files.root)
		restored = true
		await vi.waitFor(() => expect(todos.outbox.pending()).toEqual([]), { timeout: 6000 })
		expect(notices.filter((notice) => notice.title === "Shared")).toEqual([
			{ user: alice.userId, title: "Shared" },
			{ user: bob.userId, title: "Shared" },
		])
	} finally {
		if (!restored) renameSync(offline, bob.files.root)
		await automationQueryAsync({ op: "executionRuntimeStop" })
		await running
		calendar.close()
		closeAutomationFiles(bob.files.root)
		rmSync(dirname(bob.files.root), { recursive: true, force: true })
	}
}, 15000)

it("dispatches through the native runtime and drains an accepted Core action before stopping", async () => {
	const store = testAutomationStore(),
		todos = testTodoStore(),
		calendar = createEventStore(":memory:")
	await store.createRule({
		id: "11111111-1111-4111-8111-111111111111",
		name: "Runtime",
		trigger: { kind: "clara", eventTypes: ["chat.finished"] },
		action: { kind: "notify", title: "Done", body: "Hello" },
		authority: "execution",
	})
	enqueueAutomationEvent(store, {
		id: "runtime-event",
		kind: "clara",
		occurredAt: Date.now(),
		payload: { eventType: "chat.finished" },
	})
	let enter!: () => void, release!: () => void
	const entered = new Promise<void>((resolve) => {
			enter = resolve
		}),
		held = new Promise<void>((resolve) => {
			release = resolve
		})
	const notify = vi.fn(async () => {
		enter()
		await held
		return 41
	})
	const running = executeAutomation<void>(
		"executionRuntime",
		{ todosDirectory: todos.root, eventsDirectory: calendar.files.root, eventHandle: calendar.files.handle },
		{
			store,
			now: Date.now,
			notify,
			createTodo: () => {
				throw new Error("Unexpected todo")
			},
			askClara: () => {
				throw new Error("Unexpected model call")
			},
		},
	)
	try {
		await entered
		let stopped = false
		const stopping = automationQueryAsync({ op: "executionRuntimeStop" }).then(() => {
			stopped = true
		})
		await new Promise((resolve) => setImmediate(resolve))
		expect(stopped).toBe(false)
		release()
		await stopping
		await running
		expect(notify).toHaveBeenCalledOnce()
		expect(store.listRuns("11111111-1111-4111-8111-111111111111")[0].status).toBe("executed")
		expect(pendingAutomationEvents(store)).toEqual([])
	} finally {
		release()
		await automationQueryAsync({ op: "executionRuntimeStop" })
		await running
		calendar.close()
	}
})

it.each(["todo", "calendar"] as const)("dispatches and acknowledges the native %s owner's outbox", async (kind) => {
	const store = testAutomationStore(),
		todos = testTodoStore(),
		calendar = createEventStore(":memory:")
	await store.createRule({
		id: "11111111-1111-4111-8111-111111111111",
		name: "Owner",
		trigger: kind === "todo" ? { kind, event: "created" } : { kind, event: "created" },
		action: { kind: "notify", title: "Created", body: "Owner event" },
		authority: "execution",
	})
	if (kind === "todo") await todos.createItem({ title: "Todo" })
	else await calendar.createItem({ title: "Meeting", at: { year: 2026, month: 11, day: 5 } })
	const notify = vi.fn(() => 41)
	const running = executeAutomation<void>(
		"executionRuntime",
		{ todosDirectory: todos.root, eventsDirectory: calendar.files.root, eventHandle: calendar.files.handle },
		{
			store,
			now: Date.now,
			notify,
			askClara: () => {
				throw new Error("Unexpected model")
			},
			createTodo: () => {
				throw new Error("Unexpected todo action")
			},
		},
	)
	try {
		await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce())
	} finally {
		await automationQueryAsync({ op: "executionRuntimeStop" })
		await running
		try {
			expect((kind === "todo" ? todos.outbox : calendar.outbox).pending()).toEqual([])
		} finally {
			calendar.close()
		}
	}
})

it("fires the nearest native timer once despite repeated rescheduling", async () => {
	const store = testAutomationStore(),
		todos = testTodoStore(),
		calendar = createEventStore(":memory:")
	const epoch = Date.now() + 500,
		at = new Date(epoch)
	const ruleId = "11111111-1111-4111-8111-111111111111"
	await store.createRule({
		id: ruleId,
		name: "Timer",
		trigger: {
			kind: "time",
			at: {
				year: at.getUTCFullYear(),
				month: at.getUTCMonth() + 1,
				day: at.getUTCDate(),
				hour: at.getUTCHours(),
				minute: at.getUTCMinutes(),
				second: at.getUTCSeconds(),
				millisecond: at.getUTCMilliseconds(),
				timeZone: "UTC",
			},
		},
		action: { kind: "notify", title: "Timer", body: "Due" },
		authority: "execution",
	})
	const notify = vi.fn(() => 41)
	const running = executeAutomation<void>(
		"executionRuntime",
		{ todosDirectory: todos.root, eventsDirectory: calendar.files.root, eventHandle: calendar.files.handle },
		{
			store,
			now: Date.now,
			notify,
			askClara: () => {
				throw new Error("Unexpected model")
			},
			createTodo: () => {
				throw new Error("Unexpected todo")
			},
		},
	)
	try {
		await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce(), { timeout: 10_000 })
		expect(Date.now()).toBeGreaterThanOrEqual(epoch)
		for (let i = 0; i < 5; i++) await automationQueryAsync({ op: "executionWake", schedule: true })
		await vi.waitFor(() =>
			expect(store.listRuns(ruleId)).toMatchObject([
				{ triggerEventId: `time:${ruleId}:${epoch}`, status: "executed" },
			]),
		)
	} finally {
		await automationQueryAsync({ op: "executionRuntimeStop" })
		await running
		calendar.close()
	}
	expect(notify).toHaveBeenCalledOnce()
}, 15_000)

it("continues another event source while an automation model request is still running", async () => {
	const store = testAutomationStore(),
		todos = testTodoStore(),
		calendar = createEventStore(":memory:")
	await store.createRule({
		id: "11111111-1111-4111-8111-111111111111",
		name: "Ask",
		trigger: { kind: "clara", eventTypes: ["chat.finished"] },
		action: { kind: "ask_clara", prompt: "Explain" },
		authority: "execution",
	})
	await store.createRule({
		id: "22222222-2222-4222-8222-222222222222",
		name: "Todo",
		trigger: { kind: "todo", event: "created" },
		action: { kind: "notify", title: "Todo done", body: "A new todo" },
		authority: "execution",
	})
	enqueueAutomationEvent(store, {
		id: "held-model",
		kind: "clara",
		occurredAt: Date.now(),
		payload: { eventType: "chat.finished" },
	})
	let enter!: () => void, release!: (value: string) => void
	const entered = new Promise<void>((resolve) => {
			enter = resolve
		}),
		answer = new Promise<string>((resolve) => {
			release = resolve
		})
	const notices: string[] = []
	const askClara = vi.fn(() => {
		enter()
		return answer
	})
	const running = executeAutomation<void>(
		"executionRuntime",
		{ todosDirectory: todos.root, eventsDirectory: calendar.files.root, eventHandle: calendar.files.handle },
		{
			store,
			now: Date.now,
			notify: (input) => {
				notices.push(input.title ?? "")
				return notices.length
			},
			askClara,
			createTodo: () => {
				throw new Error("Unexpected todo action")
			},
		},
	)
	try {
		await entered
		await todos.createItem({ title: "New todo" })
		await automationQueryAsync({ op: "executionWake" })
		await vi.waitFor(() => expect(notices).toContain("Todo done"))
		expect(askClara).toHaveBeenCalledOnce()
	} finally {
		release("An answer")
		await automationQueryAsync({ op: "executionRuntimeStop" })
		await running
		calendar.close()
	}
})
