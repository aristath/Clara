import { describe, expect, it } from "vitest"
import { runNestedPlaybook } from "./nested-playbook"

describe("nested playbook admission", () => {
	it.each([{ stack: ["parent"] }, { stack: ["parent", "child"] }])(
		"rejects recursive calls through ancestry %j before executing",
		async ({ stack }) => {
			await expect(
				runNestedPlaybook({
					parentRunId: "probe",
					callId: "call:0",
					playbookId: "parent",
					stack,
					settings: {} as never,
					reasoningEffort: "medium",
					onEvent: () => {
						/* Admission rejects before any event can be emitted. */
					},
				}),
			).rejects.toThrow(`Recursive playbook call: ${[...stack, "parent"].join(" -> ")}`)
		},
	)

	it("honors parent cancellation before creating a child", async () => {
		const abort = new AbortController()
		abort.abort(new Error("Parent stopped"))
		await expect(
			runNestedPlaybook({
				parentRunId: "probe",
				callId: "call:0",
				playbookId: "identity-seeds",
				stack: ["parent"],
				settings: {} as never,
				reasoningEffort: "medium",
				signal: abort.signal,
				onEvent: () => {
					/* Admission rejects before any event can be emitted. */
				},
			}),
		).rejects.toThrow("Parent stopped")
	})
})
