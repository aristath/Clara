import { restartTestCoreOwner } from "../../../server/test-core-owner"
import { expect, it, vi } from "vitest"
import * as engine from "./engine"
import { GoTransportError } from "../core/go-engine"
import { testAutomationStore } from "./test-support"
import { evaluateAutomationEvent, cancelAutomationRun, resolveDependencies } from "./evaluator"
import { executeAutomation } from "./execution"
import { AutomationStorageError, PendingAutomationSave } from "./files"
import { readFileSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { testTodoStore } from "../todos/test-support"
import { createEventStore } from "../events/store"
import { __setTodoHandleForTests } from "../todos/store"
import * as todoEngine from "../todos/engine"

it.each([false, true])(
	"retains cancellation across owner replacement when the commit reply is lost (saved: %s)",
	async (saved) => {
		const store = testAutomationStore(),
			ruleId = "11111111-1111-4111-8111-111111111111"
		await store.createRule({
			id: ruleId,
			name: "Cancel",
			trigger: { kind: "clara", eventTypes: ["chat.finished"] },
			action: { kind: "notify", title: "Never", body: "Cancelled" },
			authority: "execution",
		})
		const event = {
			id: "cancel-replacement",
			kind: "clara" as const,
			occurredAt: 1000,
			payload: { eventType: "chat.finished" },
		}
		const begun = store.beginRun(ruleId, event.id, event.payload, 1000)!
		const original = engine.automationQuery
		let lost = false
		const spy = vi.spyOn(engine, "automationQuery").mockImplementation((request, settled) => {
			if (!lost && request.op === "filesCommitPrepared") {
				lost = true
				if (saved) original(request, settled)
				throw new GoTransportError("Lost cancellation reply")
			}
			return original(request, settled)
		})
		let pending: PendingAutomationSave | undefined
		try {
			try {
				cancelAutomationRun(begun.run.id, "user-1", { store, now: () => 2000 })
			} catch (error) {
				pending = error as PendingAutomationSave
			}
			expect(pending).toBeInstanceOf(PendingAutomationSave)
			const owner = JSON.parse(readFileSync(join(store.files.root, "writer.json"), "utf8")) as { pid: number }
			expect(realpathSync(`/proc/${owner.pid}/exe`)).toBe(realpathSync(".bin/core-test-owner"))
			await restartTestCoreOwner()
			await vi.waitFor(() => pending!.retry(), { timeout: 6000 })
			const notify = vi.fn(() => 41)
			expect((await evaluateAutomationEvent(event, { store, notify })).runs[0]).toMatchObject({
				status: "cancelled",
				completedAt: 2000,
				result: { cancellation: { by: "user-1", at: 2000 } },
			})
			expect(notify).not.toHaveBeenCalled()
		} finally {
			spy.mockRestore()
		}
	},
	10000,
)

it("finds an accepted todo after its creation reply is lost", async () => {
	const todos = testTodoStore(),
		store = testAutomationStore(),
		original = todoEngine.todoQueryAsync
	__setTodoHandleForTests(todos)
	let creates = 0
	const spy = vi.spyOn(todoEngine, "todoQueryAsync").mockImplementation(async (request) => {
		const value = await original(request)
		if (request.op === "automation-create" && ++creates === 1)
			throw new GoTransportError("Lost accepted todo reply")
		return value
	})
	try {
		const input = { title: "Created once", metadata: { automationRunId: "11111111-1111-4111-8111-111111111111" } }
		const item = await resolveDependencies({ store }).createTodo(input, {})
		expect(creates).toBe(2)
		expect(todos.queryItems({ archived: "all" }).map(({ id }) => id)).toEqual([item.id])
	} finally {
		spy.mockRestore()
		__setTodoHandleForTests(null)
	}
})

it("waits for a complete todo inventory before deciding an accepted creation needs replay", async () => {
	const todos = testTodoStore(),
		store = testAutomationStore(),
		runId = "11111111-1111-4111-8111-111111111111"
	const existing = await todos.createItem({ title: "Created once", metadata: { automationRunId: runId } })
	const path = join(todos.root, "active", `${existing.id}.json`),
		bytes = readFileSync(path)
	writeFileSync(path, "temporarily unreadable")
	__setTodoHandleForTests(todos)
	const create = vi.spyOn(todos, "createItem")
	const pending = resolveDependencies({ store }).createTodo(
		{ title: "Must not duplicate", metadata: { automationRunId: runId } },
		{},
	)
	try {
		await new Promise((resolve) => setImmediate(resolve))
		expect(create).not.toHaveBeenCalled()
		writeFileSync(path, bytes)
		expect(await pending).toEqual({ id: existing.id })
		expect(create).not.toHaveBeenCalled()
	} finally {
		writeFileSync(path, bytes)
		await pending
		create.mockRestore()
		__setTodoHandleForTests(null)
	}
})

it("recovers background dispatch without replaying a foreground model callback still held by Core", async () => {
	const store = testAutomationStore(),
		todos = testTodoStore(),
		calendar = createEventStore(":memory:"),
		stopping = new AbortController()
	// Establish the disposable store before injecting a crash into dispatch.
	// Otherwise the kill can interrupt its unrelated first-use initialization.
	todos.queryItems()

	await store.createRule({
		id: "11111111-1111-4111-8111-111111111111",
		name: "Ask",
		trigger: { kind: "clara", eventTypes: ["chat.finished"] },
		action: { kind: "ask_clara", prompt: "Explain" },
		authority: "execution",
	})
	await store.createRule({
		id: "22222222-2222-4222-8222-222222222222",
		name: "Healthy",
		trigger: { kind: "todo", event: "created" },
		action: { kind: "notify", title: "Healthy", body: "Continue" },
		authority: "execution",
	})
	let enter!: () => void, release!: (answer: string) => void
	const entered = new Promise<void>((resolve) => {
			enter = resolve
		}),
		answer = new Promise<string>((resolve) => {
			release = resolve
		})
	const askClara = vi.fn(() => {
			enter()
			return answer
		}),
		notices: string[] = []
	const deps = {
		store,
		now: Date.now,
		askClara,
		notify: (input: { title?: string }) => {
			notices.push(input.title ?? "")
			return notices.length
		},
		createTodo: () => ({ id: 1 }),
	}
	const runtime = executeAutomation<void>(
		"executionRuntime",
		{ todosDirectory: todos.root, eventsDirectory: calendar.files.root, eventHandle: calendar.files.handle },
		deps,
		undefined,
		stopping.signal,
	)
	const foreground = evaluateAutomationEvent(
		{ id: "held-foreground", kind: "clara", occurredAt: Date.now(), payload: { eventType: "chat.finished" } },
		deps,
	)
	try {
		await entered
		const owner = JSON.parse(readFileSync(join(store.files.root, "writer.json"), "utf8")) as { pid: number }
		expect(realpathSync(`/proc/${owner.pid}/exe`)).toBe(realpathSync(".bin/core-test-owner"))
		await restartTestCoreOwner()
		const event = {
			id: "healthy-after-replacement",
			kind: "todo" as const,
			occurredAt: Date.now(),
			payload: { event: "created" },
		}
		await vi.waitFor(() => todos.outbox.enqueue(event), { timeout: 6000 })
		await vi.waitFor(() => expect(notices).toContain("Healthy"), { timeout: 6000 })
		expect(askClara).toHaveBeenCalledOnce()
		let stopped = false
		const closing = engine.automationQueryAsync({ op: "executionRuntimeStop" }).then(() => {
			stopped = true
		})
		await new Promise((resolve) => setImmediate(resolve))
		expect(stopped).toBe(false)
		release("Held answer")
		expect((await foreground).runs[0]).toMatchObject({ status: "executed", result: { response: "Held answer" } })
		await closing
		await runtime
		expect(notices).toEqual(["Healthy", "Ask"])
	} finally {
		release("Held answer")
		await foreground
		stopping.abort()
		await engine.automationQueryAsync({ op: "executionRuntimeStop" })
		await runtime
		calendar.close()
	}
}, 15000)

it("recovers a still-running Core model callback after the actual agenda owner is replaced", async () => {
	const store = testAutomationStore()
	await store.createRule({
		id: "11111111-1111-4111-8111-111111111111",
		name: "Ask",
		trigger: { kind: "clara", eventTypes: ["chat.finished"] },
		action: { kind: "ask_clara", prompt: "Explain" },
		authority: "execution",
	})
	let entered!: () => void, release!: (answer: string) => void
	const started = new Promise<void>((resolve) => {
			entered = resolve
		}),
		answer = new Promise<string>((resolve) => {
			release = resolve
		})
	const askClara = vi.fn(() => {
			entered()
			return answer
		}),
		notify = vi.fn(() => 41)
	const running = evaluateAutomationEvent(
		{ id: "replaced-worker", kind: "clara", occurredAt: Date.now(), payload: { eventType: "chat.finished" } },
		{ store, askClara, notify },
	)
	try {
		await started
		const owner = JSON.parse(readFileSync(join(store.files.root, "writer.json"), "utf8")) as { pid: number }
		expect(realpathSync(`/proc/${owner.pid}/exe`)).toBe(realpathSync(".bin/core-test-owner"))
		await restartTestCoreOwner()
		release("Answer retained across replacement")
		const result = await running
		expect(result.runs[0]).toMatchObject({
			status: "executed",
			result: { response: "Answer retained across replacement", notificationId: 41 },
		})
		expect(askClara).toHaveBeenCalledOnce()
		expect(notify).toHaveBeenCalledOnce()
		expect(
			(JSON.parse(readFileSync(join(store.files.root, "writer.json"), "utf8")) as { pid: number }).pid,
		).not.toBe(owner.pid)
	} finally {
		release("Answer retained across replacement")
		await running
	}
}, 15000)

it("does not restart a runtime when shutdown was requested during reconnect", async () => {
	const store = testAutomationStore(),
		stopping = new AbortController()
	const original = store.files.queryAsync.bind(store.files)
	let starts = 0
	const spy = vi.spyOn(store.files, "queryAsync").mockImplementation(async (op, args) => {
		if (op === "executionRuntime") {
			starts++
			stopping.abort()
			throw new AutomationStorageError("Worker disconnected")
		}
		return original(op, args)
	})
	try {
		await executeAutomation<void>(
			"executionRuntime",
			{},
			{
				store,
				now: Date.now,
				notify: () => 41,
				createTodo: () => ({ id: 1 }),
				askClara: () => Promise.resolve("unused"),
			},
			undefined,
			stopping.signal,
		)
		expect(starts).toBe(1)
	} finally {
		spy.mockRestore()
	}
})

it.each([false, true])(
	"retains a returned model answer when its acknowledgement is lost (saved: %s)",
	async (saved) => {
		const store = testAutomationStore()
		await store.createRule({
			id: "11111111-1111-4111-8111-111111111111",
			name: "Ask",
			trigger: { kind: "clara", eventTypes: ["chat.finished"] },
			action: { kind: "ask_clara", prompt: "Explain" },
			authority: "execution",
		})
		const original = engine.automationQueryAsync
		let lost = false
		const spy = vi.spyOn(engine, "automationQueryAsync").mockImplementation(async (request, settled) => {
			if (!lost && request.op === "executionReturn" && request.value === "Saved answer") {
				lost = true
				if (saved) await original(request, settled)
				throw new GoTransportError("Lost callback acknowledgement")
			}
			return original(request, settled)
		})
		const askClara = vi.fn(() => Promise.resolve("Saved answer")),
			notify = vi.fn(() => 41)
		try {
			const result = await evaluateAutomationEvent(
				{ id: "lost-answer", kind: "clara", occurredAt: Date.now(), payload: { eventType: "chat.finished" } },
				{ store, askClara, notify },
			)
			expect(lost).toBe(true)
			expect(askClara).toHaveBeenCalledOnce()
			expect(notify).toHaveBeenCalledOnce()
			expect(result.runs[0]).toMatchObject({
				status: "executed",
				result: { response: "Saved answer", notificationId: 41 },
			})
		} finally {
			spy.mockRestore()
		}
	},
	10000,
)
