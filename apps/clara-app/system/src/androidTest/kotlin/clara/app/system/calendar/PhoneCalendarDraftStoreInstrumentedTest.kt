package clara.app.system.calendar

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
class PhoneCalendarDraftStoreInstrumentedTest {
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
	fun encryptsReopensAndExplicitlyClearsTheDraft() {
		val draft = PhoneCalendarDraft(setOf("private-calendar-12", "private-calendar-77"))
		val store = PhoneCalendarDraftStore(context)

		assertTrue(store.save(draft))
		val encodedFiles = File(context.filesDir, SensitiveDraftStore.DIRECTORY).listFiles().orEmpty()
		assertEquals(1, encodedFiles.size)
		assertFalse(String(encodedFiles.single().readBytes(), StandardCharsets.UTF_8).contains("private-calendar-12"))
		assertEquals(draft, PhoneCalendarDraftStore(context).load().getOrThrow())
		assertTrue(store.clear())
		assertNull(store.load().getOrThrow())
	}
}
