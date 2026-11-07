import { mkdirSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { SHARED_DIR } from "$lib/server/core/paths"
import { dispatchToolJob, stopToolJobs } from "$lib/server/tools/jobs/service"
import * as display from "$lib/server/display/client"
import { interceptTestCoreEffect, restartTestCoreOwner } from "./test-core-owner"

const physical = vi.hoisted(() => ({ prepare: vi.fn(), speech: vi.fn() }))
vi.mock("$lib/server/integrations/tts", async (original) => ({
	...(await original<typeof import("$lib/server/integrations/tts")>()),
	prepareSpeech: physical.prepare,
}))
const status = {
	online: true,
	mode: "face",
	availability: "available",
	attention: { id: "original-attention", acknowledged: false },
}
beforeEach(() => {
	physical.prepare.mockReset().mockResolvedValue({ input: "Original message", mode: "custom", language: "English" })
	physical.speech.mockReset().mockResolvedValue({ durationSeconds: 2, request_id: "original-speech" })
	vi.spyOn(display, "playSpeechOnDisplay").mockImplementation(physical.speech)
	vi.spyOn(globalThis, "fetch").mockImplementation(() => Promise.resolve(Response.json(status)))
	mkdirSync(SHARED_DIR, { recursive: true })
	writeFileSync(
		join(SHARED_DIR, "phone-display.json"),
		JSON.stringify({ url: "http://controlled-display", token: "controlled-fixture-token-32-bytes-long" }),
	)
})
afterEach(async () => {
	interceptTestCoreEffect()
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

it("does not show attention again when Core is replaced before speech starts", async () => {
	let release!: () => void
	const held = new Promise<void>((resolve) => {
		release = resolve
	})
	let paused = false
	interceptTestCoreEffect(async (request) => {
		const pending = (request.args as { pending?: Record<string, unknown> } | undefined)?.pending
		if (!paused && pending?.stage === "display-attention-accepted") {
			paused = true
			await held
		}
	})
	const waiting = dispatchToolJob(input("display_attention", { message: "Original message", speak: true }))
	try {
		await vi.waitFor(() => expect(paused).toBe(true), { timeout: 5000 })
		expect(fetch).toHaveBeenCalledOnce()
		expect(physical.speech).not.toHaveBeenCalled()
		await restartTestCoreOwner()
		release()
		const result = await waiting
		expect(result.ok).toBe(true)
		expect(result.data?.speech).toEqual({ played: true, durationSeconds: 2, request_id: "original-speech" })
		expect(physical.prepare).toHaveBeenCalledExactlyOnceWith(
			{ input: "Original message", mode: "custom", language: "English" },
			expect.any(AbortSignal),
		)
		expect(physical.speech).toHaveBeenCalledExactlyOnceWith(
			{ text: "Original message", input: "Original message", mode: "custom", language: "English" },
			expect.any(AbortSignal),
		)
		expect(fetch).toHaveBeenCalledOnce()
	} finally {
		release()
	}
}, 15000)

it("reports a failed speech stage while preserving the already shown attention", async () => {
	physical.speech.mockRejectedValue(new Error("Original speech stream failure"))
	const result = await dispatchToolJob(input("display_attention", { message: "Original message", speak: true }))
	expect(result.ok).toBe(false)
	expect(result.text).toContain("Attention was already shown, but speech failed.")
	expect(result.text).toContain("Original speech stream failure")
	expect(fetch).toHaveBeenCalledOnce()
	expect(physical.speech).toHaveBeenCalledOnce()
})
