package clara.app.ui.assistant

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import clara.app.system.chat.ChatModel
import clara.app.system.chat.ChatPart
import clara.app.ui.screens.FakeChatController
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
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
			assertTrue(store.clear())
			assertTrue(store.save(expected))
		}
		AssistantSessionDraftStore(context).use { reopened ->
			assertEquals(expected, reopened.load())
			assertTrue(reopened.clear())
		}
		AssistantSessionDraftStore(context).use { cleared ->
			assertEquals(AssistantSessionDraft(), cleared.load())
		}
	}

	@Test
	fun activeConversationAndFollowUpSurviveStoreRecreation() {
		val expected =
			AssistantSessionDraft(
				query = "And what about tomorrow?",
				conversationStarted = true,
				sessionId = "assistant-session-42",
			)

		AssistantSessionDraftStore(context).use { store ->
			assertTrue(store.clear())
			assertTrue(store.save(expected))
		}
		AssistantSessionDraftStore(context).use { reopened ->
			assertEquals(expected, reopened.load())
			assertTrue(reopened.clear())
		}
	}

	@Test
	fun activeConversationWithoutAFollowUpIsNotMistakenForAnEmptyDraft() {
		val expected = AssistantSessionDraft(conversationStarted = true, sessionId = "assistant-session-43")

		AssistantSessionDraftStore(context).use { store ->
			assertTrue(store.clear())
			assertTrue(store.save(expected))
		}
		AssistantSessionDraftStore(context).use { reopened ->
			assertEquals(expected, reopened.load())
			assertTrue(reopened.clear())
		}
	}

	@Test
	fun handoffMovesAnUnsentAssistantPromptAndContextIntoTheFullAppDraft() {
		runBlocking {
		val screenContext = ChatPart.ExternalContext("android_assist", "Browser", text = "Visible article", capturedAt = 1)
		ChatModel(context).use { chat ->
			chat.setActiveSession("unrelated-chat")

			assertTrue(
				prepareAssistantHandoff(
					chat,
					AssistantSessionDraft(query = "Summarize this", context = screenContext),
				),
			)

			assertEquals(null, chat.activeSessionId)
			assertEquals("Summarize this", chat.draft())
			assertEquals(listOf(screenContext), chat.draftExternalContexts())
			chat.updateDraft("")
			chat.updateDraftExternalContexts(emptyList())
		}
		}
	}

	@Test
	fun handoffReturnsToTheExactStartedConversationAndKeepsItsFollowUpDraft() {
		runBlocking {
		ChatModel(context).use { chat ->
			chat.setActiveSession("unrelated-chat")

			assertTrue(
				prepareAssistantHandoff(
					chat,
					AssistantSessionDraft(
						query = "Continue here",
						conversationStarted = true,
						sessionId = "assistant-session-42",
					),
				),
			)

			assertEquals("assistant-session-42", chat.activeSessionId)
			assertEquals("Continue here", chat.draft())
			chat.updateDraft("")
			chat.setActiveSession(null)
		}
		}
	}

	@Test
	fun rejectedHandoffKeepsBothOverlayAndFullAppDraftsUnchanged() {
		runBlocking {
		val chat =
			FakeChatController(
				initialExternalContexts = listOf(ChatPart.ExternalContext("android_share", "Existing", text = "Keep", capturedAt = 1)),
				relatedDraftUpdates = { false },
			)

		assertEquals(false, prepareAssistantHandoff(chat, AssistantSessionDraft(query = "Do not lose this")))
		assertEquals("session-1", chat.activeSessionId)
		assertEquals("", chat.draft())
		assertEquals(listOf("Keep"), chat.draftExternalContexts().map(ChatPart.ExternalContext::text))
		}
	}
}
