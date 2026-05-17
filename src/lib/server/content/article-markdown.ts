import { Readability } from "@mozilla/readability"
import { JSDOM, VirtualConsole } from "jsdom"
import TurndownService from "turndown"

const DEFAULT_MIN_TEXT_LENGTH = 800
const DEFAULT_READABILITY_CHAR_THRESHOLD = 200
const DEFAULT_MIN_MARKDOWN_LENGTH = 800
const DEFAULT_MIN_PARAGRAPH_COUNT = 3
const DEFAULT_MIN_UNIQUE_WORD_COUNT = 120
const DEFAULT_MAX_LINK_TEXT_RATIO = 0.4
const DEFAULT_MIN_EXTRACTION_YIELD = 0

export interface ArticleMarkdownOptions {
	minTextLength?: number
	minMarkdownLength?: number
	minParagraphCount?: number
	minUniqueWordCount?: number
	maxLinkTextRatio?: number
	minExtractionYield?: number
	requireTitle?: boolean
	readabilityCharThreshold?: number
}

export interface ArticleMarkdown {
	title: string
	byline: string
	excerpt: string
	siteName: string
	publishedTime: string
	textContent: string
	markdown: string
	length: number
}

export interface ArticleMarkdownMetrics {
	htmlBytes: number
	htmlChars: number
	textChars: number
	markdownChars: number
	paragraphCount: number
	uniqueWordCount: number
	linkTextChars: number
	totalArticleTextChars: number
	linkTextRatio: number
	extractionYield: number
	hasTitle: boolean
}

export type ArticleMarkdownFailureReason =
	| "empty_html"
	| "readability_failed"
	| "missing_title"
	| "insufficient_text"
	| "insufficient_markdown"
	| "insufficient_paragraphs"
	| "insufficient_unique_words"
	| "excessive_link_text"
	| "insufficient_extraction_yield"

export type ArticleMarkdownExtraction =
	| { ok: true; article: ArticleMarkdown; metrics: ArticleMarkdownMetrics }
	| { ok: false; reason: ArticleMarkdownFailureReason; metrics: ArticleMarkdownMetrics }

interface ArticleMarkdownThresholds {
	minTextLength: number
	minMarkdownLength: number
	minParagraphCount: number
	minUniqueWordCount: number
	maxLinkTextRatio: number
	minExtractionYield: number
	requireTitle: boolean
	readabilityCharThreshold: number
}

function normalizeText(text: string): string {
	return text.replace(/\s+/g, " ").trim()
}

function normalizeMarkdown(markdown: string): string {
	return markdown
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim()
}

