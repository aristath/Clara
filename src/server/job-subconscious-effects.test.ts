import { randomUUID } from "node:crypto"
import { afterEach, expect, it, vi } from "vitest"
import { jobProviderEffect } from "./job-effects"
import { decodeGoValues } from "$lib/server/core/go-values"

const physical = vi.hoisted(() => ({ completion: vi.fn(), track: vi.fn(), release: vi.fn() }))
vi.mock("$lib/server/llm/native-request", () => ({ createChatCompletion: physical.completion }))
vi.mock("$lib/server/integrations/subconcious-activity", () => ({ trackSubconciousInference: physical.track }))
const retained: { id: string; receipt: unknown }[] = []
afterEach(async () => {
	for (const { id, receipt } of retained.splice(0)) await jobProviderEffect({ command: "ack", id, receipt })
	vi.resetAllMocks()
})

it.each([undefined, { status: 503, body: "🐾".repeat(300) }, { status: "504" }])(
	"retains the raw subconscious completion or HTTP failure %j",
	async (failure) => {
		physical.track.mockReturnValue(physical.release)
		const completion = {
			id: "original",
			choices: [{ finish_reason: "stop", message: { content: "Original literal selection" } }],
		}
		let finish!: () => void
		physical.completion.mockImplementation(
			() =>
				new Promise((resolve, reject) => {
					finish = () =>
						failure
							? reject(Object.assign(new Error("Original model transport failure"), failure))
							: resolve(completion)
				}),
		)
		const client = { baseURL: "http://configured/v1", apiKey: "fixture", priority: "background", idleTimeoutMs: 0 }
		const params = {
			model: "configured-subconscious",
			messages: [{ role: "user", content: "Literal identity request" }],
			stream: false,
		}
		const input = {
			command: "start",
			id: randomUUID(),
			input: {
				operation: "tool-effect",
				job: { id: "original-job", callId: "original-call", owner: { userId: "user-1", runId: "original-run" } },
				effect: { kind: "subconscious-completion", client, params, options: { maxRetries: 0 } },
			},
		}
		await jobProviderEffect(input)
		await vi.waitFor(() => expect(physical.completion).toHaveBeenCalledOnce())
		const signal = (physical.completion.mock.calls[0][2] as { signal: AbortSignal }).signal
		expect(physical.completion).toHaveBeenCalledExactlyOnceWith(client, params, { signal, maxRetries: 0 })
		expect(physical.track).toHaveBeenCalledOnce()
		expect(physical.release).not.toHaveBeenCalled()
		await jobProviderEffect({ command: "cancel", id: input.id })
		expect(signal.aborted).toBe(true)
		finish()
		let reply!: Record<string, unknown>
		await vi.waitFor(async () => {
			reply = decodeGoValues(await jobProviderEffect({ command: "status", id: input.id }))
			expect(reply.status).toBe("done")
		})
		retained.push({ id: input.id, receipt: reply.receipt })
		if (failure) {
			expect(reply.failure).toMatchObject({ message: "Original model transport failure", ...failure })
			expect(Object.hasOwn(reply.failure as object, "body")).toBe(Object.hasOwn(failure, "body"))
		} else {
			expect(reply.value).toMatchObject({ completion })
			expect((reply.value as { elapsed_ms: number }).elapsed_ms).toBeGreaterThanOrEqual(0)
		}
		expect(physical.release).toHaveBeenCalledOnce()
		expect(decodeGoValues(await jobProviderEffect(input))).toEqual(reply)
		expect(physical.completion).toHaveBeenCalledOnce()
		expect(physical.release).toHaveBeenCalledOnce()
	},
)
