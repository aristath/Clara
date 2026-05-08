import { homedir } from "node:os"
import { join } from "node:path"
import { JSDOM } from "jsdom"
import { marked } from "marked"
import type { ContentSummarizer, ContentSummaryInput } from "./summarizer.ts"

export const DEFAULT_EXTRACTIVE_SUMMARIZER_MODEL = "Xenova/multilingual-e5-small"
const DEFAULT_MAX_INPUT_SENTENCES = 96
const DEFAULT_MAX_SUMMARY_SENTENCES = 6
const DEFAULT_MIN_SENTENCE_CHARS = 24
const DEFAULT_MAX_SENTENCE_CHARS = 800
const DEFAULT_CACHE_DIR = join(homedir(), ".assistant", "models", "transformers")

type FeatureExtractionOptions = {
	pooling: "mean"
	normalize: true
}

type EmbeddingTensor = {
	dims: number[]
	data: ArrayLike<number | bigint>
	dispose?: () => void
}

type FeatureExtractor = (texts: string[], options: FeatureExtractionOptions) => Promise<EmbeddingTensor>

interface TransformersModule {
	env: {
		cacheDir?: string
		allowLocalModels?: boolean
		allowRemoteModels?: boolean
	}
	pipeline(
		task: "feature-extraction",
		model: string,
		options: { device: "cpu"; dtype: "q8"; cache_dir: string },
	): Promise<FeatureExtractor>
}

export interface ExtractiveSummarizerOptions {
	model?: string
	cacheDir?: string
	maxInputSentences?: number
	maxSummarySentences?: number
	minSentenceChars?: number
	maxSentenceChars?: number
}

interface ExtractiveSummarizerDeps {
	loadTransformers?: () => Promise<TransformersModule>
}

interface RankedSentence {
	index: number
	score: number
	text: string
}

export function createExtractiveContentSummarizer(
	options: ExtractiveSummarizerOptions = {},
	deps: ExtractiveSummarizerDeps = {},
): ContentSummarizer {
	const model = options.model?.trim() || process.env.ASSISTANT_SUMMARIZER_MODEL?.trim() || DEFAULT_EXTRACTIVE_SUMMARIZER_MODEL
	const cacheDir = options.cacheDir?.trim() || process.env.ASSISTANT_TRANSFORMERS_CACHE?.trim() || DEFAULT_CACHE_DIR
	const maxInputSentences = boundedInteger(options.maxInputSentences, DEFAULT_MAX_INPUT_SENTENCES, 1, 512)
	const maxSummarySentences = boundedInteger(options.maxSummarySentences, DEFAULT_MAX_SUMMARY_SENTENCES, 1, 24)
	const minSentenceChars = boundedInteger(options.minSentenceChars, DEFAULT_MIN_SENTENCE_CHARS, 1, 200)
	const maxSentenceChars = boundedInteger(options.maxSentenceChars, DEFAULT_MAX_SENTENCE_CHARS, minSentenceChars, 4000)
	let extractorPromise: Promise<FeatureExtractor> | undefined

	async function getExtractor(): Promise<FeatureExtractor> {
		extractorPromise ??= loadFeatureExtractor(model, cacheDir, deps)
		return extractorPromise
	}

	return {
		id: `extractive:${model}`,
		backend: "transformers.js",
		async summarize(input: ContentSummaryInput, signal: AbortSignal): Promise<string> {
			throwIfAborted(signal)
			const sentences = splitSummarySentences(contentText(input), {
				minChars: minSentenceChars,
				maxChars: maxSentenceChars,
			}).slice(0, maxInputSentences)
			if (sentences.length === 0) return ""

			const extractor = await getExtractor()
			throwIfAborted(signal)
			const tensor = await extractor(sentences.map((sentence) => `passage: ${sentence}`), {
				pooling: "mean",
				normalize: true,
			})
			try {
				throwIfAborted(signal)
				const embeddings = tensorRows(tensor, sentences.length)
				const selected = selectSummarySentences(sentences, embeddings, maxSummarySentences)
				return formatSummary(selected)
			} finally {
				tensor.dispose?.()
			}
		},
	}
}

export function getDefaultContentSummarizer(): ContentSummarizer {
	defaultSummarizer ??= createExtractiveContentSummarizer()
	return defaultSummarizer
}

