import { fork } from "node:child_process"
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

describe("exclusive memory publication", () => {
	it("publishes one complete record when separate processes race to create the same file", async () => {
		const directory = mkdtempSync(join(tmpdir(), "clara-atomic-race-"))
		const script = join(directory, "writer.mjs")
		const target = join(directory, "memory.md")
		const atomicUrl = new URL("./atomic.ts", import.meta.url).href
		writeFileSync(
			script,
			`import { writeAtomicFile } from ${JSON.stringify(atomicUrl)};
process.on('message', ({path, text}) => {
  try { writeAtomicFile(path, text, true); process.send({ok: true}); }
  catch(error) { process.send({ok: false, code: error.code}); }
  process.disconnect();
});
process.send({ready: true});`,
		)
		const children = Array.from({ length: 4 }, () =>
			fork(script, [], {
				stdio: ["ignore", "ignore", "ignore", "ipc"],
				execArgv: ["--experimental-strip-types"],
			}),
		)
		try {
			await Promise.all(
				children.map(
					(child) =>
						new Promise<void>((resolve, reject) => {
							child.once("error", reject)
							child.once("message", () => resolve())
						}),
				),
			)
			const outcomes = children.map(
				(child) =>
					new Promise<{ ok: boolean; code?: string }>((resolve, reject) => {
						child.once("error", reject)
						child.once("message", (result) => resolve(result as { ok: boolean; code?: string }))
					}),
			)
			const payloads = children.map((_child, index) => `Memory ${index}\n${"Exact testimony\n".repeat(10000)}`)
			children.forEach((child, index) => child.send({ path: target, text: payloads[index] }))
			const results = await Promise.all(outcomes)
			expect(results.filter((result) => result.ok)).toHaveLength(1)
			expect(results.filter((result) => !result.ok).every((result) => result.code === "EEXIST")).toBe(true)
			expect(payloads).toContain(readFileSync(target, "utf8"))
			expect(readdirSync(directory).filter((name) => name.endsWith(".tmp"))).toHaveLength(0)
		} finally {
			children.forEach((child) => child.kill())
			rmSync(directory, { recursive: true, force: true })
		}
	}, 10000)
})
