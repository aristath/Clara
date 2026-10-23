import type { RequestHandler } from "$lib/server/http-kit"
import { POST as play, DELETE as stop } from "../route"

/** Manual replay requests are scoped to their playback ID. */
export const POST: RequestHandler = play
export const DELETE: RequestHandler = stop
