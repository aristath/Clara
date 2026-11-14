import { defineConfig, mergeConfig } from "vitest/config"
import viteConfig from "./vite.config"

// Real browser end-to-end tests (Playwright + disposable Go processes). Kept out of the
// default `vitest run` (which only picks up *.test.ts / *.spec.ts) because they boot
// a browser and an HTTP server. Run with `npm run test:e2e`.
export default mergeConfig(
	viteConfig,
	defineConfig({
		test: {
			include: ["src/**/*.e2e.ts", "apps/**/*.e2e.ts"],
			environment: "node",
			testTimeout: 60_000,
			hookTimeout: 120_000,
			pool: "forks",
			fileParallelism: false,
		},
	}),
)
