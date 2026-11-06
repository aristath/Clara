import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { resolve } from "node:path"
import { it, expect } from "vitest"
import { nativeChecks } from "./scripts/checks.mjs"
const run = promisify(execFile)
for (const name of nativeChecks)
	it(
		"native UI: " + name,
		async () => {
			const result = await run(process.execPath, [resolve(import.meta.dirname, "scripts", name)], {
				cwd: resolve(import.meta.dirname, "../.."),
				timeout: 240000,
				maxBuffer: 4 * 1024 * 1024,
			})
			expect(result.stdout).toContain("PASS:")
		},
		250000,
	)
