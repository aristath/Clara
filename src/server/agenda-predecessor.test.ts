import { expect, it } from "vitest"
import fixture from "../../packages/core/domains/testdata/agenda-http-predecessor.json"
import { domainQueryAsync } from "$lib/server/core/domain-client"
import { __setEventHandleForTests, createEventStore } from "$lib/server/events/store"
import { __setTodoHandleForTests } from "$lib/server/todos/store"
import { testTodoStore } from "$lib/server/todos/test-support"

// Captured from unchanged TS HTTP handlers. Actual Core admission/dispatch runs
// against disposable stores. Store timestamps use Go's live clock after admission.
it("preserves captured TS event and todo HTTP contracts", async () => {
	const events = createEventStore(":memory:"),
		todos = testTodoStore()
	__setEventHandleForTests(events)
	__setTodoHandleForTests(todos)
	const started = Date.now()
	try {
		for (const row of fixture.steps) {
			const reply = await domainQueryAsync<unknown>({
				domain: "_test-http",
				method: row.method,
				path: row.path,
				user: "user-1",
				raw: row.body === null ? "" : JSON.stringify(row.body),
				stores: { events: events.files.root, handle: events.files.handle, todos: todos.root },
			})
			const normalized = JSON.stringify(reply.result, (key: string, value: unknown) => {
				if (!["createdAt", "updatedAt", "completedAt", "archivedAt"].includes(key) || typeof value !== "number")
					return value
				expect(value).toBeGreaterThanOrEqual(started)
				expect(value).toBeLessThanOrEqual(Date.now())
				return fixture.now
			})
			expect(JSON.parse(normalized), `${row.method} ${row.path}`).toEqual(row.result.body)
			expect(reply.status).toBe(row.result.status)
			if (row.result.status < 400) expect(reply.error).toBeUndefined()
		}
	} finally {
		__setEventHandleForTests(null)
		__setTodoHandleForTests(null)
		events.close()
	}
})
