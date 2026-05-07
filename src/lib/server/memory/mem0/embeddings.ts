import { withAbortTimeout } from "../../core/timeout"
import { embeddingBaseUrl } from "./config"
import type { EmbeddingResponse, NormalizedMem0Config } from "./types"

export const DEFAULT_MEM0_OPERATION_TIMEOUT_MS = 30_000

export async function embedText(
	config: NormalizedMem0Config,
	text: string,
	timeoutMs?: number,
): Promise<number[]> {
	const body: Record<string, unknown> = {
		model: config.embeddingModel,
		input: text,
	}
	if (config.embeddingDims) body.dimensions = config.embeddingDims
	const headers: Record<string, string> = { "Content-Type": "application/json" }
	if (config.embeddingApiKey !== undefined) headers.Authorization = `Bearer ${config.embeddingApiKey}`
	const response = await withAbortTimeout("Mem0 embedding request", timeoutMs, DEFAULT_MEM0_OPERATION_TIMEOUT_MS, (signal) => fetch(`${embeddingBaseUrl(config)}/embeddings`, {
		method: "POST",
		headers,
		body: JSON.stringify(body),
		signal,
	}))
	const responseText = await response.text()
	if (!response.ok) throw new Error(`Mem0 embedding request failed with ${response.status}: ${responseText.slice(0, 500)}`)
	const payload = JSON.parse(responseText) as EmbeddingResponse
	const embedding = payload.data?.[0]?.embedding
	if (!Array.isArray(embedding)) throw new Error("Mem0 embedding response did not include data[0].embedding")
	const vector = embedding.map((value) => Number(value))
	if (vector.some((value) => !Number.isFinite(value))) throw new Error("Mem0 embedding response included a non-numeric vector value")
	if (config.embeddingDims && vector.length !== config.embeddingDims) {
		throw new Error(`Mem0 embedding dimension mismatch: got ${vector.length}, expected ${config.embeddingDims}`)
	}
	return vector
}
