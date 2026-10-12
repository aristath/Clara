import { useMantineColorScheme } from "@mantine/core"
import { useHref } from "react-router"

export function ComicStripPlayer({ assetId, title = "Clara story" }: { assetId: string; title?: string }) {
	const { colorScheme } = useMantineColorScheme()
	const appRoot = useHref("/")
	const url = new URL(`${appRoot.replace(/\/$/, "")}/comic-player.html`, location.origin)
	url.searchParams.set("asset", assetId)
	url.searchParams.set("theme", colorScheme === "light" ? "light" : "dark")
	return (
		<iframe
			key={`${assetId}:${colorScheme}`}
			src={url.href}
			title={title}
			className="comic-strip-frame"
			allow="autoplay; fullscreen"
			allowFullScreen
			style={{ width: "100%", height: "min(78vh, 800px)", minHeight: 420, border: 0, display: "block" }}
		/>
	)
}
