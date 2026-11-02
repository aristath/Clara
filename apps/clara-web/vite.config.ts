import { fileURLToPath, URL } from "node:url"
import react from "@vitejs/plugin-react"
import { writeFirebaseConfig } from "../../scripts/firebase-config.ts"

export default () => {
	writeFirebaseConfig(fileURLToPath(new URL("../../", import.meta.url)))
	const apiProxy = {
		"/api/desktop/ws": {
			target: "http://127.0.0.1:3000",
			ws: true,
			changeOrigin: false,
		},
		"/api/terminal/ws": {
			target: "http://127.0.0.1:3000",
			ws: true,
			changeOrigin: false,
		},
		"/api": {
			target: "http://127.0.0.1:3000",
			changeOrigin: true,
		},
	}
	return {
		base: "./",
		plugins: react(),
		resolve: {
			alias: {
				"@": fileURLToPath(new URL("./src", import.meta.url)),
			},
		},
		build: {
			target: "esnext",
			rolldownOptions: {
				input: {
					app: fileURLToPath(new URL("./index.html", import.meta.url)),
					"firebase-messaging-sw": fileURLToPath(new URL("./src/notifications/worker.ts", import.meta.url)),
				},
				output: {
					entryFileNames: (chunk: { name: string }) =>
						chunk.name === "firebase-messaging-sw" ? "firebase-messaging-sw.js" : "assets/[name]-[hash].js",
				},
			},
		},
		server: {
			proxy: apiProxy,
		},
		preview: {
			proxy: apiProxy,
		},
	}
}
