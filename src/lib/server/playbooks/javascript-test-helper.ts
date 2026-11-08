import { execFileSync } from "node:child_process"
import { resolve } from "node:path"

/** Execute real helper source through Go; this executable is built only for tests. */
export function runJavascriptHelper(filename: string, cwd: string, env: Record<string, string | undefined>): string {
	return execFileSync(resolve(".bin/test-javascript"), [], {
		input: JSON.stringify({ filename, cwd, env }),
		encoding: "utf8",
		stdio: ["pipe", "pipe", "pipe"],
	})
}
