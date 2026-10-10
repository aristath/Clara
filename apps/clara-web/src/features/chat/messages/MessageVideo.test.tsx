// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server"
import { expect, it } from "vitest"
import { MessageVideo } from "./MessageVideo"

it("renders the owned video URL with native playback controls and a download link", () => {
	const markup = renderToStaticMarkup(
		<MessageVideo
			part={{
				type: "video",
				assetId: "video-1",
				filename: "video.mp4",
				mimeType: "video/mp4",
				url: "https://wrong.invalid/file",
				alt: "Clara waves",
			}}
		/>,
	)
	const container = document.createElement("div")
	container.innerHTML = markup
	const video = container.querySelector("video")!
	expect(video.getAttribute("src")).toBe("/api/assets/video-1")
	expect(video.hasAttribute("controls")).toBe(true)
	expect(video.hasAttribute("playsinline")).toBe(true)
	expect(container.querySelector("a")!.getAttribute("download")).toBe("video.mp4")
})
