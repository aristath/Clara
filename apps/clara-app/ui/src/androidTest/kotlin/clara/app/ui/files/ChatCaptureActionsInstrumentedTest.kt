package clara.app.ui.files

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import androidx.core.content.FileProvider
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import androidx.test.uiautomator.By
import androidx.test.uiautomator.Until
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.Rule
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.TimeUnit

class ChatCaptureActionsInstrumentedTest {
	private val context = ApplicationProvider.getApplicationContext<android.content.Context>()
	@get:Rule
	val cameraPermission: GrantPermissionRule = GrantPermissionRule.grant(Manifest.permission.CAMERA)

	@Test
	fun photoCaptureTargetsArePrivateRestorableAndDiscardable() {
		val store = PhotoCaptureStore(context)
		val target = store.create()

		assertEquals("content", target.uri.scheme)
		assertEquals("${context.packageName}.files", target.uri.authority)
		assertTrue(File(target.path).canonicalPath.startsWith(File(context.cacheDir, "clara-captures").canonicalPath))
		assertEquals(target, store.restore(target.path))
		assertNull(store.restore(File(context.filesDir, "outside.jpg").absolutePath))

		store.discard(target.path)
		assertFalse(File(target.path).exists())
		assertNull(store.restore(target.path))
	}

	@Test
	fun pendingTextReviewSurvivesRecreationAndEditsUntilExplicitlyDiscarded() =
		runBlocking {
			val store = TextContextReviewStore(context)
			val original = TextContextReview("Review QR code", "QR code", "android_qr", "first", 1234)
			val id = store.save(original)

			assertEquals(original, TextContextReviewStore(context).load(id))
			store.updateText(id, "reviewed")
			assertEquals("reviewed", TextContextReviewStore(context).load(id)?.text)

			assertTrue(store.discard(id))
			assertNull(store.load(id))
			assertTrue(store.discard(id))
			assertTrue(store.discard("not-a-review-id"))
		}

	@Test
	fun bundledEnglishAndGreekOcrRunsEntirelyOnDevice() =
		runBlocking {
			val captureRoot = File(context.cacheDir, "clara-captures").apply { mkdirs() }
			val imageFile = File(captureRoot, "ocr-fixture-${System.nanoTime()}.png")
			val bitmap = Bitmap.createBitmap(2200, 700, Bitmap.Config.ARGB_8888)
			val canvas = Canvas(bitmap)
			canvas.drawColor(Color.WHITE)
			val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
				color = Color.BLACK
				textSize = 150f
				typeface = android.graphics.Typeface.create(android.graphics.Typeface.SANS_SERIF, android.graphics.Typeface.BOLD)
			}
			canvas.drawText("CLARA ANDROID 2026", 80f, 260f, paint)
			canvas.drawText("ΚΑΛΗΜΕΡΑ ΚΛΑΡΑ", 80f, 520f, paint)
			FileOutputStream(imageFile).use { output -> assertTrue(bitmap.compress(Bitmap.CompressFormat.PNG, 100, output)) }
			bitmap.recycle()
			val uri = FileProvider.getUriForFile(context, "${context.packageName}.files", imageFile)
			val progress = mutableListOf<Pair<Int, Int>>()
			try {
				val page = AndroidChatOcrActions(context).recognize(listOf(uri)) { completed, total -> progress += completed to total }.single()
				val normalized = page.text.uppercase()
				assertTrue(page.text, normalized.contains("CLARA"))
				assertTrue(page.text, normalized.contains("ANDROID"))
				assertTrue(page.text, normalized.contains("ΚΑΛΗΜΕΡΑ"))
				assertTrue(page.confidence > 0)
				assertEquals(listOf(0 to 1, 1 to 1), progress)
			} finally {
				imageFile.delete()
			}
		}

	@Test
	fun multiPageOcrReviewPreservesPageBoundaries() {
		assertEquals(
			"Page 1\nFirst\n\nPage 3\nThird",
			reviewedOcrText(listOf(OcrPage(1, "First", 90), OcrPage(2, "", 0), OcrPage(3, "Third", 80))),
		)
	}

	@Test
	fun fullResolutionCameraContractReturnsARealPrivatePhoto() {
		PhotoCaptureFixtureActivity.results.clear()
		context.startActivity(Intent(context, PhotoCaptureFixtureActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
		val device = androidx.test.uiautomator.UiDevice.getInstance(InstrumentationRegistry.getInstrumentation())
		assertTrue(device.wait(Until.hasObject(By.pkg("com.android.camera2").depth(0)), 10_000))
		val shutter = device.wait(Until.findObject(By.res("com.android.camera2", "shutter_button")), 10_000)
		assertTrue("Camera shutter was not available", shutter != null)
		shutter.click()
		val done = device.wait(Until.findObject(By.res("com.android.camera2", "done_button")), 10_000)
		assertTrue("Camera confirmation was not available", done != null)
		done.click()

		val result = PhotoCaptureFixtureActivity.results.poll(15, TimeUnit.SECONDS)
		assertTrue("Camera did not return a result", result != null)
		assertTrue(result!!.saved)
		assertTrue(result.bytes > 0L)
		val file = File(requireNotNull(result.path))
		assertTrue(file.isFile)
		assertTrue(file.canonicalPath.startsWith(File(context.cacheDir, "clara-captures").canonicalPath))
		file.delete()
	}

	@Test
	fun maintainedDocumentScannerContractLaunchesAndCancelsCleanly() {
		DocumentScannerFixtureActivity.results.clear()
		context.startActivity(Intent(context, DocumentScannerFixtureActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
		val device = androidx.test.uiautomator.UiDevice.getInstance(InstrumentationRegistry.getInstrumentation())
		val opened = device.wait(Until.hasObject(By.pkg("com.google.android.gms").depth(0)), 30_000)
		if (!opened) {
			val early = DocumentScannerFixtureActivity.results.poll()
			assertTrue("Document scanner did not open: ${early?.error ?: "no result"}", false)
		}
		val systemCancel = device.wait(Until.findObject(By.text("Cancel")), 20_000)
		var result: DocumentScannerContractResult? = null
		if (systemCancel != null) systemCancel.click() else device.pressBack()
		for (attempt in 0 until 3) {
			result = DocumentScannerFixtureActivity.results.poll(4, TimeUnit.SECONDS)
			if (result != null) break
			device.pressBack()
		}
		assertTrue("Document scanner did not return cancellation", result != null)
		assertNull(result?.error)
		assertTrue(result?.resultCode != Activity.RESULT_OK)
	}
}
