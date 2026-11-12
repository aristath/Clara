import { randomUUID } from "node:crypto"
import { expect, it, vi } from "vitest"
import { runWithUserContext } from "$lib/server/core/users"
import { RuntimeShutdownError } from "$lib/server/core/shutdown"
import { cancelPhysicalLeaf, physicalLeafEffect } from "./job-effects"

const send = vi.hoisted(() => vi.fn())
vi.mock("$lib/server/chat/video-frames", () => ({ extractVideoFrame: send, stitchVideos: vi.fn() }))

it("keeps the original finite leaf result after explicit shutdown cancellation", async () => {
	let complete!: (value: unknown) => void
	let accepted!: () => void
	const admitted = new Promise<void>((resolve) => {
		accepted = resolve
	})
	let signal!: AbortSignal
	send.mockImplementation((_id, _frame, physicalSignal: AbortSignal) => {
		signal = physicalSignal
		accepted()
		return new Promise((resolve) => {
			complete = resolve
		})
	})
	const input = {
		physicalId: randomUUID(),
		operation: "tool-effect",
		effect: { kind: "media-process", request: { op: "extract-frame", id: "saved-video", frame: "first" } },
	}
	const ari = <T>(fn: () => T) => runWithUserContext("user-1", fn)
	expect(ari(() => cancelPhysicalLeaf(input))).toBe(false)
	const original = ari(() => physicalLeafEffect(input))
	await admitted
	expect(runWithUserContext("user-2", () => cancelPhysicalLeaf(input))).toBe(false)
	await expect(ari(() => physicalLeafEffect(input))).rejects.toThrow("already admitted")
	expect(ari(() => cancelPhysicalLeaf({ ...input, shutdown: true }))).toBe(true)
	expect(signal.reason).toBeInstanceOf(RuntimeShutdownError)
	const value = { accepted: "late α🐾", unchanged: -0 }
	complete(value)
	expect(await original).toEqual({ value })
	expect(send).toHaveBeenCalledTimes(1)
	expect(ari(() => cancelPhysicalLeaf(input))).toBe(false)
})

it("does not admit a native playbook operation as a device leaf", async () => {
	await expect(
		physicalLeafEffect({ physicalId: randomUUID(), operation: "tool-effect", effect: { kind: "playbook-record" } }),
	).rejects.toThrow("Unknown application physical leaf")
})
