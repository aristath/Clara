import { fileURLToPath, URL } from "node:url"
import react from "@vitejs/plugin-react"

export default () => {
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
					comicPlayer: fileURLToPath(new URL("./comic-player.html", import.meta.url)),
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
