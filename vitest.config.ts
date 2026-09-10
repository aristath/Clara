import { defineConfig, mergeConfig } from "vitest/config"
import viteConfig from "./vite.config"

export default mergeConfig(
	viteConfig,
	defineConfig({
		test: {
			setupFiles: ["./vitest.setup.ts"],
			include: [
				"src/**/*.{test,spec}.ts",
				"apps/clara-web/src/**/*.{test,spec}.{ts,tsx}",
				"packages/*/src/**/*.{test,spec}.ts",
			],
			environment: "node",
			coverage: {
				provider: "v8",
				reporter: ["text", "lcov"],
				include: [
					"src/**/*.{ts,tsx}",
					"apps/clara-web/src/**/*.{ts,tsx}",
					"packages/*/src/**/*.ts",
					"scripts/**/*.ts",
				],
				exclude: ["**/*.{test,spec}.{ts,tsx}", "**/*.d.ts"],
			},
		},
	}),
)
