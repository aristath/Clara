import { serveReactAppPath } from "$lib/server/web/react-app"

export async function GET({ params }: { params: { path?: string } }) {
	return serveReactAppPath(params.path ?? "")
}
