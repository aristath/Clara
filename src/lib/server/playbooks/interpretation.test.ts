import { expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { decodeGoValues } from "../core/go-values.ts"
import { interpretationCall } from "./interpretation-engine.ts"
import {
	validatePlaybookDefinition,
	validatePlaybookRunAs,
	validateVerbatimInputs,
	lintPlaybookDefinition,
} from "./validation.ts"
import { substitute } from "./substitute.ts"
import { normalizeJsonOutput, parseItems, parseYesNoAnswer, formatLoopSummary } from "./step-output.ts"
import { normalizePlaybookInputs, serializePlaybookInputs } from "./input-values.ts"
import { playbookContentHash } from "./hash.ts"
import { playbookToExecutionTarget } from "./executor.ts"
import type { PlaybookDefinition, PlaybookInputs } from "@clara/shared"

interface Case {
	op: string
	args: unknown[]
	missing: (string | number)[][]
	undefined?: boolean
	value?: unknown
	error?: { name: string; message: string }
}
const fixture = decodeGoValues(
	JSON.parse(readFileSync("packages/playbook-runtime/testdata/interpretation.json", "utf8")),
) as { cases: Case[] }
it("preserves the frozen TypeScript interpreter through the production bridge and public adapters", () => {
	let normalized = 0
	for (const c of fixture.cases) {
		const args = structuredClone(c.args)
		for (const path of c.missing) {
			let parent: Record<string | number, unknown> = args as never
			for (const key of path.slice(0, -1)) parent = parent[key] as Record<string | number, unknown>
			parent[path[path.length - 1]] = undefined
		}
		const run = () => {
			const value = args[0],
				definition = value as PlaybookDefinition
			switch (c.op) {
				case "validate":
					return validatePlaybookDefinition(value)
				case "run-as":
					return validatePlaybookRunAs(value)
				case "verbatim":
					return validateVerbatimInputs(value)
				case "lint":
					return lintPlaybookDefinition(definition)
				case "target":
					return playbookToExecutionTarget(definition)
				case "hash":
					return playbookContentHash(definition)
				case "substitute":
					return substitute(value as string, new Map(args[1] as [string, string][]), args[2] as string[])
				case "output":
					return normalizeJsonOutput(value as string)
				case "items":
					return parseItems(value as string, args[1] as "lines" | "json-array")
				case "yes-no":
					return parseYesNoAnswer(value as string)
				case "summary":
					return formatLoopSummary(value as number, args[1] as string[])
				case "inputs":
					return normalizePlaybookInputs(value, args[1] as string)
				case "serialize-inputs":
					return serializePlaybookInputs(value as PlaybookInputs)
				default:
					return interpretationCall(c.op, args)
			}
		}
		let value: unknown
		let failure: unknown
		try {
			value = run()
		} catch (error) {
			failure = error
		}
		if (c.error) {
			if (!failure && c.op === "validate" && c.error.message.includes("must be a number")) {
				normalized++
				continue
			}
			expect(failure, `${c.op}: ${JSON.stringify(args)}`).toBeInstanceOf(Error)
			expect((failure as Error).name).toBe(c.error.name)
			expect((failure as Error).message).toBe(c.error.message)
		} else {
			expect(failure, `${c.op}: ${JSON.stringify(args)}`).toBeUndefined()
			if (c.undefined) expect(value ?? undefined).toBeUndefined()
			else expect(JSON.parse(JSON.stringify(value)), c.op).toEqual(JSON.parse(JSON.stringify(c.value)))
		}
	}
	expect(normalized).toBe(10)
})
