import { build } from "vite"
import { resolve } from "node:path"
import { writeFirebaseConfig } from "./firebase-config.ts"

const root = resolve(import.meta.dirname, "..")
writeFirebaseConfig(root)
await build({
	configFile: false,
	resolve: { alias: { "@": resolve(root, "apps/clara-web/src") } },
	build: {
		outDir: resolve(root, "apps/clara-ui/web/generated"),
		lib: {
			entry: {
				client: resolve(root, "apps/clara-ui/client.ts"),
				editor: resolve(root, "apps/clara-ui/editor.ts"),
				terminal: resolve(root, "apps/clara-ui/terminal.ts"),
				shell: resolve(root, "apps/clara-ui/shell.ts"),
				desktop: resolve(root, "apps/clara-ui/desktop.ts"),
				notifications: resolve(root, "apps/clara-ui/notifications.ts"),
				"firebase-messaging-sw": resolve(root, "apps/clara-ui/notification-worker.ts"),
			},
			formats: ["es"],
			fileName: (_format, name) => name + ".min.js",
			cssFileName: "terminal",
		},
		minify: true,
	},
})
