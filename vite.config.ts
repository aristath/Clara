import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"

const root = dirname(fileURLToPath(import.meta.url))

export default defineConfig({
	build: {
		ssr: "src/server/index.ts",
		target: "es2023",
		outDir: "build",
		emptyOutDir: true,
		sourcemap: true,
		rollupOptions: {
			output: {
				entryFileNames: "index.js",
				chunkFileNames: "chunks/[name]-[hash].js",
			},
		},
	},
	resolve: {
		alias: {
			$lib: resolve(root, "src/lib"),
			"@": resolve(root, "apps/clara-web/src"),
		},
	},
	ssr: {
		external: ["jsdom"],
	},
})
