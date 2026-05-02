import { describe, expect, it, beforeEach } from "vitest"
import { recentActivity, resetActivityForTests } from "./activity"
import { emitWorkflowActivity, emitWorkflowExecutionActivity } from "./workflow-activity"
import type { Workflow } from "$lib/types/workflow"

const workflow: Workflow = {
	id: "w1",
	name: "Demo Workflow",
	schedule: null,
	enabled: true,
	steps: [],
}

beforeEach(() => resetActivityForTests())

describe("workflow activity", () => {
	it("emits workflow lifecycle metadata", () => {
		emitWorkflowActivity("run-1", workflow, "workflow.started", { scheduled: true })

		expect(recentActivity()[0].event).toMatchObject({
			type: "workflow.started",
			scope: "workflow",
			runId: "run-1",
			workflowId: "w1",
			workflowName: "Demo Workflow",
			scheduled: true,
		})
	})

	it("maps execution events to raw and semantic workflow activity", () => {
		emitWorkflowExecutionActivity("run-1", workflow, {
			type: "node:token",
			id: "step-a",
			text: "hello",
		})

		const types = recentActivity().map((event) => event.type)
		expect(types).toEqual(["workflow.event", "workflow.step.token"])
		expect(recentActivity()[1].event).toMatchObject({
			type: "workflow.step.token",
			runId: "run-1",
			stepId: "step-a",
			text: "hello",
		})
	})
})
