import { mkdtempSync, rmSync } from "node:fs"
import { mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { findAppRoot } from "./app-root"

const tempRoots: string[] = []

afterEach(() => {
	vi.unstubAllEnvs()
	for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("app root resolution", () => {
	it("finds the nearest app root containing package.json and scripts", () => {
		const root = mkdtempSync(join(tmpdir(), "clara-app-root-"))
		tempRoots.push(root)
		mkdirSync(join(root, "scripts"), { recursive: true })
		mkdirSync(join(root, "src", "lib", "server"), { recursive: true })
		writeFileSync(join(root, "package.json"), '{"name":"clara"}')

		expect(findAppRoot(join(root, "src", "lib", "server"))).toBe(root)
	})
})
