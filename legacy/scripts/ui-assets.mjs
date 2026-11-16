import { build } from "vite"
import { resolve } from "node:path"
import { writeFirebaseConfig } from "./firebase-config.ts"

const root = resolve(import.meta.dirname, "..")
writeFirebaseConfig(root)
const outputIndex = process.argv.indexOf("--out-dir")
if (outputIndex !== -1 && !process.argv[outputIndex + 1]) throw new Error("--out-dir requires a directory")
const watching = process.argv.includes("--watch")
await build({
	configFile: false,
	build: {
		outDir:
			outputIndex === -1 ? resolve(root, "apps/clara-ui/web/generated") : resolve(process.argv[outputIndex + 1]),
		emptyOutDir: !watching,
		watch: watching ? {} : undefined,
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
