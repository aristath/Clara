import { randomUUID } from "node:crypto"
import { afterEach, expect, it, vi } from "vitest"
import { jobProviderEffect } from "./job-effects"
import { decodeGoValues } from "$lib/server/core/go-values"

const physical = vi.hoisted(() => ({ completion: vi.fn(), begin: vi.fn(), release: vi.fn() }))
vi.mock("$lib/server/llm/native-request", () => ({ createChatCompletion: physical.completion }))
vi.mock("$lib/server/core/agent-busy", async (original) => ({
	...(await original<typeof import("$lib/server/core/agent-busy")>()),
	beginAgentWork: physical.begin,
}))
const retained: { id: string; receipt: unknown }[] = []
afterEach(async () => {
	for (const { id, receipt } of retained.splice(0)) await jobProviderEffect({ command: "ack", id, receipt })
	vi.resetAllMocks()
})

it.each([false, true])(
	"retains the original raw completion, including failure=%s, and releases busy state promptly",
	async (failed) => {
		const raw = {
			id: "original-completion",
			choices: [{ finish_reason: "stop", message: { content: "Original response" } }],
		}
		let finish!: () => void
		physical.begin.mockReturnValue(physical.release)
		physical.completion.mockImplementation(
			() =>
				new Promise((resolve, reject) => {
					finish = () => (failed ? reject(new Error("Original provider error")) : resolve(raw))
				}),
		)
		const id = randomUUID()
		const client = { baseURL: "http://configured/v1", apiKey: "fixture", priority: "normal" }
		const params = {
			model: "configured-model",
			messages: [{ role: "user", content: "Literal prompt" }],
			stream: false,
		}
		const request = {
			command: "start",
			id,
			input: {
				operation: "tool-effect",
				job: { id: "original-job", callId: "original-call", owner: { userId: "user-1", runId: "original-run" } },
				effect: { kind: "model-completion", client, params, options: { maxRetries: 0 } },
			},
		}
		await jobProviderEffect(request)
		await vi.waitFor(() => expect(physical.completion).toHaveBeenCalledOnce())
		expect(physical.begin).toHaveBeenCalledExactlyOnceWith("review", "isolated-agent")
		expect(physical.release).not.toHaveBeenCalled()
		const signal = (physical.completion.mock.calls[0][2] as { signal: AbortSignal }).signal
		expect(physical.completion).toHaveBeenCalledExactlyOnceWith(client, params, { signal, maxRetries: 0 })
		await jobProviderEffect({ command: "cancel", id })
		expect(signal.aborted).toBe(true)
		finish()
		let reply!: Record<string, unknown>
		await vi.waitFor(async () => {
			reply = decodeGoValues(await jobProviderEffect({ command: "status", id }))
			expect(reply.status).toBe("done")
		})
		retained.push({ id, receipt: reply.receipt })
		expect(physical.release).toHaveBeenCalledOnce()
		if (failed) expect(reply.failure).toMatchObject({ message: "Original provider error" })
		else expect(reply.value).toEqual(raw)
		expect(decodeGoValues(await jobProviderEffect(request))).toEqual(reply)
		expect(physical.completion).toHaveBeenCalledOnce()
		expect(physical.release).toHaveBeenCalledOnce()
	},
)
