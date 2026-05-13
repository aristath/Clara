import { json } from "@sveltejs/kit"

export async function GET() {
	return json({
		port: Number(process.env.CLARA_VNC_NOVNC_PORT || process.env.CLARA_BROWSER_NOVNC_PORT || 6080),
		path: "/vnc.html",
		display: process.env.DISPLAY || process.env.CLARA_VNC_DISPLAY || process.env.CLARA_BROWSER_DISPLAY || "",
		headless: process.env.CLARA_BROWSER_HEADLESS !== "false",
	})
}
