import { randomUUID } from "node:crypto"
import { afterEach, beforeEach, expect, it } from "vitest"
import { startTestPhoneDisplay } from "./native-display-test-support"
import { dispatchToolJob, stopToolJobs } from "$lib/server/tools/jobs/service"

const status = {
	online: true,
	mode: "face",
	availability: "available",
	attention: { id: "original-attention", acknowledged: false },
}
let phone: Awaited<ReturnType<typeof startTestPhoneDisplay>>
beforeEach(async () => {
	phone = await startTestPhoneDisplay(status)
})
afterEach(async () => {
	await stopToolJobs()
	await phone?.close()
})

function input(name: string, args: Record<string, unknown>) {
	return {
		name,
		args,
		callId: randomUUID(),
		owner: { userId: "user-1", runId: randomUUID(), profile: "playbooks" as const, workspace: "/tmp" },
		resources: [],
		dependencies: [],
	}
}

it("dispatches native status and display controls through the actual native HTTP transport", async () => {
	const observed = await dispatchToolJob(input("display_status", {}))
	expect(observed).toEqual({ ok: true, text: "Phone display status.", data: status })
	const updated = await dispatchToolJob(
		input("display_set", { mode: "text", text: "Literal display text", brightness: "0.7" }),
	)
	expect(updated).toEqual({ ok: true, text: "Phone display updated.", data: status })
	expect(phone.requests).toHaveLength(2)
	const request = phone.requests[1]
	expect(request.path).toBe("/display")
	expect(request.headers).toMatchObject({
		authorization: `Bearer ${phone.token}`,
		"content-type": "application/json",
	})
	expect(JSON.parse(request.bytes.toString())).toEqual({
		mode: "text",
		expression: "calm",
		text: "Literal display text",
		brightness: 0.7,
	})
})
