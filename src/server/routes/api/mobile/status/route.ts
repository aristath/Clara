import { json } from "$lib/server/http-kit"
import { mobileAccessState } from "$lib/server/mobile"
export const GET = () => json(mobileAccessState())
