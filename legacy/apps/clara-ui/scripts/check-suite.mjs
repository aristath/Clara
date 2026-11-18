import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { resolve } from "node:path"
import { nativeChecks } from "./checks.mjs"
const run = promisify(execFile),
	root = resolve(import.meta.dirname, "../../..")
for (const name of nativeChecks) {
	const result = await run(process.execPath, [resolve(import.meta.dirname, name)], {
		cwd: root,
		timeout: 240000,
		maxBuffer: 4 * 1024 * 1024,
	})
	process.stdout.write(result.stdout)
	process.stderr.write(result.stderr)
}
