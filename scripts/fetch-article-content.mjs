#!/usr/bin/env node
import { createHash } from "node:crypto"
import { access, mkdir, writeFile } from "node:fs/promises"
import { constants as fsConstants } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { dirname } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { execFile } from "node:child_process"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)
const APP_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

const DEFAULT_TIMEOUT_SECONDS = 30
const DEFAULT_RAW_HTML_CAP_BYTES = 2_000_000
const DEFAULT_MAX_MARKDOWN_CHARS = 40_000

function sha1(value) {
	return createHash("sha1").update(value).digest("hex")
}

function slug(value) {
	return String(value || "item").replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "") || "item"
}

async function readStdinJson() {
	const chunks = []
	for await (const chunk of process.stdin) chunks.push(chunk)
	const raw = Buffer.concat(chunks).toString("utf8").trim()
	if (!raw) throw new Error("Expected JSON input on stdin")
	return JSON.parse(raw)
}

async function readResponseText(response, capBytes) {
	const reader = response.body?.getReader()
	if (!reader) return { text: await response.text(), truncated: false }

	const chunks = []
	let total = 0
	let truncated = false
	while (total < capBytes) {
		const { done, value } = await reader.read()
		if (done) break
		const chunk = Buffer.from(value)
		const remaining = capBytes - total
		if (chunk.length > remaining) {
			chunks.push(chunk.subarray(0, remaining))
			total += remaining
			truncated = true
			await reader.cancel()
			break
		}
		chunks.push(chunk)
		total += chunk.length
	}

	return { text: Buffer.concat(chunks).toString("utf8"), truncated }
}

async function fetchHtml(url, timeoutSeconds, capBytes) {
	const controller = new AbortController()
	const timer = setTimeout(() => controller.abort(), timeoutSeconds * 1000)
	try {
		const response = await fetch(url, {
			headers: {
				"User-Agent": "Mozilla/5.0 (compatible; assistant-article-fetcher/1.0)",
				"Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
			},
			redirect: "follow",
			signal: controller.signal,
		})
		const body = await readResponseText(response, capBytes)
		return {
			html: body.text,
			truncated: body.truncated,
			statusCode: response.status,
			contentType: response.headers.get("content-type") || "",
			finalUrl: response.url || url,
			ok: response.ok,
		}
	} finally {
		clearTimeout(timer)
	}
}

async function findObscuraBinary() {
	const candidates = [
		process.env.OBSCURA_BIN,
		join(homedir(), ".assistant", "bin", "obscura"),
		"obscura",
	].filter(Boolean)

	for (const candidate of candidates) {
		if (!candidate.includes("/")) return candidate
		try {
			await access(candidate, fsConstants.X_OK)
			return candidate
		} catch {
			// Try the next candidate.
		}
	}
	return null
}

async function fetchHtmlWithObscura(url, timeoutSeconds) {
	const obscura = await findObscuraBinary()
	if (!obscura) throw new Error("obscura binary not found")
	const { stdout, stderr } = await execFileAsync(obscura, [
		"fetch",
		url,
		"--dump",
		"html",
		"--wait-until",
		"networkidle0",
		"--quiet",
	], {
		timeout: timeoutSeconds * 1000,
		maxBuffer: DEFAULT_RAW_HTML_CAP_BYTES,
	})
	return {
		html: stdout,
		truncated: false,
		statusCode: 0,
		contentType: "text/html",
		finalUrl: url,
		ok: true,
		stderr,
	}
}

function attemptSummary(attempt) {
	const base = {
		method: attempt.method,
		ok: attempt.ok,
		reason: attempt.reason,
		rawHtmlPath: attempt.rawHtmlPath,
		htmlBytes: Buffer.byteLength(attempt.html || ""),
		truncated: Boolean(attempt.truncated),
	}
	if (attempt.statusCode) base.statusCode = attempt.statusCode
	if (attempt.contentType) base.contentType = attempt.contentType
	if (attempt.finalUrl) base.finalUrl = attempt.finalUrl
	if (attempt.metrics) base.metrics = attempt.metrics
	if (attempt.error) base.error = attempt.error
	return base
}