let defaultSummarizer: ContentSummarizer | undefined

async function loadFeatureExtractor(
	model: string,
	cacheDir: string,
	deps: ExtractiveSummarizerDeps,
): Promise<FeatureExtractor> {
	const transformers = deps.loadTransformers ? await deps.loadTransformers() : await import("@huggingface/transformers") as TransformersModule
	transformers.env.cacheDir = cacheDir
	transformers.env.allowLocalModels = true
	transformers.env.allowRemoteModels = true
	return transformers.pipeline("feature-extraction", model, {
		device: "cpu",
		dtype: "q8",
		cache_dir: cacheDir,
	})
}

function boundedInteger(value: number | undefined, fallback: number, min: number, max: number): number {
	const raw = typeof value === "number" && Number.isFinite(value) ? value : fallback
	return Math.max(min, Math.min(max, Math.floor(raw)))
}

function contentText(input: ContentSummaryInput): string {
	if (input.format === "text") return normalizeWhitespace(input.content)
	const html = marked(input.content, { async: false })
	const dom = new JSDOM(html)
	const blocks = Array.from(dom.window.document.body.querySelectorAll("p, li, blockquote, td, th"))
		.map((element) => normalizeWhitespace(element.textContent ?? ""))
		.filter(Boolean)
	return normalizeWhitespace(blocks.length > 0 ? blocks.join(" ") : dom.window.document.body.textContent ?? "")
}

function splitSummarySentences(text: string, limits: { minChars: number; maxChars: number }): string[] {
	const seen = new Set<string>()
	const segmenter = new Intl.Segmenter(undefined, { granularity: "sentence" })
	const sentences: string[] = []
	for (const part of segmenter.segment(text)) {
		const sentence = normalizeWhitespace(part.segment)
		if (sentence.length < limits.minChars || sentence.length > limits.maxChars) continue
		const key = sentence.toLocaleLowerCase()
		if (seen.has(key)) continue
		seen.add(key)
		sentences.push(sentence)
	}
	return sentences
}

function normalizeWhitespace(value: string): string {
	return value.replace(/\s+/g, " ").trim()
}

function tensorRows(tensor: EmbeddingTensor, expectedRows: number): number[][] {
	const dims = tensor.dims
	if (dims.length === 1 && expectedRows === 1) return [Array.from(tensor.data, Number)]
	if (dims.length < 2 || dims[0] !== expectedRows) {
		throw new Error(`Unexpected embedding tensor shape: [${dims.join(", ")}] for ${expectedRows} sentences`)
	}

	const rows = dims[0]
	const cols = tensor.data.length / rows
	if (!Number.isInteger(cols)) throw new Error(`Embedding tensor data length ${tensor.data.length} is not divisible by ${rows}`)

	const vectors: number[][] = []
	for (let row = 0; row < rows; row += 1) {
		const start = row * cols
		vectors.push(normalizedVector(Array.from(tensor.data).slice(start, start + cols).map(Number)))
	}
	return vectors
}

function normalizedVector(vector: number[]): number[] {
	const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0))
	if (norm === 0) return vector
	return vector.map((value) => value / norm)
}

function selectSummarySentences(sentences: string[], embeddings: number[][], maxSummarySentences: number): string[] {
	const centroid = normalizedVector(embeddings[0].map((_, column) => {
		return embeddings.reduce((sum, vector) => sum + vector[column], 0) / embeddings.length
	}))
	const ranked: RankedSentence[] = sentences.map((text, index) => ({
		index,
		score: dot(embeddings[index], centroid),
		text,
	}))
	return ranked
		.sort((a, b) => b.score - a.score || a.index - b.index)
		.slice(0, Math.min(maxSummarySentences, ranked.length))
		.sort((a, b) => a.index - b.index)
		.map((item) => item.text)
}

function dot(a: number[], b: number[]): number {
	let score = 0
	for (let index = 0; index < a.length; index += 1) score += a[index] * b[index]
	return score
}

function formatSummary(sentences: string[]): string {
	if (sentences.length === 0) return ""
	return ["## Summary", "", ...sentences.map((sentence) => `- ${sentence}`)].join("\n")
}

function throwIfAborted(signal: AbortSignal): void {
	if (!signal.aborted) return
	const reason = signal.reason
	throw reason instanceof Error ? reason : new Error("Summary generation aborted")
}
