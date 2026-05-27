import { json } from "$lib/server/http-kit"
import { getAvatarStatus, listAvatarExpressions } from "$lib/server/avatar/client"
import { errorMessage } from "$lib/errors"

export async function GET() {
	try {
		const [expressions, status] = await Promise.all([
			listAvatarExpressions(),
			getAvatarStatus().catch(() => null),
		])
		return json({ ok: true, expressions, status })
	} catch (err: unknown) {
		return json({ ok: false, expressions: {}, status: null, error: errorMessage(err) }, { status: 502 })
	}
}
