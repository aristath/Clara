import react from "@vitejs/plugin-react"

export default () => {
	const apiProxy = {
		"/api": {
			target: "http://127.0.0.1:3000",
			changeOrigin: true,
		},
	}
	return {
		base: "./",
		plugins: react(),
		build: {
			target: "esnext",
		},
		server: {
			proxy: apiProxy,
		},
		preview: {
			proxy: apiProxy,
		},
	}
}
