import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { ensureHeartbeatFile, loadHeartbeatInstructions, MAX_HEARTBEAT_BYTES } from "./heartbeat"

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
	it("creates an empty heartbeat file without replacing existing instructions", async () => {
		const path = await heartbeatPath()
		await ensureHeartbeatFile(path)
		expect(await readFile(path, "utf8")).toBe("")

		await writeFile(path, "Check the garden.\n", "utf8")
		await ensureHeartbeatFile(path)
		expect(await readFile(path, "utf8")).toBe("Check the garden.\n")
	})

	it("returns trimmed instructions and treats a missing file as empty", async () => {
		const path = await heartbeatPath()
		expect(await loadHeartbeatInstructions(path)).toBe("")

		await ensureHeartbeatFile(path)
		await writeFile(path, "\n  Check the garden.  \n", "utf8")
		expect(await loadHeartbeatInstructions(path)).toBe("Check the garden.")
	})

	it("rejects instructions too large to inject safely", async () => {
		const path = await heartbeatPath()
		await ensureHeartbeatFile(path)
		await writeFile(path, "x".repeat(MAX_HEARTBEAT_BYTES + 1), "utf8")
		await expect(loadHeartbeatInstructions(path)).rejects.toThrow(/exceeds/)
	})

	it("surfaces read failures other than a missing file", async () => {
		const path = await heartbeatPath()
		await ensureHeartbeatFile(path)
		await expect(loadHeartbeatInstructions(dirname(path))).rejects.toThrow()
	})
})
