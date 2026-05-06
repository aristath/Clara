import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { DEFAULT_ARTIFACT_ROOT, resolveArtifactRoot } from "../../../scripts/fetch-article-content.mjs"

describe("fetch-article-content script", () => {
	it("defaults artifacts under scratchpad/pipelines", () => {
		const originalCwd = process.cwd()
		const dir = mkdtempSync(join(tmpdir(), "assistant-fetch-article-"))
		try {
			process.chdir(dir)
			expect(resolveArtifactRoot({})).toBe(join(dir, DEFAULT_ARTIFACT_ROOT))
		} finally {
			process.chdir(originalCwd)
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("allows callers to override the artifact root", () => {
		const originalCwd = process.cwd()
		const dir = mkdtempSync(join(tmpdir(), "assistant-fetch-article-"))
		try {
			process.chdir(dir)
			expect(resolveArtifactRoot({ artifactRoot: "scratchpad/custom/articles" })).toBe(join(dir, "scratchpad", "custom", "articles"))
		} finally {
			process.chdir(originalCwd)
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
