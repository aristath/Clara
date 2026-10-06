package clara.app.ui.screens

import android.net.Uri
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.performClick
import clara.app.system.chat.ChatPart
import clara.app.system.data.ClaraDataSource
import clara.app.system.data.ClaraRepository
import clara.app.system.files.DownloadedFile
import clara.app.system.files.PendingUpload
import clara.app.system.files.RemoteFile
import clara.app.ui.design.ClaraTheme
import clara.app.ui.files.ChatAttachmentUiActions
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import java.io.File
import java.util.concurrent.atomic.AtomicInteger

class ChatImagePreviewInstrumentedTest {
	@get:Rule
	val compose = createComposeRule()

	@Test
	fun cachedImageLoadsAfterReconnectAndRemainsOpenableWhenOffline() {
		val connected = mutableStateOf(false)
		val downloads = AtomicInteger()
		val opens = AtomicInteger()
		val download = DownloadedFile(File("preview.png"), "preview.png", "image/png", 1, "0".repeat(64))
		val source = object : ClaraDataSource by FakePrimarySource() {
			override suspend fun download(remote: RemoteFile, expectedSha256: String?): DownloadedFile {
				downloads.incrementAndGet()
				return download
			}
		}
		val actions = object : ChatAttachmentUiActions {
			override suspend fun stageAttachment(uri: Uri, declaredMimeType: String?, chatSessionId: String?): PendingUpload = error("unused")
			override suspend fun pendingUploads(chatSessionId: String?): List<PendingUpload> = emptyList()
			override suspend fun discardUpload(uploadId: String) = Unit
			override suspend fun decodePreview(download: DownloadedFile): ImageBitmap = ImageBitmap(4, 4)
			override fun open(download: DownloadedFile) { opens.incrementAndGet() }
		}
		val repository = ClaraRepository(source)
		compose.setContent {
			ClaraTheme { ChatImagePart(repository, ChatPart.Image("asset-1", "preview.png", "image/png", "Preview"), actions, connected.value) }
		}
		compose.waitForIdle()
		assertEquals(0, downloads.get())
		compose.onAllNodesWithContentDescription("Preview").assertCountEquals(0)
		compose.runOnIdle { connected.value = true }
		compose.waitUntil(5_000) { compose.onAllNodesWithContentDescription("Preview").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithContentDescription("Preview").assertIsDisplayed().performClick()
		assertEquals(1, downloads.get())
		assertEquals(1, opens.get())
		compose.runOnIdle { connected.value = false }
		compose.onNodeWithContentDescription("Preview").assertIsDisplayed().performClick()
		compose.runOnIdle { connected.value = true }
		compose.waitForIdle()
		assertEquals(1, downloads.get())
		assertEquals(2, opens.get())
	}
}
