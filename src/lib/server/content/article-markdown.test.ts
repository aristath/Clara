import { describe, expect, it, vi } from "vitest"
import { extractArticleMarkdown, extractArticleMarkdownResult } from "./article-markdown"

describe("extractArticleMarkdown", () => {
	it("extracts article content and converts it to markdown", () => {
		const article = extractArticleMarkdown(`
			<!doctype html>
			<html>
				<head>
					<title>Quarterly Update - Example Markets</title>
					<meta name="author" content="Example User">
					<meta name="description" content="A concise market update.">
				</head>
				<body>
					<nav>Home Pricing Subscribe</nav>
					<main>
						<article>
							<h1>Quarterly Update</h1>
							<p>The company reported stronger revenue and margin expansion as demand improved across its core markets.</p>
							<p>Management also raised full-year guidance after seeing better backlog conversion and lower financing costs.</p>
							<h2>Investment View</h2>
							<p>The useful part is the change in expectations, not the noisy page chrome around this article.</p>
						</article>
					</main>
					<footer>Copyright and unrelated links</footer>
				</body>
			</html>
		`, "https://example.com/research/quarterly-update", {
			minTextLength: 80,
			minMarkdownLength: 80,
			minParagraphCount: 2,
			minUniqueWordCount: 20,
			minExtractionYield: 0,
		})

		expect(article).not.toBeNull()
		expect(article?.title).toBe("Quarterly Update - Example Markets")
		expect(article?.markdown).toContain("# Quarterly Update")
		expect(article?.markdown).toContain("## Investment View")
		expect(article?.markdown).toContain("stronger revenue and margin expansion")
		expect(article?.markdown).not.toContain("Home Pricing Subscribe")
		expect(article?.markdown).not.toContain("Copyright and unrelated links")
	})

	it("returns null when deterministic quality checks fail", () => {
		const article = extractArticleMarkdown(`
			<!doctype html>
			<html>
				<head><title>Placeholder Page</title></head>
				<body>
					<main><article><h1>Placeholder Page</h1><p>Short status text.</p></article></main>
				</body>
			</html>
		`, "https://example.com/challenge", { minTextLength: 200 })

		expect(article).toBeNull()
	})

	it("returns deterministic metrics and a failure reason", () => {
		const result = extractArticleMarkdownResult(`
			<!doctype html>
			<html>
				<head><title>Short Update</title></head>
				<body>
					<main><article><h1>Short Update</h1><p>This page has a readable shape but not enough article substance.</p></article></main>
				</body>
			</html>
		`, "https://example.com/research/short-update", {
			readabilityCharThreshold: 0,
			minTextLength: 200,
			minMarkdownLength: 80,
			minParagraphCount: 1,
			minUniqueWordCount: 5,
			minExtractionYield: 0,
		})

		expect(result.ok).toBe(false)
		if (!result.ok) {
			expect(result.reason).toBe("insufficient_text")
			expect(result.metrics.textChars).toBeGreaterThan(0)
			expect(result.metrics.markdownChars).toBeGreaterThan(0)
		}
	})

	it("accepts substantial article-shaped content and reports quality metrics", () => {
		const paragraphs = [
			"The company reported stronger revenue and margin expansion as demand improved across its core markets, with management pointing to backlog conversion and better pricing as the largest contributors to the quarter.",
			"Analysts had expected a softer update because financing costs remained elevated, but order intake improved across the highest-margin product lines and helped offset pressure from slower replacement cycles.",
			"Management also raised full-year guidance after seeing better visibility from customers, lower cancellation rates, and healthier cash generation across the parts and service business.",
			"The useful investment signal is the change in expectations, because consensus estimates had not fully reflected the recovery in demand or the operational leverage from higher factory utilization.",
		]
		const result = extractArticleMarkdownResult(`
			<!doctype html>
			<html>
				<head><title>Quarterly Update - Example Markets</title></head>
				<body>
					<nav><a href="/">Home</a><a href="/pricing">Pricing</a><a href="/subscribe">Subscribe</a></nav>
					<main>
						<article>
							<h1>Quarterly Update</h1>
							${paragraphs.map((paragraph) => `<p>${paragraph}</p>`).join("")}
						</article>
					</main>
					<footer><a href="/about">About</a></footer>
				</body>
			</html>
		`, "https://example.com/research/quarterly-update", {
			minTextLength: 500,
			minMarkdownLength: 500,
			minParagraphCount: 3,
			minUniqueWordCount: 70,
			minExtractionYield: 0,
		})

		expect(result.ok).toBe(true)
		if (result.ok) {
			expect(result.metrics.paragraphCount).toBe(4)
			expect(result.metrics.uniqueWordCount).toBeGreaterThanOrEqual(70)
			expect(result.metrics.linkTextRatio).toBe(0)
			expect(result.article.markdown).toContain("# Quarterly Update")
		}
	})

	it("accepts substantial article text even when page chrome makes extraction yield tiny", () => {
		const paragraph = "Semiconductor manufacturers are expanding high bandwidth memory capacity, but long construction lead times and concentrated supply chains keep customers exposed to durable shortages across advanced AI infrastructure markets."
		const article = Array.from({ length: 8 }, () => `<p>${paragraph}</p>`).join("")
		const chrome = `<script>${"window.__payload__='x';".repeat(80_000)}</script>`
		const result = extractArticleMarkdownResult(`
			<!doctype html>
			<html>
				<head><title>Memory Supply Bottlenecks</title></head>
				<body>
					${chrome}
					<main><article><h1>Memory Supply Bottlenecks</h1>${article}</article></main>
				</body>
			</html>
		`, "https://example.com/research/memory-supply", {
			minTextLength: 800,
			minMarkdownLength: 800,
			minParagraphCount: 3,
			minUniqueWordCount: 18,
		})

		expect(result.ok).toBe(true)
		if (result.ok) {
			expect(result.metrics.extractionYield).toBeLessThan(0.005)
			expect(result.article.markdown).toContain("Memory Supply Bottlenecks")
		}
	})

	it("strips inline base64 images from extracted markdown", () => {
		const paragraph = "Samsung's semiconductor cycle remains important for investors because memory pricing, capital intensity, and mobile margin pressure can change long-term earnings expectations across several business lines."
		const result = extractArticleMarkdownResult(`
			<!doctype html>
			<html>
				<head><title>Samsung Memory Cycle</title></head>
				<body>
					<main>
						<article>
							<h1>Samsung Memory Cycle</h1>
							<p>${paragraph}</p>
							<img alt="large embedded chart" src="data:image/png;base64,${"A".repeat(900_000)}">
							<p>${paragraph}</p>
							<img alt="second embedded chart" src="data:image/svg+xml;base64,${"B".repeat(300_000)}">
							<p>${paragraph}</p>
						</article>
					</main>
				</body>
			</html>
		`, "https://example.com/research/samsung-memory-cycle", {
			minTextLength: 300,
			minMarkdownLength: 300,
			minParagraphCount: 3,
			minUniqueWordCount: 20,
			minExtractionYield: 0,
		})

		expect(result.ok).toBe(true)
		if (result.ok) {
			expect(result.article.markdown).toContain("# Samsung Memory Cycle")
			expect(result.article.markdown).not.toContain("data:image/")
			expect(result.article.markdown).not.toContain("base64")
			expect(result.article.markdown.length).toBeLessThan(2_000)
		}
	})

	it("does not leak JSDOM parser warnings to stderr", () => {
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
		try {
			const result = extractArticleMarkdownResult(`
				<!doctype html>
				<html>
					<head>
						<title>Invalid CSS Article</title>
						<style>@media { definitely invalid css }</style>
					</head>
					<body>
						<main>
							<article>
								<h1>Invalid CSS Article</h1>
								<p>This article has enough text to exercise Readability without letting parser diagnostics leak into task shell stderr.</p>
								<p>The important behavior is that malformed page styles do not pollute deterministic JSON output consumed by downstream prompts.</p>
								<p>Extraction quality should be decided by the returned metrics and failure reasons, not by library warnings written to the console.</p>
							</article>
						</main>
					</body>
				</html>
			`, "https://example.com/research/invalid-css", {
				minTextLength: 120,
				minMarkdownLength: 120,
				minParagraphCount: 2,
				minUniqueWordCount: 20,
				minExtractionYield: 0,
			})

			expect(result.ok).toBe(true)
			expect(consoleError).not.toHaveBeenCalled()
		} finally {
			consoleError.mockRestore()
		}
	})
})
