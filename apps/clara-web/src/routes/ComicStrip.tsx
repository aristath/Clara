import { Button, Stack } from "@mantine/core"
import { useSearchParams, Link } from "react-router"
import { ComicStripPlayer } from "../features/comic-strip/ComicStripPlayer"

export function ComicStrip() {
	const [params] = useSearchParams()
	const assetId = params.get("asset")
	return (
		<Stack>
			<Button component={Link} to="/media" variant="subtle" style={{ alignSelf: "start" }}>
				Back to media
			</Button>
			{assetId && <ComicStripPlayer assetId={assetId} />}
		</Stack>
	)
}
