package clara.app.ui.files

import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class ChatAttachmentUiActionsTest {
	@Test
	fun `keeps GIFs out of the still-image asset path`() {
		assertTrue(usesStillImageAsset("image/png"))
		assertTrue(usesStillImageAsset("IMAGE/JPEG"))
		assertFalse(usesStillImageAsset("image/gif"))
		assertFalse(usesStillImageAsset("IMAGE/GIF"))
		assertFalse(usesStillImageAsset("video/mp4"))
	}
}
