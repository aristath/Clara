import { testTokenCount } from "../../../server/test-tokenizer"
import type { ModelClient } from "../llm/native-request"
import { errorMessage } from "../../../../apps/clara-ui/src/browser/index.js"
import { domainQueryAsync } from "../core/domain-client"
import type { FileChatStore } from "./file-store"
import { createServer, type ServerResponse } from "node:http"
import { loadDeviceSettings, saveDeviceSettings } from "../core/settings-unit.test-support"

export interface NativeModelInput {
	model: string
	messages: { role: string; name?: string; content: unknown }[]
	max_tokens?: number
	temperature?: number
}

/** A controlled HTTP provider; Go still owns preparation, execution and publication. */
export async function nativeChatModel() {
	const requests: ServerResponse[] = []
	const inputs: NativeModelInput[] = []
	const server = createServer((request, response) => {
		if (request.url === "/api/models" || request.url === "/api/aliases") {
			response.setHeader("Content-Type", "application/json")
			response.end(JSON.stringify(request.url === "/api/models" ? [{ id: "launch-model", context: 200000 }] : []))
			return
		}
		void (async () => {
			const chunks: Buffer[] = []
			for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array))
			const input = JSON.parse(Buffer.concat(chunks).toString()) as NativeModelInput
			if (request.url === "/api/token-count") {
				response.setHeader("Content-Type", "application/json")
				response.end(JSON.stringify(testTokenCount(input)))
				return
			}
			if (input.max_tokens === 32) {
				response.setHeader("Content-Type", "application/json")
				response.end(
					JSON.stringify({
						choices: [{ message: { content: "Native publication" }, finish_reason: "stop" }],
					}),
				)
				return
			}
			response.setHeader("Content-Type", "text/event-stream")
			inputs.push(input)
			requests.push(response)
		})().catch((error: unknown) => {
			response.statusCode = 400
			response.end(JSON.stringify({ error: { message: String(error) } }))
		})
	})
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
	const address = server.address()
	if (!address || typeof address === "string") throw new Error("Model fixture did not listen")
	saveDeviceSettings({
		...loadDeviceSettings(),
		llmBaseUrl: `http://127.0.0.1:${address.port}/v1`,
		defaultModel: "launch-model",
		contextSize: 200000,
		memoryContext: { enabled: false },
		mcpServers: [],
	})
	return {
		requests,
		inputs,
		async close(this: void) {
			server.closeAllConnections()
			await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
		},
	}
}

export function completeNativeModel(response: ServerResponse, content = "Native answer.") {
	response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\ndata: [DONE]\n\n`)
}

/**
 * Generate the final automatic title from the opening exchange. The conditional
 * file update is the concurrency guard: a rename made while the model is
 * working wins and can never be overwritten by this result.
 */
export async function generateChatTitle(input: {
	store: FileChatStore
	sessionId: string
	client: ModelClient
	model: string
	signal?: AbortSignal
}): Promise<string | null> {
	try {
		const reply = await domainQueryAsync<string | null>(
			{
				domain: "chat-background",
				command: "title",
				user: input.store.userId,
				directory: input.store.directory,
				sessionId: input.sessionId,
				client: input.client,
				model: input.model,
			},
			undefined,
			input.signal,
		)
		if (reply.error) throw new Error(reply.error)
		return reply.result
	} catch (error) {
		console.warn(`Chat title generation failed for ${input.sessionId}: ${errorMessage(error)}`)
		return null
	}
}