function markdownWithTitle(markdown: string, title: string): string {
	const trimmedTitle = title.trim()
	if (!trimmedTitle) return markdown
	const firstLine = markdown.split("\n", 1)[0]?.replace(/^#+\s*/, "").trim()
	if (firstLine === trimmedTitle) return markdown
	return `# ${trimmedTitle}\n\n${markdown}`
}

function thresholdsFromOptions(options: ArticleMarkdownOptions): ArticleMarkdownThresholds {
	const minTextLength = Math.max(0, options.minTextLength ?? DEFAULT_MIN_TEXT_LENGTH)
	return {
		minTextLength,
		minMarkdownLength: Math.max(0, options.minMarkdownLength ?? DEFAULT_MIN_MARKDOWN_LENGTH),
		minParagraphCount: Math.max(0, options.minParagraphCount ?? DEFAULT_MIN_PARAGRAPH_COUNT),
		minUniqueWordCount: Math.max(0, options.minUniqueWordCount ?? DEFAULT_MIN_UNIQUE_WORD_COUNT),
		maxLinkTextRatio: Math.max(0, options.maxLinkTextRatio ?? DEFAULT_MAX_LINK_TEXT_RATIO),
		minExtractionYield: Math.max(0, options.minExtractionYield ?? DEFAULT_MIN_EXTRACTION_YIELD),
		requireTitle: options.requireTitle ?? true,
		readabilityCharThreshold: Math.max(0, options.readabilityCharThreshold ?? Math.min(minTextLength, DEFAULT_READABILITY_CHAR_THRESHOLD)),
	}
}

function createTurndown(): TurndownService {
	const turndown = new TurndownService({
		headingStyle: "atx",
		codeBlockStyle: "fenced",
		bulletListMarker: "-",
		emDelimiter: "*",
		strongDelimiter: "**",
		linkStyle: "inlined",
	})

	turndown.remove((node) => ["script", "style", "noscript", "template", "svg", "iframe", "form", "button"].includes(node.nodeName.toLowerCase()))
	turndown.addRule("inlineBase64Images", {
		filter: (node) =>
			node.nodeName.toLowerCase() === "img"
			&& /^data:image\/[^,;]+(?:;[^,]+)*;base64,/i.test((node as HTMLElement).getAttribute("src") ?? ""),
		replacement: () => "",
	})
	return turndown
}

function createQuietVirtualConsole(): VirtualConsole {
	return new VirtualConsole()
}

function countUniqueWords(text: string): number {
	const words = text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'-]{2,}/gu) ?? []
	return new Set(words).size
}

function emptyMetrics(html: string): ArticleMarkdownMetrics {
	return {
		htmlBytes: Buffer.byteLength(html),
		htmlChars: html.length,
		textChars: 0,
		markdownChars: 0,
		paragraphCount: 0,
		uniqueWordCount: 0,
		linkTextChars: 0,
		totalArticleTextChars: 0,
		linkTextRatio: 0,
		extractionYield: 0,
		hasTitle: false,
	}
}

function contentMetrics(content: string, html: string, title: string, textContent: string, markdown: string): ArticleMarkdownMetrics {
	const dom = new JSDOM(content, { virtualConsole: createQuietVirtualConsole() })
	const document = dom.window.document
	const paragraphs = [...document.querySelectorAll("p")]
		.map((node) => normalizeText(node.textContent ?? ""))
		.filter((text) => text.length >= 80)
	const linkTextChars = [...document.querySelectorAll("a")]
		.map((node) => normalizeText(node.textContent ?? "").length)
		.reduce((sum, length) => sum + length, 0)
	const totalArticleTextChars = normalizeText(document.body.textContent ?? textContent).length

	return {
		htmlBytes: Buffer.byteLength(html),
		htmlChars: html.length,
		textChars: textContent.length,
		markdownChars: markdown.length,
		paragraphCount: paragraphs.length,
		uniqueWordCount: countUniqueWords(textContent),
		linkTextChars,
		totalArticleTextChars,
		linkTextRatio: totalArticleTextChars > 0 ? linkTextChars / totalArticleTextChars : 0,
		extractionYield: html.length > 0 ? textContent.length / html.length : 0,
		hasTitle: Boolean(title),
	}
}

function qualityFailure(metrics: ArticleMarkdownMetrics, thresholds: ArticleMarkdownThresholds): ArticleMarkdownFailureReason | null {
	if (thresholds.requireTitle && !metrics.hasTitle) return "missing_title"
	if (metrics.textChars < thresholds.minTextLength) return "insufficient_text"
	if (metrics.markdownChars < thresholds.minMarkdownLength) return "insufficient_markdown"
	if (metrics.paragraphCount < thresholds.minParagraphCount) return "insufficient_paragraphs"
	if (metrics.uniqueWordCount < thresholds.minUniqueWordCount) return "insufficient_unique_words"
	if (metrics.linkTextRatio > thresholds.maxLinkTextRatio) return "excessive_link_text"
	if (metrics.extractionYield < thresholds.minExtractionYield) return "insufficient_extraction_yield"
	return null
}

export function extractArticleMarkdownResult(
	html: string,
	url: string,
	options: ArticleMarkdownOptions = {},
): ArticleMarkdownExtraction {
	const thresholds = thresholdsFromOptions(options)
	if (!html.trim()) return { ok: false, reason: "empty_html", metrics: emptyMetrics(html) }

	const dom = new JSDOM(html, { url, virtualConsole: createQuietVirtualConsole() })
	const article = new Readability(dom.window.document, {
		charThreshold: thresholds.readabilityCharThreshold,
	}).parse()

	if (!article?.content) return { ok: false, reason: "readability_failed", metrics: emptyMetrics(html) }

	const textContent = normalizeText(article.textContent ?? "")

	const title = article.title?.trim() ?? ""
	const markdown = normalizeMarkdown(markdownWithTitle(createTurndown().turndown(article.content), title))
	const metrics = contentMetrics(article.content, html, title, textContent, markdown)
	const reason = qualityFailure(metrics, thresholds)
	if (reason) return { ok: false, reason, metrics }

	const normalizedArticle = {
		title,
		byline: article.byline?.trim() ?? "",
		excerpt: article.excerpt?.trim() ?? "",
		siteName: article.siteName?.trim() ?? "",
		publishedTime: article.publishedTime?.trim() ?? "",
		textContent,
		markdown,
		length: article.length ?? textContent.length,
	}

	return { ok: true, article: normalizedArticle, metrics }
}

export function extractArticleMarkdown(
	html: string,
	url: string,
	options: ArticleMarkdownOptions = {},
): ArticleMarkdown | null {
	const result = extractArticleMarkdownResult(html, url, options)
	return result.ok ? result.article : null
}
