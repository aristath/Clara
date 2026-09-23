import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
	defaultHeartbeatInstructions,
	ensureHeartbeatFile,
	loadHeartbeatInstructions,
	MAX_HEARTBEAT_BYTES,
	readHeartbeatFile,
	writeHeartbeatFile,
} from "./heartbeat"

const temporaryDirectories: string[] = []

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

async function heartbeatPath(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "clara-heartbeat-"))
	temporaryDirectories.push(directory)
	return join(directory, "nested", "HEARTBEAT.md")
}

describe("autonomy heartbeat file", () => {
	it("creates a heartbeat file with the default generic autonomy guidance", async () => {
		const path = await heartbeatPath()
		await ensureHeartbeatFile(path)
		expect(await readFile(path, "utf8")).toBe(defaultHeartbeatInstructions())
	})

	it("does not replace existing custom or empty instructions", async () => {
		const path = await heartbeatPath()
		await ensureHeartbeatFile(path)

		await writeFile(path, "Check the garden.\n", "utf8")
		await ensureHeartbeatFile(path)
		expect(await readFile(path, "utf8")).toBe("Check the garden.\n")

		await writeFile(path, "", "utf8")
		await ensureHeartbeatFile(path)
		expect(await readFile(path, "utf8")).toBe("")
	})

	it("returns trimmed instructions and treats a missing file as empty", async () => {
		const path = await heartbeatPath()
		expect(await loadHeartbeatInstructions(path)).toBe("")

		await ensureHeartbeatFile(path)
		await writeFile(path, "\n  Check the garden.  \n", "utf8")
		expect(await loadHeartbeatInstructions(path)).toBe("Check the garden.")
	})

	it("round-trips editable content without trimming it", async () => {
		const path = await heartbeatPath()
		await writeHeartbeatFile("\n  Check the garden.  \n", path)
		expect(await readHeartbeatFile(path)).toBe("\n  Check the garden.  \n")
	})

	it("rejects instructions too large to inject safely", async () => {
		const path = await heartbeatPath()
		await ensureHeartbeatFile(path)
		await writeFile(path, "x".repeat(MAX_HEARTBEAT_BYTES + 1), "utf8")
		await expect(loadHeartbeatInstructions(path)).rejects.toThrow(/exceeds/)
		await expect(writeHeartbeatFile("x".repeat(MAX_HEARTBEAT_BYTES + 1), path)).rejects.toThrow(/exceeds/)
	})

	it("surfaces read failures other than a missing file", async () => {
		const path = await heartbeatPath()
		await ensureHeartbeatFile(path)
		await expect(loadHeartbeatInstructions(dirname(path))).rejects.toThrow()
	})
})
