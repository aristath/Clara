import { expect, it } from "vitest"
import predecessor from "../../../../../packages/conversations/testdata/job-policy-predecessor.json"
import { jobPolicy } from "./runtime-policy"

it("preserves all actual TypeScript policy results through the supervised bridge", () => {
	for (const test of predecessor.cases)
		expect(jobPolicy(test.command, test.input), JSON.stringify(test.input)).toEqual(test.value)
})
