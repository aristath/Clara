package clara.app.system.context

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
class PhonePlaceDraftStoreInstrumentedTest {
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
	fun encryptsReopensAndExplicitlyClearsIncompletePlaceInput() {
		val draft =
			PhonePlaceDraft(
				id = "11111111-1111-4111-8111-111111111111",
				isNew = false,
				nameInput = "Private home",
				latitudeInput = "37.",
				longitudeInput = "",
				radiusInput = "-",
				enabled = true,
			)
		val store = PhonePlaceDraftStore(context)

		assertTrue(store.save(draft))
		val encodedFiles = File(context.filesDir, SensitiveDraftStore.DIRECTORY).listFiles().orEmpty()
		assertEquals(1, encodedFiles.size)
		assertFalse(String(encodedFiles.single().readBytes(), StandardCharsets.UTF_8).contains("Private home"))
		assertEquals(draft, PhonePlaceDraftStore(context).load().getOrThrow())
		assertTrue(store.clear())
		assertNull(store.load().getOrThrow())
	}
}
