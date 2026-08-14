import type { CapacitorConfig } from "@capacitor/cli"

const serverUrl = process.env.CLARA_ANDROID_SERVER_URL ?? "http://10.0.2.2:3000"

const config: CapacitorConfig = {
	appId: "com.aristath.clara",
	appName: "Clara",
	webDir: "apps/clara-web/dist",
	server: {
		url: serverUrl,
		cleartext: serverUrl.startsWith("http://"),
	},
}

export default config
