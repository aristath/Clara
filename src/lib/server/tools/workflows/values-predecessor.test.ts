import { expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { decodeGoValues } from "../../core/go-values"
import * as spec from "./spec"
import * as magi from "../../instructions/magi"
import { workflowCall } from "./engine"
import type { ToolResult } from "../types"

interface Case {
	command: string
	fields: Record<string, unknown>
	value?: unknown
	error?: string
	undefined?: boolean
}
const path = join(process.cwd(), "packages/conversations/testdata/workflow-values-predecessor.json")
function run(command: string, fields: Record<string, unknown>): unknown {
	const source = spec,
		votes = magi
	switch (command) {
		case "parse":
			return source.parseWorkflow(fields.name as string, fields.args as Record<string, unknown>)
		case "vote":
			return votes.parseMagiVote(fields.text as string)
		case "magi":
			return votes.magiVerdict(fields.results as ToolResult[])
	}
	return workflowCall(command, fields)
}
it("preserves the predecessor's JSON, text and value boundary semantics", () => {
	for (const row of JSON.parse(readFileSync(path, "utf8")) as Case[]) {
		const fields = decodeGoValues(row.fields)
		if (row.error !== undefined) expect(() => run(row.command, fields)).toThrow(row.error)
		else if (row.undefined) expect(run(row.command, fields)).toBeUndefined()
		else expect(run(row.command, fields)).toEqual(row.value)
	}
})
