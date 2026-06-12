import { describe, it, expect, beforeEach, vi } from "vitest"
import { mkdtempSync, readFileSync, readdirSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Redirect LOG_DIR for the test by mocking homedir → tmp dir
let TMP_HOME: string

vi.mock("node:os", async (importOriginal) => {
	const orig = await importOriginal<typeof import("node:os")>()
	return {
		...orig,
		homedir: () => TMP_HOME,
	}
})

beforeEach(() => {
	TMP_HOME = mkdtempSync(join(tmpdir(), "run-log-test-"))
})

async function freshRunLog() {
	// Re-import after the mock so the LOG_DIR constant resolves to TMP_HOME
	vi.resetModules()
	const mod = await import("./run-logs")
	return mod
}

describe("run-log per-step subdirs", () => {
	it("does not create runDir when no log() calls are made", async () => {
		const { startRunLog } = await freshRunLog()
		const logger = startRunLog("research-task", "Research Task")
		await logger.finish("done")
		const expected = join(TMP_HOME, ".clara", "run-logs", logger.runId)
		expect(existsSync(expected)).toBe(false)
	})

	it("writes a per-step file at runDir/<stepId>/001.log for a top-level step", async () => {
		const { startRunLog } = await freshRunLog()
		const logger = startRunLog("research-task", "Research Task")
		logger.log({ eventType: "step_start", stepId: "a", stepLabel: "A" })
		logger.log({ eventType: "step_end", stepId: "a", stepLabel: "A", content: "done" })
		await logger.flush()
		const expectedDir = join(TMP_HOME, ".clara", "run-logs", logger.runId, "a")
		expect(readdirSync(expectedDir)).toEqual(["001.log"])
		const text = readFileSync(join(expectedDir, "001.log"), "utf-8")
		expect(text).toContain("step_start")
		expect(text).toContain("step_end")
	})

	it("can use a caller-owned run id", async () => {
		const { startRunLog } = await freshRunLog()
		const logger = startRunLog("research-task", "Research Task", "durable-run-1")
		logger.log({ eventType: "step_start", stepId: "a" })
		await logger.flush()
		expect(logger.runId).toBe("durable-run-1")
		expect(existsSync(join(TMP_HOME, ".clara", "run-logs", "durable-run-1", "a", "001.log"))).toBe(true)
	})

	it("separates steps into different subdirs", async () => {
		const { startRunLog } = await freshRunLog()
		const logger = startRunLog("research-task", "Research Task")
		logger.log({ eventType: "step_start", stepId: "a" })
		logger.log({ eventType: "step_start", stepId: "b" })
		await logger.flush()
		const aDir = join(TMP_HOME, ".clara", "run-logs", logger.runId, "a")
		const bDir = join(TMP_HOME, ".clara", "run-logs", logger.runId, "b")
		expect(readdirSync(aDir)).toEqual(["001.log"])
		expect(readdirSync(bDir)).toEqual(["001.log"])
	})

	it("places a step inside a loopPath subdir", async () => {
		const { startRunLog } = await freshRunLog()
		const logger = startRunLog("research-task", "Research Task")
		logger.log({ eventType: "step_start", stepId: "inner", loopPath: "outer[0]" })
		await logger.flush()
		const dir = join(TMP_HOME, ".clara", "run-logs", logger.runId, "outer[0]", "inner")
		expect(existsSync(join(dir, "001.log"))).toBe(true)
	})

	it("keeps separate files for separate iterations of the same step", async () => {
		const { startRunLog } = await freshRunLog()
		const logger = startRunLog("research-task", "Research Task")
		logger.log({ eventType: "step_start", stepId: "s", loopPath: "lp[0]" })
		logger.log({ eventType: "step_start", stepId: "s", loopPath: "lp[1]" })
		await logger.flush()
		const dir0 = join(TMP_HOME, ".clara", "run-logs", logger.runId, "lp[0]", "s")
		const dir1 = join(TMP_HOME, ".clara", "run-logs", logger.runId, "lp[1]", "s")
		expect(readdirSync(dir0)).toEqual(["001.log"])
		expect(readdirSync(dir1)).toEqual(["001.log"])
	})

	it("rotates to 002.log when MAX_FILE_CHARS is exceeded", async () => {
		const { startRunLog } = await freshRunLog()
		const logger = startRunLog("research-task", "Research Task")
		const big = "x".repeat(64_000)
		logger.log({ eventType: "token", stepId: "a", content: big })
		logger.log({ eventType: "token", stepId: "a", content: big })
		logger.log({ eventType: "token", stepId: "a", content: big })
		await logger.flush()
		const dir = join(TMP_HOME, ".clara", "run-logs", logger.runId, "a")
		const files = readdirSync(dir).sort()
		expect(files.length).toBeGreaterThanOrEqual(2)
		expect(files).toContain("001.log")
		expect(files).toContain("002.log")
	})

	it("drops run-level events (no stepId) silently", async () => {
		const { startRunLog } = await freshRunLog()
		const logger = startRunLog("research-task", "Research Task")
		// run-start without stepId — must not create runDir
		logger.log({ eventType: "run_start", content: "hi" })
		await logger.flush()
		const runDir = join(TMP_HOME, ".clara", "run-logs", logger.runId)
		expect(existsSync(runDir)).toBe(false)
	})

	it("writes meta.json on first step log and updates it on finish", async () => {
		const { startRunLog } = await freshRunLog()
		const logger = startRunLog("task", "My Task")
		logger.log({ eventType: "step_start", stepId: "a" })
		await logger.flush()
		const metaPath = join(TMP_HOME, ".clara", "run-logs", logger.runId, "meta.json")
		const before = JSON.parse(readFileSync(metaPath, "utf-8")) as {
			sourceId: string
			sourceName: string
			runId: string
			status?: string
			finishedAt?: number
		}
		expect(before.sourceId).toBe("task")
		expect(before.sourceName).toBe("My Task")
		expect(before.runId).toBe(logger.runId)
		expect(before.status).toBeUndefined()
		await logger.finish("done")
		const after = JSON.parse(readFileSync(metaPath, "utf-8")) as {
			sourceId: string
			sourceName: string
			runId: string
			status?: string
			finishedAt?: number
		}
		expect(after.status).toBe("done")
		expect(after.finishedAt).toBeTruthy()
	})

	it("stepLogPath returns the absolute dir for step-log consumers", async () => {
		const { startRunLog } = await freshRunLog()
		const logger = startRunLog("research-task", "Research Task")
		const top = logger.stepLogPath("a")
		expect(top).toBe(join(TMP_HOME, ".clara", "run-logs", logger.runId, "a"))
		const nested = logger.stepLogPath("inner", "lp[0]")
		expect(nested).toBe(join(TMP_HOME, ".clara", "run-logs", logger.runId, "lp[0]", "inner"))
	})
})
