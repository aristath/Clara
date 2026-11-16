import { execFileSync } from "node:child_process"
import { resolve } from "node:path"

/** Execute real helper source through Core's native helper entry point. */
export function runJavascriptHelper(filename: string, cwd: string, env: Record<string, string | undefined>): string {
	return execFileSync(resolve(".bin/core-test-owner"), ["--javascript-module", filename], {
		cwd,
		env,
		encoding: "utf8",
		stdio: ["pipe", "pipe", "pipe"],
	})
}

/** Execute bundled helper logic directly in Go, with no JavaScript module. */
export function runNativeHelper(
	family: string,
	definitionDir: string,
	cwd: string,
	env: Record<string, string | undefined>,
): string {
	return execFileSync(resolve(".bin/core-test-owner"), ["--playbook-helper", family, definitionDir], {
		cwd,
		env,
		encoding: "utf8",
		stdio: ["pipe", "pipe", "pipe"],
	})
}
