import { build } from "vite"
import { resolve } from "node:path"
import { writeFirebaseConfig } from "./firebase-config.ts"

const root = resolve(import.meta.dirname, "..")
writeFirebaseConfig(root)
await build({
	configFile: false,
	build: {
		outDir: resolve(root, "apps/clara-ui/web/generated"),
		watch: process.argv.includes("--watch") ? {} : undefined,
		lib: {
			entry: {
				client: resolve(root, "apps/clara-ui/client.js"),
				editor: resolve(root, "apps/clara-ui/editor.js"),
				terminal: resolve(root, "apps/clara-ui/terminal.js"),
				shell: resolve(root, "apps/clara-ui/shell.js"),
				desktop: resolve(root, "apps/clara-ui/desktop.js"),
				notifications: resolve(root, "apps/clara-ui/notifications.js"),
				"firebase-messaging-sw": resolve(root, "apps/clara-ui/notification-worker.js"),
			},
			formats: ["es"],
			fileName: (_format, name) => name + ".min.js",
			cssFileName: "terminal",
		},
		minify: true,
	},
})
