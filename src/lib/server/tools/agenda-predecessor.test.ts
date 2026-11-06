import { expect, it, vi } from "vitest"
import fixture from "../../../../packages/core/domains/testdata/agenda-tool-predecessor.json"
import { eventTools } from "./events"
import { todoTools } from "./todos"
import { createEventStore, __setEventHandleForTests } from "../events/store"
import { __setTodoHandleForTests } from "../todos/store"
import { testTodoStore } from "../todos/test-support"

interface Step {
	name: string
	args: Record<string, unknown>
	result: unknown
}
// Captured from the complete TS tool bodies at the fixture's pinned revision,
// using disposable native stores. Compare the serialized, model-facing result.
it("preserves captured TS event and todo application tool contracts", async () => {
	const events = createEventStore(":memory:")
	__setEventHandleForTests(events)
	__setTodoHandleForTests(testTodoStore())
	vi.spyOn(Date, "now").mockReturnValue(fixture.now)
	const series = new Map<string, string>()
	try {
		for (const kind of ["events", "todos"] as const) {
			const tools = kind === "events" ? eventTools : todoTools
			for (const row of fixture[kind] as Step[]) {
				let result: unknown
				try {
					result = { value: await tools.find((tool) => tool.name === row.name)!.execute(row.args) }
				} catch (error) {
					result = { error: (error as Error).message }
				}
				const serialized = JSON.stringify(result, (key: string, value: unknown) => {
					if (key !== "recurrence_series_id" || typeof value !== "string") return value
					expect(value).toMatch(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/)
					if (!series.has(value)) series.set(value, `$series:${series.size + 1}`)
					return series.get(value)
				})
				expect(JSON.parse(serialized), `${kind}: ${row.name}`).toEqual(row.result)
			}
		}
	} finally {
		vi.restoreAllMocks()
		__setEventHandleForTests(null)
		__setTodoHandleForTests(null)
		events.close()
	}
})
