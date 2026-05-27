import { json } from "$lib/server/http-kit"
import { getAvatarStatus } from "$lib/server/avatar/client"

export async function GET() {
	try {
		return json({ ok: true, status: await getAvatarStatus() })
	} catch (err) {
		return json({ ok: false, status: null, error: errorMessage(err) }, { status: 502 })
	}
}

function errorMessage(err: unknown): string {
	if (err instanceof Error) return err.message
	return String(err)
}
