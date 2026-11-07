import { expect, it, vi } from "vitest"
import fixture from "../../../../packages/core/domains/testdata/agenda-tool-predecessor.json"
import { calculationQuery } from "../core/agenda-engine"

interface Step {
	name: string
	args: Record<string, unknown>
	result: unknown
}
// Captured from the complete TS tool bodies at the fixture's pinned revision,
// using disposable native stores. Compare the serialized, model-facing result.
it("preserves captured TS event and todo application tool contracts", async () => {
	vi.spyOn(Date, "now").mockReturnValue(fixture.now)
	const series = new Map<string, string>()
	try {
		for (const kind of ["events", "todos"] as const) {
			for (const row of fixture[kind] as Step[]) {
				let result: unknown
				try {
					// This corpus captured raw callbacks before registry normalization.
					result = {
						value: await calculationQuery("agenda-tool", {
							op: row.name,
							args: row.args,
							now: fixture.now,
						}),
					}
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
	}
})
