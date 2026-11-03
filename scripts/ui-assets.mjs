import { build } from "vite"
import { resolve } from "node:path"

const root = resolve(import.meta.dirname, "..")
await build({
	configFile: false,
	resolve: { alias: { "@": resolve(root, "apps/clara-web/src") } },
	build: {
		outDir: resolve(root, "apps/clara-ui/web/generated"),
		lib: { entry: resolve(root, "apps/clara-ui/client.ts"), formats: ["es"], fileName: () => "client.min.js" },
		minify: true,
	},
})
