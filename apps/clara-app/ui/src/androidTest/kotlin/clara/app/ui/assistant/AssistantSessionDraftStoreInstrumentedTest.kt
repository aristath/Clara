package clara.app.ui.assistant

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import clara.app.system.chat.ChatPart
import org.junit.Assert.assertEquals
import org.junit.Test

class AssistantSessionDraftStoreInstrumentedTest {
	private val context = ApplicationProvider.getApplicationContext<Context>()

	@Test
	fun unfinishedPromptAndContextSurviveStoreRecreation() {
		val expected =
			AssistantSessionDraft(
				query = "Explain this screen",
				context = ChatPart.ExternalContext("android_assist", "Calendar", text = "Friday 10:00", capturedAt = 1),
			)

		AssistantSessionDraftStore(context).use { store ->
			store.clear()
			store.save(expected)
		}
		AssistantSessionDraftStore(context).use { reopened ->
			assertEquals(expected, reopened.load())
			reopened.clear()
		}
		AssistantSessionDraftStore(context).use { cleared ->
			assertEquals(AssistantSessionDraft(), cleared.load())
		}
	}
}
