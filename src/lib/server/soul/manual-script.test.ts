import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { expect, it } from "vitest"

it("loads the manual SOUL bundle before rejecting invalid arguments, without running the pipeline", () => {
	const root = mkdtempSync(join(tmpdir(), "soul-script-check-"))
	try {
		// Isolate even module initialization from the installed Clara data.
		const preload = join(root, "home.mjs")
		writeFileSync(
			preload,
			`import os from 'node:os'; import { syncBuiltinESMExports } from 'node:module'; os.homedir = () => ${JSON.stringify(root)}; syncBuiltinESMExports();`,
		)
		const result = spawnSync(
			process.execPath,
			["--import", pathToFileURL(preload).href, resolve("scripts/run-soul-update.mjs"), "--invalid-arguments"],
			{ encoding: "utf8", timeout: 15_000 },
		)
		expect(result.error).toBeUndefined()
		expect(result.status).toBe(1)
		expect(result.stderr).toContain("Usage: node scripts/run-soul-update.mjs --user ID")
		expect(result.stderr).not.toContain("ERR_MODULE_NOT_FOUND")
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})
