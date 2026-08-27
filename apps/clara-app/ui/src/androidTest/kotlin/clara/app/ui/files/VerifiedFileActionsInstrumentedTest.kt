package clara.app.ui.files

import android.content.Context
import android.content.Intent
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import clara.app.system.files.DownloadedFile
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

@RunWith(AndroidJUnit4::class)
class VerifiedFileActionsInstrumentedTest {
	@Test
	fun providerReadsOnlyVerifiedDownloadCacheFiles() {
		val context = ApplicationProvider.getApplicationContext<Context>()
		val bytes = "verified Clara file".toByteArray()
		val file = File(context.cacheDir, "clara-downloads/test/document.txt")
		file.parentFile!!.mkdirs()
		file.writeBytes(bytes)
		val download = DownloadedFile(file, "document.txt", "text/plain", bytes.size.toLong(), "0".repeat(64))

		val uri = VerifiedFileActions.contentUri(context, download)

		assertEquals("content", uri.scheme)
		assertEquals("${context.packageName}.files", uri.authority)
		assertTrue(context.contentResolver.openInputStream(uri)!!.use { it.readBytes().contentEquals(bytes) })
	}

	@Test
	fun openAndShareGrantReadOnlyAccessWithTheCorrectMimeType() {
		val context = ApplicationProvider.getApplicationContext<Context>()
		val file = File(context.cacheDir, "clara-downloads/test/image.png")
		file.parentFile!!.mkdirs()
		file.writeBytes(byteArrayOf(1, 2, 3))
		val download = DownloadedFile(file, "image.png", "image/png; profile=srgb", 3, "0".repeat(64))

		val open = VerifiedFileActions.openIntent(context, download)
		val share = VerifiedFileActions.shareIntent(context, download)

		assertEquals(Intent.ACTION_VIEW, open.action)
		assertEquals("image/png", open.type)
		assertTrue(open.resolveActivity(context.packageManager) != null)
		assertTrue(open.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION != 0)
		assertEquals(Intent.ACTION_SEND, share.action)
		assertEquals("image/png", share.type)
		assertEquals(open.data, share.getParcelableExtra(Intent.EXTRA_STREAM, android.net.Uri::class.java))
		assertTrue(share.flags and Intent.FLAG_GRANT_WRITE_URI_PERMISSION == 0)
	}

	@Test
	fun rejectsFilesOutsideTheVerifiedDownloadDirectory() {
		val context = ApplicationProvider.getApplicationContext<Context>()
		val file = File(context.cacheDir, "private-draft.txt").apply { writeText("draft") }
		val download = DownloadedFile(file, "private-draft.txt", "text/plain", file.length(), "0".repeat(64))

		assertThrows(IllegalArgumentException::class.java) { VerifiedFileActions.contentUri(context, download) }
	}
}
