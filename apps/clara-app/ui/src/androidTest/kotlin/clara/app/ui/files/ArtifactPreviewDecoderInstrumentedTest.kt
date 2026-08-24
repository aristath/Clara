package clara.app.ui.files

import android.content.Context
import android.graphics.Bitmap
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import clara.app.system.files.DownloadedFile
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

@RunWith(AndroidJUnit4::class)
class ArtifactPreviewDecoderInstrumentedTest {
	@Test
	fun decodesARealImageFromVerifiedLocalBytes() = runBlocking {
		val context = ApplicationProvider.getApplicationContext<Context>()
		val file = File(context.cacheDir, "clara-downloads/decoder/preview.png")
		file.parentFile!!.mkdirs()
		file.outputStream().use { output ->
			Bitmap.createBitmap(4, 3, Bitmap.Config.ARGB_8888).compress(Bitmap.CompressFormat.PNG, 100, output)
		}
		val download = DownloadedFile(file, "preview.png", "image/png", file.length(), "0".repeat(64))

		val image = ArtifactPreviewDecoder.decode(download)

		assertEquals(4, image?.width)
		assertEquals(3, image?.height)
	}
}
