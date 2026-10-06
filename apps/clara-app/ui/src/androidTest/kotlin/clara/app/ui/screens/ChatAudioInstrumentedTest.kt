package clara.app.ui.screens

import android.net.Uri
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import clara.app.system.chat.ChatPart
import clara.app.system.data.ClaraDataSource
import clara.app.system.data.ClaraRepository
import clara.app.system.files.DownloadedFile
import clara.app.system.files.PendingUpload
import clara.app.system.files.RemoteFile
import clara.app.ui.design.ClaraTheme
import clara.app.ui.files.ChatAttachmentUiActions
import clara.app.ui.voice.AndroidVoiceNotePlayer
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.atomic.AtomicInteger

class ChatAudioInstrumentedTest {
	@get:Rule
	val compose = createComposeRule()

	@Test
	fun generatedSpeechDownloadsAfterReconnectAndPlaysFromCacheOffline() {
		val connected = mutableStateOf(false)
		val downloads = AtomicInteger()
		val opens = AtomicInteger()
		val context = ApplicationProvider.getApplicationContext<android.content.Context>()
		val file = File.createTempFile("clara-speech-", ".wav", context.cacheDir)
		val samples = 24_000 * 10
		val bytes = ByteBuffer.allocate(44 + samples * 2).order(ByteOrder.LITTLE_ENDIAN)
		bytes.put("RIFF".toByteArray()).putInt(bytes.capacity() - 8).put("WAVEfmt ".toByteArray())
		bytes.putInt(16).putShort(1).putShort(1).putInt(24_000).putInt(48_000).putShort(2).putShort(16)
		bytes.put("data".toByteArray()).putInt(samples * 2)
		file.writeBytes(bytes.array())
		val download = DownloadedFile(file, "clara.wav", "audio/wav", file.length(), "0".repeat(64))
		val source = object : ClaraDataSource by FakePrimarySource() {
			override suspend fun download(remote: RemoteFile, expectedSha256: String?): DownloadedFile {
				assertEquals("speech-1", remote.key)
				downloads.incrementAndGet()
				return download
			}
		}
		val actions = object : ChatAttachmentUiActions {
			override suspend fun stageAttachment(uri: Uri, declaredMimeType: String?, chatSessionId: String?): PendingUpload = error("unused")
			override suspend fun pendingUploads(chatSessionId: String?): List<PendingUpload> = emptyList()
			override suspend fun discardUpload(uploadId: String) = Unit
			override suspend fun decodePreview(download: DownloadedFile): ImageBitmap = error("Audio is not an image")
			override fun open(download: DownloadedFile) { opens.incrementAndGet() }
		}
		val player = AndroidVoiceNotePlayer()
		try {
			compose.setContent {
				ClaraTheme { ChatAudioPart(ClaraRepository(source), ChatPart.Audio("speech-1", "clara.wav", "audio/wav", "Hello"), actions, connected.value, player) }
			}
			compose.onNodeWithContentDescription("Play clara.wav").assertIsNotEnabled()
			assertEquals(0, downloads.get())
			compose.runOnIdle { connected.value = true }
			compose.waitUntil(5_000) { downloads.get() == 1 }
			compose.waitForIdle()
			compose.onNodeWithContentDescription("Play clara.wav").assertIsEnabled().performClick()
			compose.waitUntil(5_000) { player.state.value.playing }
			compose.onNodeWithContentDescription("Pause clara.wav").performClick()
			assertEquals(10_000, player.state.value.durationMs)
			compose.runOnIdle { connected.value = false }
			compose.onNodeWithContentDescription("Play clara.wav").performClick()
			compose.waitUntil(5_000) { player.state.value.playing }
			compose.onNodeWithText("Transcript").performClick()
			compose.onNodeWithText("Hello").assertIsDisplayed()
			compose.onNodeWithText("Open audio").performClick()
			assertEquals(1, opens.get())
			assertEquals(1, downloads.get())
		} finally {
			compose.runOnIdle { player.close() }
			file.delete()
		}
	}
}
