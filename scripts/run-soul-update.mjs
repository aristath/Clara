#!/usr/bin/env node
// Manual one-shot trigger for the soul update pipeline (ops/verification).
// Runs the same code path as the scheduled job, reading settings from the
// app DB. Exits non-zero on pipeline failure.
//
// The pipeline lives in TypeScript with the repo's extensionless import
// convention, so this script bundles it on the fly with vite (all bare
// imports stay external) and runs the bundle.
//
// Usage: node scripts/run-soul-update.mjs
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { build } from "vite"

const repoRoot = join(import.meta.dirname, "..")
// under the repo root so bare imports (openai, better-sqlite3, ...) resolve
// against the project's node_modules
const tmp = mkdtempSync(join(repoRoot, ".soul-update-"))

try {
	await build({
		configFile: false,
		logLevel: "silent",
		resolve: {
			alias: [
				{
					find: /^@clara\/shared$/,
					replacement: join(repoRoot, "packages", "clara-shared", "src", "index.ts"),
				},
			],
		},
		build: {
			outDir: tmp,
			minify: false,
			sourcemap: false,
			lib: {
				entry: join(repoRoot, "src", "lib", "server", "soul", "update.ts"),
				formats: ["es"],
				fileName: "bundle",
			},
			rollupOptions: {
				// bundle only relative imports; keep node: builtins and every bare
				// specifier (openai, better-sqlite3, @clara/shared, ...) as a
				// runtime import
				external: (id) =>
					id.startsWith("node:") || (!id.startsWith(".") && !id.startsWith("/") && !id.startsWith("file://")),
			},
		},
	})

	const { runSoulUpdate } = await import(join(tmp, "bundle.js"))
	const result = await runSoulUpdate("manual")
	console.log(JSON.stringify(result, null, 2))
} finally {
	rmSync(tmp, { recursive: true, force: true })
}
