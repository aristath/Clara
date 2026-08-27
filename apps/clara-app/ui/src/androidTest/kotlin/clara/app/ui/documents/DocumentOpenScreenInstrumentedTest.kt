package clara.app.ui.documents

import androidx.compose.material3.MaterialTheme
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import clara.app.system.files.DownloadedFile
import clara.app.system.files.PreparedPhoneDocument
import clara.app.system.files.RemoteFile
import clara.app.system.files.RemoteFileSource
import org.junit.Rule
import org.junit.Test
import java.io.File

class DocumentOpenScreenInstrumentedTest {
	@get:Rule
	val compose = createComposeRule()

	@Test
	fun reviewExplainsThatDownloadDoesNotOpenOrShareAnything() {
		compose.setContent {
			MaterialTheme {
				DocumentOpenScreen(
					state = DocumentOpenUiState.Review("fingerprint", "workspace", "reports/final.pdf"),
					working = false,
					onClose = {},
					onDecline = {},
					onDownload = {},
					onOpen = {},
				)
			}
		}

		compose.onNodeWithText("reports/final.pdf").assertIsDisplayed()
		compose.onNodeWithText("Download securely").assertIsDisplayed()
		compose.onNodeWithText("Nothing is opened or shared yet.", substring = true).assertIsDisplayed()
	}

	@Test
	fun verifiedReviewShowsOnlyUsefulIdentityAndReadOnlyBoundary() {
		val downloaded = DownloadedFile(File("/unused/final.pdf"), "final.pdf", "application/pdf", 1_572_864, "ab".repeat(32))
		compose.setContent {
			MaterialTheme {
				DocumentOpenScreen(
					state =
						DocumentOpenUiState.Ready(
							"fingerprint",
							PreparedPhoneDocument(RemoteFile(RemoteFileSource.WORKSPACE, "reports/final.pdf"), downloaded),
						),
					working = false,
					onClose = {},
					onDecline = {},
					onDownload = {},
					onOpen = {},
				)
			}
		}

		compose.onNodeWithText("final.pdf").assertIsDisplayed()
		compose.onNodeWithText("application/pdf · 1.5 MB").assertIsDisplayed()
		compose.onNodeWithText("SHA-256 verified").assertIsDisplayed()
		compose.onNodeWithText("temporary read-only access", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Open").assertIsDisplayed()
	}
}
