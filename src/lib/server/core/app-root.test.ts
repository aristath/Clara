import { mkdtempSync, rmSync } from "node:fs"
import { mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { appRoot, findAppRoot } from "./app-root"

const tempRoots: string[] = []

afterEach(() => {
	vi.unstubAllEnvs()
	for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("app root resolution", () => {
	it("finds the nearest app root containing package.json and scripts", () => {
		const root = mkdtempSync(join(tmpdir(), "assistant-app-root-"))
		tempRoots.push(root)
		mkdirSync(join(root, "scripts"), { recursive: true })
		mkdirSync(join(root, "src", "lib", "server"), { recursive: true })
		writeFileSync(join(root, "package.json"), '{"name":"assistant"}')

		expect(findAppRoot(join(root, "src", "lib", "server"))).toBe(root)
	})

	it("honors an explicit ASSISTANT_APP_ROOT override", () => {
		const root = mkdtempSync(join(tmpdir(), "assistant-app-root-override-"))
		tempRoots.push(root)
		vi.stubEnv("ASSISTANT_APP_ROOT", root)

		expect(appRoot()).toBe(root)
	})
})
