import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"

const root = dirname(fileURLToPath(import.meta.url))

export default defineConfig({
	resolve: {
		alias: {
			$lib: resolve(root, "src/lib"),
			"@": resolve(root, "apps/clara-ui/src"),
			"@clara/shared": resolve(root, "packages/clara-shared/src"),
		},
	},
	ssr: {
		external: ["jsdom"],
	},
})
