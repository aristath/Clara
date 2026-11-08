import { afterEach, describe, expect, it, vi } from "vitest"
import {
	deliverNativePlaybookStream,
	setNativePlaybookWriter,
	emitToLiveRunStream,
	finishLiveRunStream,
	getLiveRunStream,
	startLiveRunStream,
} from "./live-run-streams"
import * as domains from "../core/domain-client"
import { GoTransportError } from "../core/go-engine"
import { restartTestCoreOwner } from "../../../server/test-core-owner"

afterEach(() => vi.restoreAllMocks())

describe("live-run-streams", () => {
	it("mirrors native replay and delivers each native frame once despite a broken viewer", () => {
		const id = "native-delivery",
			entry = startLiveRunStream(id),
			healthy = vi.fn(),
			broken = vi.fn(() => {
				throw new Error("disconnected")
			}),
			writer = vi.fn()
		entry.listeners.add(broken)
		entry.listeners.add(healthy)
		const release = setNativePlaybookWriter(id, writer)
		const reply = domains.domainTransport<{ result: { stream: typeof entry.state } }>({
			domain: "playbook-stream",
			host: domains.executionHostIdentity,
			id,
			command: "emit",
			callId: "native-delivery-once",
			event: { type: "node:token", id: "script", text: "native" },
		})
		const frame = {
			host: domains.executionHostIdentity,
			id,
			stream: reply.result.stream,
			line: reply.result.stream.line,
		}
		deliverNativePlaybookStream(frame)
		deliverNativePlaybookStream(frame)
		expect(healthy).toHaveBeenCalledOnce()
		expect(broken).toHaveBeenCalledOnce()
		expect(writer).toHaveBeenCalledOnce()
		expect(entry.tokenBuffers.get("script")).toBe("native")
		expect(entry.listeners.has(broken)).toBe(false)
		release()
	})
	it("appends non-token events and notifies listeners", () => {
		const entry = startLiveRunStream("r1")
		const seen: string[] = []
		entry.listeners.add((line) => seen.push(line))
		emitToLiveRunStream("r1", { type: "node:start", id: "a" })
		expect(entry.events.length).toBe(1)
		expect(seen.length).toBe(1)
	})

	it("does not store node:token events but still streams them to listeners", () => {
		const entry = startLiveRunStream("r2")
		const seen: string[] = []
		entry.listeners.add((line) => seen.push(line))
		emitToLiveRunStream("r2", { type: "node:token", id: "a", text: "hello" })
		expect(entry.events.length).toBe(0)
		expect(entry.tokenBuffers.get("a")).toBe("hello")
		expect(seen.length).toBe(1)
	})

	it("clears buffered token output when a step completes", () => {
		const entry = startLiveRunStream("r-token-clear")
		emitToLiveRunStream("r-token-clear", { type: "node:token", id: "a", text: "hello" })
		emitToLiveRunStream("r-token-clear", { type: "node:complete", id: "a", label: "A", output: "done" })
		expect(entry.tokenBuffers.has("a")).toBe(false)
	})

	it("keeps loop iteration token buffers separate", () => {
		const entry = startLiveRunStream("r-loop-token")
		emitToLiveRunStream("r-loop-token", { type: "node:token", id: "read", loopPath: "articles[0]", text: "first" })
		emitToLiveRunStream("r-loop-token", { type: "node:token", id: "read", loopPath: "articles[1]", text: "second" })
		emitToLiveRunStream("r-loop-token", {
			type: "node:complete",
			id: "read",
			loopPath: "articles[0]",
			label: "Read",
			output: "done",
		})
		expect(entry.tokenBuffers.has("articles[0]/read")).toBe(false)
		expect(entry.tokenBuffers.get("articles[1]/read")).toBe("second")
	})

	it("caps events at 1000, FIFO-evicting older ones and counting drops", () => {
		const entry = startLiveRunStream("r3")
		for (let i = 0; i < 1100; i++) {
			emitToLiveRunStream("r3", { type: "node:start", id: `step-${i}` })
		}
		expect(entry.events.length).toBe(1000)
		expect(entry.dropped).toBe(100)
		expect(entry.events[0]).toContain("step-100")
		expect(entry.events[entry.events.length - 1]).toContain("step-1099")
	})

	it("finishLiveRunStream marks status and schedules deletion", () => {
		startLiveRunStream("r4")
		finishLiveRunStream("r4", "done")
		expect(getLiveRunStream("r4")?.status).toBe("done")
	})

	it("retains actual replay and the physical subscription across native Core process loss", async () => {
		const entry = startLiveRunStream("core-loss")
		const listener = vi.fn()
		entry.listeners.add(listener)
		emitToLiveRunStream("core-loss", { type: "node:start", id: "step" })
		emitToLiveRunStream("core-loss", { type: "node:token", id: "step", text: "accepted" })
		const { before, after } = await restartTestCoreOwner()
		expect(after).not.toBe(before)
		expect(getLiveRunStream("core-loss")).toBe(entry)
		expect(entry.events).toHaveLength(1)
		expect(entry.tokenBuffers.get("step")).toBe("accepted")
		emitToLiveRunStream("core-loss", { type: "node:token", id: "step", text: " more" })
		expect(entry.tokenBuffers.get("step")).toBe("accepted more")
		expect(listener).toHaveBeenCalledTimes(3)
		expect(entry.abort.signal.aborted).toBe(false)
	})

	it("retries a lost accepted native reply without duplicating tokens or listener delivery", () => {
		const entry = startLiveRunStream("lost-stream-reply")
		const listener = vi.fn()
		entry.listeners.add(listener)
		const original = domains.domainTransport
		let lost = false
		vi.spyOn(domains, "domainTransport").mockImplementation(<T>(request: Record<string, unknown>): T => {
			const reply = original<T>(request)
			if (request.command === "emit" && !lost) {
				lost = true
				throw new GoTransportError("Lost reply after native token append")
			}
			return reply
		})
		emitToLiveRunStream("lost-stream-reply", { type: "node:token", id: "step", text: "one" })
		expect(lost).toBe(true)
		expect(entry.tokenBuffers.get("step")).toBe("one")
		expect(listener).toHaveBeenCalledOnce()
	})

	it("closes a manual HTTP subscription when native completion has no terminal event", async () => {
		const { streamManualPlaybookRunById } = await import("./manual-runs")
		const entry = startLiveRunStream("finish-without-event")
		const reader = streamManualPlaybookRunById("finish-without-event").body!.getReader()
		finishLiveRunStream("finish-without-event", "done")
		expect(new TextDecoder().decode((await reader.read()).value)).toBe(": finished\n\n")
		expect((await reader.read()).done).toBe(true)
		expect(entry.listeners.size).toBe(0)
		expect(entry.abort.signal.aborted).toBe(false)
	})

	it("includes opaque replay observations in the real Core replacement handshake", async () => {
		const { ownerEffect } = await import("../../../server/owner-effects")
		const entry = startLiveRunStream("replacement-handshake")
		emitToLiveRunStream("replacement-handshake", { type: "node:complete", id: "step", output: "accepted" })
		finishLiveRunStream("replacement-handshake", "done")
		const response = await ownerEffect(
			new Request("http://private/_clara/effects", {
				method: "POST",
				body: JSON.stringify({ action: "domainObservations", userId: "user-1" }),
			}),
		)
		expect(response.status).toBe(200)
		const reply = (await response.json()) as { value: { playbookStreams: { id: string; stream: unknown }[] } }
		expect(reply.value.playbookStreams.find((stream) => stream.id === "replacement-handshake")?.stream).toEqual(
			entry.state,
		)
	})

	it("ignores expiry notifications for a replaced physical registration", async () => {
		const { contextProvider } = await import("../../../server/context-providers")
		const old = startLiveRunStream("replaced-registration")
		const current = startLiveRunStream("replaced-registration")
		await contextProvider({
			provider: "playbook-stream-expired",
			host: domains.executionHostIdentity,
			id: old.id,
			generation: old.state.generation,
		})
		expect(getLiveRunStream(current.id)).toBe(current)
		expect(current.abort.signal.aborted).toBe(false)
	})
})
