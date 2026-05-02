import { json } from "@sveltejs/kit"

export async function GET() {
	return json({
		port: Number(process.env.ASSISTANT_BROWSER_NOVNC_PORT || 6080),
		path: "/vnc.html",
		display: process.env.DISPLAY || process.env.ASSISTANT_BROWSER_DISPLAY || "",
		headless: process.env.ASSISTANT_BROWSER_HEADLESS !== "false",
	})
}
