package clara.app.system.health

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import clara.app.system.security.SensitiveDraftStore
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.nio.charset.StandardCharsets

@RunWith(AndroidJUnit4::class)
class PhoneHealthDraftStoreInstrumentedTest {
	private lateinit var context: Context

	@Before
	fun reset() {
		context = ApplicationProvider.getApplicationContext()
		SensitiveDraftStore.clear(context)
	}

	@After
	fun clean() {
		SensitiveDraftStore.clear(context)
	}

	@Test
	fun encryptsReopensAndExplicitlyClearsTheCompleteDraft() {
		val draft =
			PhoneHealthDraft(
				PhoneHealthConfiguration(
					enabled = true,
					readTypes = setOf("heart_rate"),
					writeTypes = setOf("weight"),
					historyDays = 90,
					retentionDays = 365,
				),
				retentionInput = "",
			)
		val store = PhoneHealthDraftStore(context)

		assertTrue(store.save(draft))
		val encodedFiles = File(context.filesDir, SensitiveDraftStore.DIRECTORY).listFiles().orEmpty()
		assertEquals(1, encodedFiles.size)
		assertFalse(String(encodedFiles.single().readBytes(), StandardCharsets.UTF_8).contains("heart_rate"))
		assertEquals(draft, PhoneHealthDraftStore(context).load().getOrThrow())
		assertTrue(store.clear())
		assertNull(store.load().getOrThrow())
	}
}
