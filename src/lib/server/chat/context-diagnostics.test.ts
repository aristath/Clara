import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { recordContextDiagnostic } from "./context-diagnostics"

const directories: string[] = []
afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})
function directory() {
	const path = mkdtempSync(join(tmpdir(), "clara-context-log-"))
	directories.push(path)
	return path
}

describe("persistent compaction diagnostics", () => {
	it("records bounded metadata privately and rotates its size", () => {
		const root = directory()
		const path = join(root, "context-recovery.jsonl")
		recordContextDiagnostic("automatic.failed", { runId: "run", error: "x".repeat(2_000) }, root)
		const event = JSON.parse(readFileSync(path, "utf8")) as { error: string; runId: string }
		expect(event.error).toHaveLength(1_000)
		expect(event.runId).toBe("run")
		expect(statSync(path).mode & 0o777).toBe(0o600)
		writeFileSync(path, "x".repeat(1_048_576))
		recordContextDiagnostic("automatic.completed", { safetyTokens: 100 }, root)
		expect(statSync(`${path}.1`).size).toBe(1_048_576)
		expect((JSON.parse(readFileSync(path, "utf8")) as { type: string }).type).toBe("automatic.completed")
	})

	it("does not interrupt chat when logging is unavailable", () => {
		const root = directory()
		const file = join(root, "file")
		writeFileSync(file, "not a directory")
		const log = vi.spyOn(console, "error").mockImplementation(() => undefined)
		try {
			expect(() => recordContextDiagnostic("failed", {}, file)).not.toThrow()
		} finally {
			log.mockRestore()
		}
	})
})
