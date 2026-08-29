package clara.app.ui.screens

import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.StateRestorationTester
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.runComposeUiTest
import androidx.compose.runtime.mutableStateOf
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.UiDevice
import clara.app.system.chat.ChatMsg
import clara.app.system.data.ClaraRepository
import clara.app.ui.components.ChatHeaderAction
import clara.app.ui.design.ClaraTheme
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ChatSessionActionRestorationInstrumentedTest {
	@OptIn(ExperimentalTestApi::class)
	@Test
	fun renameDraftRestoresAndDialogClosesOnlyAfterDurableQueueing() = runComposeUiTest {
		val source = FakePrimarySource(enqueueSuccess = false)
		val repository = ClaraRepository(source)
		val controller = FakeChatController()
		val action = mutableStateOf<ChatHeaderAction?>(ChatHeaderAction.RENAME)
		val restoration = StateRestorationTester(this)
		restoration.setContent {
			ClaraTheme {
				ChatSurface(
					repository,
					controller,
					headerAction = action.value ?: ChatHeaderAction.NONE,
					onHeaderActionHandled = { action.value = null },
				)
			}
		}

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("Rename chat").fetchSemanticsNodes().isNotEmpty() }
		onNode(hasText("Project") and hasSetTextAction()).performTextReplacement("Durable rename")
		runOnIdle { assertEquals("Durable rename", runBlocking { repository.loadDraft(chatRenameDraftKey("session-1")) }) }
		runOnIdle { source.draftSaveSuccess = false }
		onNode(hasText("Durable rename") and hasSetTextAction()).performTextReplacement("Lost rename")
		onNodeWithText("Couldn’t save this rename draft locally. Free storage and try again.").assertIsDisplayed()
		onNode(hasText("Lost rename") and hasSetTextAction()).assertExists()
		runOnIdle {
			assertEquals("Durable rename", runBlocking { repository.loadDraft(chatRenameDraftKey("session-1")) })
			source.draftSaveSuccess = true
		}
		restoration.emulateSaveAndRestore()

		onNode(hasText("Durable rename") and hasSetTextAction()).assertExists()
		UiDevice.getInstance(InstrumentationRegistry.getInstrumentation()).pressBack()
		onAllNodesWithText("Rename chat").assertCountEquals(0)
		runOnIdle { assertEquals("Durable rename", runBlocking { repository.loadDraft(chatRenameDraftKey("session-1")) }) }
		restoration.emulateSaveAndRestore()
		onNode(hasText("Durable rename") and hasSetTextAction()).assertExists()
		onNodeWithText("Save").performClick()
		onNodeWithText("Couldn’t save the rename locally. Try again.").assertExists()
		runOnIdle {
			assertEquals("session-1", controller.activeSessionId)
			assertEquals("Durable rename", runBlocking { repository.loadDraft(chatRenameDraftKey("session-1")) })
			source.enqueueSuccess = true
			source.draftSaveSuccess = false
		}
		onNodeWithText("Save").performClick()
		onNodeWithText("Couldn’t save the rename locally. Try again.").assertExists()
		runOnIdle {
			assertEquals("Durable rename", runBlocking { repository.loadDraft(chatRenameDraftKey("session-1")) })
			assertEquals(0, source.enqueued.size)
			source.draftSaveSuccess = true
		}
		onNodeWithText("Save").performClick()

		onAllNodesWithText("Rename chat").assertCountEquals(0)
		runOnIdle {
			assertNull(runBlocking { repository.loadDraft(chatRenameDraftKey("session-1")) })
			assertEquals("session.rename", source.enqueued.single().first)
		}
	}

	@OptIn(ExperimentalTestApi::class)
	@Test
	fun deleteDoesNotNavigateAwayWhenLocalQueueingFails() = runComposeUiTest {
		val source = FakePrimarySource(enqueueSuccess = false)
		val controller = FakeChatController()
		var action: ChatHeaderAction? = ChatHeaderAction.DELETE
		setContent {
			ClaraTheme {
				ChatSurface(
					ClaraRepository(source),
					controller,
					headerAction = action ?: ChatHeaderAction.NONE,
					onHeaderActionHandled = { action = null },
				)
			}
		}

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("Delete this chat?").fetchSemanticsNodes().isNotEmpty() }
		onNodeWithText("Delete", useUnmergedTree = true).performClick()
		onNodeWithText("Couldn’t save the deletion locally. Try again.").assertExists()
		runOnIdle {
			assertEquals("session-1", controller.activeSessionId)
			source.enqueueSuccess = true
		}
		onNodeWithText("Delete", useUnmergedTree = true).performClick()

		runOnIdle {
			assertNull(controller.activeSessionId)
			assertEquals("session.delete", source.enqueued.single().first)
		}
	}

	@OptIn(ExperimentalTestApi::class)
	@Test
	fun queuedCompactionKeepsContextClearedAfterStateRestoration() = runComposeUiTest {
		val source = FakePrimarySource()
		val repository = ClaraRepository(source)
		val controller = FakeChatController().apply { contextUsage = 1_234 }
		val action = mutableStateOf<ChatHeaderAction?>(ChatHeaderAction.COMPACT)
		val restoration = StateRestorationTester(this)
		restoration.setContent {
			ClaraTheme {
				ChatSurface(
					repository,
					controller,
					headerAction = action.value ?: ChatHeaderAction.NONE,
					onHeaderActionHandled = { action.value = null },
				)
			}
		}

		waitUntil(timeoutMillis = 5_000) { source.enqueued.any { it.first == "session.compact" } }
		runOnIdle {
			assertNull(controller.contextUsage)
			controller.contextUsage = 1_234
		}
		restoration.emulateSaveAndRestore()
		runOnIdle { action.value = ChatHeaderAction.SETTINGS }

		onNodeWithText("Reported after Clara's next reply").assertIsDisplayed()
		onAllNodesWithText("1,234 tokens used", substring = true).assertCountEquals(0)
	}

	@OptIn(ExperimentalTestApi::class)
	@Test
	fun agentChoiceRemainsOpenUntilTheChangeIsDurablyQueued() = runComposeUiTest {
		val source = FakePrimarySource(enqueueSuccess = false)
		var action: ChatHeaderAction? = ChatHeaderAction.CHOOSE_AGENT
		setContent {
			ClaraTheme {
				ChatSurface(
					ClaraRepository(source),
					FakeChatController(),
					headerAction = action ?: ChatHeaderAction.NONE,
					onHeaderActionHandled = { action = null },
				)
			}
		}

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("Agent for this chat").fetchSemanticsNodes().isNotEmpty() }
		onNodeWithText("Default").performClick()
		onNodeWithText("Couldn’t save the agent change locally. Try again.").assertIsDisplayed()
		onNodeWithText("Agent for this chat").assertIsDisplayed()
		runOnIdle { source.enqueueSuccess = true }
		onNodeWithText("Default").performClick()

		onAllNodesWithText("Agent for this chat").assertCountEquals(0)
		runOnIdle { assertEquals("session.agent", source.enqueued.single().first) }
	}

	@OptIn(ExperimentalTestApi::class)
	@Test
	fun rejectedReactionIsReportedAndCanBeRetried() = runComposeUiTest {
		val source = FakePrimarySource(enqueueSuccess = false)
		setContent {
			ClaraTheme {
				ChatSurface(
					ClaraRepository(source),
					FakeChatController(messages = listOf(ChatMsg("42", "assistant", "Answer", 1))),
				)
			}
		}

		onNodeWithContentDescription("Helpful").performClick()
		onNodeWithText("Couldn’t save the reaction locally. Try again.").assertIsDisplayed()
		runOnIdle {
			assertEquals(emptyList<Pair<String, kotlinx.serialization.json.JsonObject>>(), source.enqueued)
			source.enqueueSuccess = true
		}
		onNodeWithContentDescription("Helpful").performClick()

		onAllNodesWithText("Couldn’t save the reaction locally. Try again.").assertCountEquals(0)
		runOnIdle { assertEquals("message.react", source.enqueued.single().first) }
	}

	@OptIn(ExperimentalTestApi::class)
	@Test
	fun editedMessageDraftRestoresAndQueuesAsOneRecoverableAction() = runComposeUiTest {
		val source = FakePrimarySource()
		val repository = ClaraRepository(source)
		val controller =
			FakeChatController(
				messages =
					listOf(
						ChatMsg("41", "user", "Original question", 1),
						ChatMsg("42", "assistant", "Original answer", 2),
					),
				editAndResendSuccess = false,
				editDraftUpdates = source::replaceDrafts,
			)
		val restoration = StateRestorationTester(this)
		restoration.setContent { ClaraTheme { ChatSurface(repository, controller) } }

		runOnIdle { source.draftSaveSuccess = false }
		onNodeWithContentDescription("Edit and resend").performClick()
		onNodeWithText("Couldn’t save this edit draft locally. Free storage and try again.").assertIsDisplayed()
		onAllNodesWithText("Edit and resend").assertCountEquals(0)
		runOnIdle { source.draftSaveSuccess = true }
		onNodeWithContentDescription("Edit and resend").performClick()
		onNode(hasText("Original question") and hasSetTextAction()).performTextReplacement("Durable edited question")
		runOnIdle {
			assertEquals("41", runBlocking { repository.loadDraft(chatEditActiveKey("session-1")) })
			assertEquals("Durable edited question", runBlocking { repository.loadDraft(chatEditDraftKey("session-1", "41")) })
		}
		runOnIdle { source.draftSaveSuccess = false }
		onNode(hasText("Durable edited question") and hasSetTextAction()).performTextReplacement("Current unsaved edited question")
		onNodeWithText("Couldn’t save this edit draft locally. Free storage and try again.").assertIsDisplayed()
		onNode(hasText("Current unsaved edited question") and hasSetTextAction()).assertExists()
		runOnIdle {
			assertEquals("Durable edited question", runBlocking { repository.loadDraft(chatEditDraftKey("session-1", "41")) })
			source.draftSaveSuccess = true
		}
		restoration.emulateSaveAndRestore()

		onNode(hasText("Durable edited question") and hasSetTextAction()).assertIsDisplayed()
		UiDevice.getInstance(InstrumentationRegistry.getInstrumentation()).pressBack()
		onAllNodesWithText("Edit and resend").assertCountEquals(0)
		runOnIdle {
			assertEquals("41", runBlocking { repository.loadDraft(chatEditActiveKey("session-1")) })
			assertEquals("Durable edited question", runBlocking { repository.loadDraft(chatEditDraftKey("session-1", "41")) })
		}
		restoration.emulateSaveAndRestore()
		onNode(hasText("Durable edited question") and hasSetTextAction()).assertIsDisplayed()
		onNodeWithText("Resend").performClick()
		onNodeWithText("Couldn’t save the edited message locally. Try again.").assertIsDisplayed()
		onNodeWithText("Edit and resend").assertIsDisplayed()
		runOnIdle {
			controller.editAndResendSuccess = true
			source.draftSaveSuccess = false
		}
		onNodeWithText("Resend").performClick()
		onNodeWithText("Couldn’t save the edited message locally. Try again.").assertIsDisplayed()
		runOnIdle {
			assertEquals("41", runBlocking { repository.loadDraft(chatEditActiveKey("session-1")) })
			assertEquals("Durable edited question", runBlocking { repository.loadDraft(chatEditDraftKey("session-1", "41")) })
			assertEquals(0, controller.editedResent.size)
			source.draftSaveSuccess = true
		}
		onNodeWithText("Resend").performClick()

		runOnIdle {
			assertEquals(listOf("41" to "Durable edited question"), controller.editedResent)
			assertNull(runBlocking { repository.loadDraft(chatEditActiveKey("session-1")) })
			assertNull(runBlocking { repository.loadDraft(chatEditDraftKey("session-1", "41")) })
		}
	}
}
