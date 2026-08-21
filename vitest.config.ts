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
		},
	}),
)
