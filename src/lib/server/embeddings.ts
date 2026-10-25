import { firstNonEmpty } from "@clara/shared"
import { withAbortTimeout } from "./core/timeout.ts"

export const DEFAULT_EMBEDDING_BASE_URL = "http://127.0.0.1:18200/v1"
export const DEFAULT_EMBEDDING_MODEL = "ibm-granite/granite-embedding-311m-multilingual-r2"
export const DEFAULT_EMBEDDING_DIMS = 768
const DEFAULT_EMBEDDING_TIMEOUT_MS = 30_000

export interface EmbeddingConfig {
	signal?: AbortSignal
	baseUrl?: string
	apiKey?: string
	model: string
	dimensions?: number
	timeoutMs?: number
}

interface EmbeddingSettings {
	memoryStore?: {
		mem0?: {
			embeddingBaseUrl?: string
			embeddingApiKey?: string
			embeddingModel?: string
			embeddingDims?: number
		}
	}
	memoryContext?: {
		timeoutMs?: number
	}
}

interface MemoryEmbeddingConfig {
	embeddingBaseUrl?: string
	embeddingApiKey?: string
	embeddingModel: string
	embeddingDims?: number
}

interface EmbeddingResponse {
	data?: { embedding?: unknown }[]
}

export class EmbeddingBatchTooLargeError extends Error {
	constructor(message = "Embedding batch is too large") {
		super(message)
		this.name = "EmbeddingBatchTooLargeError"
	}
}

export function embeddingBaseUrl(config: Pick<EmbeddingConfig, "baseUrl">): string {
	return (firstNonEmpty(config.baseUrl, process.env.MEM0_EMBEDDING_BASE_URL) ?? DEFAULT_EMBEDDING_BASE_URL).replace(
		/\/+$/,
		"",
	)
}

export function embeddingConfigFromSettings(
	settings: EmbeddingSettings,
	options: { timeoutMs?: number } = {},
): EmbeddingConfig {
	const raw = settings.memoryStore?.mem0 ?? {}
	return {
		baseUrl: firstNonEmpty(raw.embeddingBaseUrl, process.env.MEM0_EMBEDDING_BASE_URL) ?? DEFAULT_EMBEDDING_BASE_URL,
		apiKey: raw.embeddingApiKey ?? process.env.MEM0_EMBEDDING_API_KEY ?? process.env.OPENAI_API_KEY ?? "local",
		model: firstNonEmpty(raw.embeddingModel, process.env.MEM0_EMBEDDING_MODEL) ?? DEFAULT_EMBEDDING_MODEL,
		dimensions: raw.embeddingDims ?? intFromEnv(process.env.MEM0_EMBEDDING_DIMS) ?? DEFAULT_EMBEDDING_DIMS,
		timeoutMs: clampInt(
			options.timeoutMs ?? settings.memoryContext?.timeoutMs ?? DEFAULT_EMBEDDING_TIMEOUT_MS,
			100,
			120_000,
		),
	}
}

export function embeddingConfigFromMemoryConfig(config: MemoryEmbeddingConfig, timeoutMs?: number): EmbeddingConfig {
	return {
		baseUrl:
			firstNonEmpty(config.embeddingBaseUrl, process.env.MEM0_EMBEDDING_BASE_URL) ?? DEFAULT_EMBEDDING_BASE_URL,
		apiKey: config.embeddingApiKey ?? process.env.MEM0_EMBEDDING_API_KEY ?? process.env.OPENAI_API_KEY ?? "local",
		model: config.embeddingModel,
		dimensions: config.embeddingDims,
		timeoutMs,
	}
}

export async function embedText(text: string, config: EmbeddingConfig, timeoutMs?: number): Promise<number[]> {
	const [embedding] = await requestEmbeddings(text, 1, config, timeoutMs)
	return embedding
}

export async function embedTexts(texts: string[], config: EmbeddingConfig, timeoutMs?: number): Promise<number[][]> {
	if (texts.length === 0) return []
	return requestEmbeddings(texts, texts.length, config, timeoutMs)
}

async function requestEmbeddings(
	input: string | string[],
	expectedCount: number,
	config: EmbeddingConfig,
	timeoutMs?: number,
): Promise<number[][]> {
	const body: Record<string, unknown> = {
		model: config.model,
		input,
	}
	if (config.dimensions) body.dimensions = config.dimensions
	const headers: Record<string, string> = { "Content-Type": "application/json" }
	if (config.apiKey !== undefined) headers.Authorization = `Bearer ${config.apiKey}`
	const response = await withAbortTimeout(
		"Embedding request",
		timeoutMs ?? config.timeoutMs,
		DEFAULT_EMBEDDING_TIMEOUT_MS,
		(signal) =>
			fetch(`${embeddingBaseUrl(config)}/embeddings`, {
				method: "POST",
				headers,
				body: JSON.stringify(body),
				signal: config.signal ? AbortSignal.any([signal, config.signal]) : signal,
			}),
	)
	const responseText = await response.text()
	if (!response.ok) {
		const message = `Embedding request failed with ${response.status}: ${responseText.slice(0, 500)}`
		if (response.status === 413) throw new EmbeddingBatchTooLargeError(message)
		throw new Error(message)
	}
	let payload: EmbeddingResponse
	try {
		payload = JSON.parse(responseText) as EmbeddingResponse
	} catch {
		throw new Error("Embedding response was not valid JSON")
	}
	const rows = payload.data ?? []
	if (rows.length !== expectedCount) {
		throw new Error(`Embedding response count mismatch: got ${rows.length}, expected ${expectedCount}`)
	}
	return rows.map((row, index) => normalizeEmbedding(row.embedding, config.dimensions, index))
}

export async function embedTextBatch(
	texts: string[],
	config: EmbeddingConfig,
	embedder: (texts: string[], config: EmbeddingConfig) => Promise<number[][]> = embedTexts,
): Promise<number[][]> {
	if (texts.length === 0) return []
	try {
		return await embedder(texts, config)
	} catch (err) {
		if (texts.length <= 1 || !(err instanceof EmbeddingBatchTooLargeError)) throw err
		const mid = Math.ceil(texts.length / 2)
		const left = await embedTextBatch(texts.slice(0, mid), config, embedder)
		const right = await embedTextBatch(texts.slice(mid), config, embedder)
		return [...left, ...right]
	}
}

function normalizeEmbedding(value: unknown, expectedDimensions: number | undefined, index: number): number[] {
	if (!Array.isArray(value)) throw new Error(`Embedding response did not include data[${index}].embedding`)
	const vector = value.map((item) => Number(item))
	if (vector.some((item) => !Number.isFinite(item))) {
		throw new Error(`Embedding response data[${index}].embedding included a non-numeric vector value`)
	}
	if (expectedDimensions && vector.length !== expectedDimensions) {
		throw new Error(`Embedding dimension mismatch: got ${vector.length}, expected ${expectedDimensions}`)
	}
	return vector
}

function intFromEnv(value: string | undefined): number | undefined {
	if (value === undefined || value.trim() === "") return undefined
	const number = Number(value)
	return Number.isInteger(number) && number > 0 ? number : undefined
}

function clampInt(value: number, min: number, max: number): number {
	if (!Number.isFinite(value)) return min
	return Math.max(min, Math.min(max, Math.floor(value)))
}
