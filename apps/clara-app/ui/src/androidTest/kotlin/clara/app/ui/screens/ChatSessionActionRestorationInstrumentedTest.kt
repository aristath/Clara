package clara.app.ui.screens

import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.StateRestorationTester
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.runComposeUiTest
import clara.app.system.data.ClaraRepository
import clara.app.ui.components.ChatHeaderAction
import clara.app.ui.design.ClaraTheme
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
		var action: ChatHeaderAction? = ChatHeaderAction.RENAME
		val restoration = StateRestorationTester(this)
		restoration.setContent {
			ClaraTheme {
				ChatSurface(
					repository,
					controller,
					headerAction = action,
					onHeaderActionHandled = { action = null },
				)
			}
		}

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("Rename chat").fetchSemanticsNodes().isNotEmpty() }
		onNode(hasText("Project") and hasSetTextAction()).performTextReplacement("Durable rename")
		runOnIdle { assertEquals("Durable rename", repository.loadDraft(chatRenameDraftKey("session-1"))) }
		restoration.emulateSaveAndRestore()

		onNode(hasText("Durable rename") and hasSetTextAction()).assertExists()
		onNodeWithText("Save").performClick()
		onNodeWithText("Couldn’t save the rename locally. Try again.").assertExists()
		runOnIdle {
			assertEquals("session-1", controller.activeSessionId)
			assertEquals("Durable rename", repository.loadDraft(chatRenameDraftKey("session-1")))
			source.enqueueSuccess = true
		}
		onNodeWithText("Save").performClick()

		onAllNodesWithText("Rename chat").assertCountEquals(0)
		runOnIdle {
			assertNull(repository.loadDraft(chatRenameDraftKey("session-1")))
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
					headerAction = action,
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
}