async function main() {
	const input = await readStdinJson()
	const url = String(input.url || "").trim()
	if (!/^https?:\/\//i.test(url)) throw new Error("input.url must be an absolute http(s) URL")

	const timeoutSeconds = Math.max(1, Math.min(120, Number(input.timeoutSeconds || DEFAULT_TIMEOUT_SECONDS)))
	const rawHtmlCapBytes = Math.max(10_000, Math.min(10_000_000, Number(input.rawHtmlCapBytes || DEFAULT_RAW_HTML_CAP_BYTES)))
	const maxMarkdownChars = Math.max(1_000, Math.min(200_000, Number(input.maxMarkdownChars || DEFAULT_MAX_MARKDOWN_CHARS)))
	const artifactRoot = resolve(String(input.artifactRoot || "scratchpad/workflows/securities-fetch-article-content"))
	const urlHash = sha1(url).slice(0, 16)
	const root = join(artifactRoot, slug(input.symbol), slug(input.angle), urlHash)
	await mkdir(root, { recursive: true })

	const { extractArticleMarkdownResult } = await import(pathToFileURL(join(APP_ROOT, "src/lib/server/article-markdown.ts")).href)
	const attempts = []

	async function tryExtraction(method, loadHtml) {
		const rawHtmlPath = join(root, `${method}.html`)
		try {
			const loaded = await loadHtml()
			await writeFile(rawHtmlPath, loaded.html, "utf8")
			if (!loaded.ok) {
				const attempt = { method, ok: false, reason: `http_status_${loaded.statusCode}`, rawHtmlPath, ...loaded }
				attempts.push(attempt)
				return null
			}
			const extraction = extractArticleMarkdownResult(loaded.html, loaded.finalUrl || url)
			const attempt = {
				method,
				ok: extraction.ok,
				reason: extraction.ok ? "ok" : extraction.reason,
				rawHtmlPath,
				...loaded,
				metrics: extraction.metrics,
			}
			attempts.push(attempt)
			return extraction.ok ? { method, loaded, extraction, rawHtmlPath } : null
		} catch (err) {
			attempts.push({
				method,
				ok: false,
				reason: "fetch_error",
				rawHtmlPath,
				html: "",
				error: err instanceof Error ? err.message : String(err),
			})
			return null
		}
	}

	const winner = await tryExtraction("http", () => fetchHtml(url, timeoutSeconds, rawHtmlCapBytes))
		?? await tryExtraction("obscura", () => fetchHtmlWithObscura(url, timeoutSeconds))

	await writeFile(join(root, "input.json"), JSON.stringify(input, null, 2), "utf8")

	if (winner) {
		const article = winner.extraction.article
		const markdownPath = join(root, "article.md")
		const resultPath = join(root, "result.json")
		const markdown = article.markdown.length > maxMarkdownChars
			? article.markdown.slice(0, maxMarkdownChars).trimEnd()
			: article.markdown
		const payload = {
			ok: true,
			url,
			finalUrl: winner.loaded.finalUrl || url,
			selectedTitle: input.title || "",
			title: article.title,
			method: winner.method,
			urlHash,
			markdownPath,
			resultPath,
			rawHtmlPath: winner.rawHtmlPath,
			markdownChars: article.markdown.length,
			markdownTruncated: markdown.length < article.markdown.length,
			metrics: winner.extraction.metrics,
			attempts: attempts.map(attemptSummary),
		}
		await writeFile(markdownPath, article.markdown, "utf8")
		await writeFile(resultPath, JSON.stringify(payload, null, 2), "utf8")
		console.log(JSON.stringify({ ...payload, markdown }))
		return
	}

	const resultPath = join(root, "result.json")
	const payload = {
		ok: false,
		url,
		selectedTitle: input.title || "",
		urlHash,
		resultPath,
		reason: attempts.at(-1)?.reason || "no_attempts",
		attempts: attempts.map(attemptSummary),
	}
	await writeFile(resultPath, JSON.stringify(payload, null, 2), "utf8")
	console.log(JSON.stringify({ ...payload, markdown: "" }))
}

main().catch((err) => {
	console.error(err instanceof Error ? err.stack || err.message : String(err))
	process.exit(1)
})
