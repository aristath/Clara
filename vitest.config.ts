import { defineConfig, mergeConfig } from "vitest/config"
import viteConfig from "./vite.config"
import { availableParallelism } from "node:os"

export default mergeConfig(
	viteConfig,
	defineConfig({
		test: {
			// Each integration fixture also launches native owners and nested workers.
			maxWorkers: Math.min(4, availableParallelism()),
			setupFiles: ["./vitest.setup.ts"],
			include: [
				"src/**/*.{test,spec}.ts",
				"apps/clara-ui/src/**/*.{test,spec}.ts",
				"packages/*/src/**/*.{test,spec}.ts",
			],
			environment: "node",
			coverage: {
				provider: "v8",
				reporter: ["text", "lcov"],
				include: ["src/**/*.ts", "apps/clara-ui/src/**/*.ts", "packages/*/src/**/*.ts", "scripts/**/*.ts"],
				exclude: ["**/*.{test,spec}.ts", "**/*.d.ts"],
			},
		},
	}),
)
