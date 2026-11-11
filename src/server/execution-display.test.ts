import { mkdirSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { SHARED_DIR } from "$lib/server/core/paths"
import { dispatchToolJob, stopToolJobs } from "$lib/server/tools/jobs/service"

const status = {
	online: true,
	mode: "face",
	availability: "available",
	attention: { id: "original-attention", acknowledged: false },
}
beforeEach(() => {
	vi.spyOn(globalThis, "fetch").mockImplementation(() => Promise.resolve(Response.json(status)))
	mkdirSync(SHARED_DIR, { recursive: true })
	writeFileSync(
		join(SHARED_DIR, "phone-display.json"),
		JSON.stringify({ url: "http://controlled-display", token: "controlled-fixture-token-32-bytes-long" }),
	)
})
afterEach(async () => {
	await stopToolJobs()
	vi.restoreAllMocks()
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

it("dispatches native status and display controls through the actual configured raw HTTP helper", async () => {
	const observed = await dispatchToolJob(input("display_status", {}))
	expect(observed).toEqual({ ok: true, text: "Phone display status.", data: status })
	const updated = await dispatchToolJob(
		input("display_set", { mode: "text", text: "Literal display text", brightness: "0.7" }),
	)
	expect(updated).toEqual({ ok: true, text: "Phone display updated.", data: status })
	expect(fetch).toHaveBeenCalledTimes(2)
	const [url, request] = vi.mocked(fetch).mock.calls[1]
	expect(url).toBe("http://controlled-display/display")
	expect(request?.headers).toMatchObject({
		authorization: "Bearer controlled-fixture-token-32-bytes-long",
		"content-type": "application/json",
	})
	expect(JSON.parse(request?.body as string)).toEqual({
		mode: "text",
		expression: "calm",
		text: "Literal display text",
		brightness: 0.7,
	})
})
