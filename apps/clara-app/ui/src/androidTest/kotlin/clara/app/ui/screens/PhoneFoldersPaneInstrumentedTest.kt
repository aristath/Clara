package clara.app.ui.screens

import android.app.Activity
import android.content.Intent
import android.net.Uri
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextReplacement
import androidx.test.core.app.ApplicationProvider
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.text.AnnotatedString
import clara.app.system.data.ClaraRepository
import clara.app.system.files.DownloadedFile
import clara.app.system.files.LinkedPhoneFolder
import clara.app.system.files.PendingUpload
import clara.app.system.files.PhoneFolderDocument
import clara.app.system.files.PhoneFolderListing
import clara.app.system.files.PhoneFolderState
import clara.app.system.files.RemoteFileSource
import clara.app.system.files.UploadPurpose
import clara.app.ui.design.ClaraTheme
import kotlinx.coroutines.runBlocking
import clara.app.ui.files.PhoneFolderUiActions
import clara.app.ui.files.OpenPhoneFolderContract
import clara.app.ui.files.WorkspaceFileUiActions
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import java.io.File

class PhoneFoldersPaneInstrumentedTest {
	@get:Rule
	val compose = createComposeRule()

	@Test
	fun folderPickerPreservesTheExactAuthorityAndroidReturned() {
		val uri = Uri.parse("content://provider/tree/selected")
		val readOnly =
			OpenPhoneFolderContract().parseResult(
				Activity.RESULT_OK,
				Intent().setData(uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION),
			)

		assertEquals(uri, readOnly?.uri)
		assertEquals(Intent.FLAG_GRANT_READ_URI_PERMISSION, readOnly?.grantedFlags)
	}

	@Test
	fun linkedFolderBrowsesEditsUploadsCreatesRenamesAndDeletesWithoutExtraChrome() {
		val source = FakeSystemSource(mapOf("files.list" to emptyWorkspaceListing()))
		val repository = ClaraRepository(source)
		val actions = FakePhoneFolderActions()
		compose.setContent { ClaraTheme { FilesScreen(repository, EmptyWorkspaceActions, actions, startOnPhone = true) } }

		compose.onNodeWithText("Selected files").performClick()
		compose.waitUntil(5_000) { compose.onAllNodesWithText("notes.txt").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("notes.txt").performClick()
		compose.waitUntil(5_000) { compose.onAllNodesWithText("before").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("before").performTextReplacement("after")
		compose.onNodeWithText("Save to phone").assertIsEnabled().performClick()
		compose.waitUntil(5_000) { actions.text == "after" }
		compose.onNodeWithContentDescription("Back to phone folder").performClick()

		compose.onNodeWithContentDescription("Actions for notes.txt").performClick()
		compose.onNodeWithText("Upload to Clara").performClick()
		compose.waitUntil(5_000) { source.lastUpload != null }
		assertEquals("notes.txt", source.lastUpload?.filename)

		compose.onNodeWithContentDescription("Phone folder actions").performClick()
		compose.onNodeWithText("New text file").performClick()
		compose.onNodeWithText("Name").performTextReplacement("new.md")
		compose.onNodeWithText("Initial contents").performTextReplacement("draft")
		compose.onNodeWithText("Create").performClick()
		compose.waitUntil(5_000) { compose.onAllNodesWithText("new.md").fetchSemanticsNodes().isNotEmpty() }

		compose.onNodeWithContentDescription("Actions for new.md").performClick()
		compose.onNodeWithText("Rename").performClick()
		compose.onNodeWithText("Name").performTextReplacement("renamed.md")
		compose.onNodeWithText("Rename").performClick()
		compose.waitUntil(5_000) { compose.onAllNodesWithText("renamed.md").fetchSemanticsNodes().isNotEmpty() }

		compose.onNodeWithContentDescription("Actions for renamed.md").performClick()
		compose.onNodeWithText("Delete").performClick()
		compose.onNodeWithText("Delete", useUnmergedTree = true).performClick()
		compose.waitUntil(5_000) { actions.documents.none { it.displayName == "renamed.md" } }
	}

	@Test
	fun lostGrantIsExplainedWithoutHidingTheLinkedFolder() {
		val source = FakeSystemSource(emptyMap())
		val repository = ClaraRepository(source)
		val actions = FakePhoneFolderActions()
		actions.folder =
			actions.folder.copy(
				writable = false,
				state = PhoneFolderState.PERMISSION_LOST,
				error = "Android no longer grants access. Choose the folder again to reconnect it.",
			)
		compose.setContent { ClaraTheme { PhoneFoldersPane(repository, "", actions) } }

		compose.onNodeWithText("Access removed").assertIsDisplayed()
		compose.onNodeWithText("Android no longer grants access. Choose the folder again to reconnect it.").assertIsDisplayed()
	}

	@Test
	fun everyPendingPhoneFolderUploadIsRestoredAtTheFolderRoot() {
		val repository = ClaraRepository(FakeSystemSource(emptyMap()))
		val actions = FakePhoneFolderActions()
		actions.pending += actions.pendingUpload("first.txt")
		actions.pending += actions.pendingUpload("second.txt")

		compose.setContent { ClaraTheme { PhoneFoldersPane(repository, "Phone imports", actions) } }

		compose.waitUntil(5_000) { compose.onAllNodesWithText("first.txt").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("first.txt").assertIsDisplayed()
		compose.onNodeWithText("second.txt").assertIsDisplayed()
		compose.onNodeWithText("Uploading to @/Phone imports").assertIsDisplayed()
		compose.onAllNodesWithText("Retry").assertCountEquals(2)
	}

	@Test
	fun cleanTextDraftRestoresReadyToSave() {
		val source = FakeSystemSource(emptyMap())
		val repository = ClaraRepository(source)
		val actions = FakePhoneFolderActions()
		runBlocking { repository.saveSensitiveDraft(
			PHONE_TEXT_ACTIVE_DETAIL,
			"""{"folderId":"folder","uri":"content://phone/root/notes.txt"}""",
		) }
		runBlocking { repository.saveSensitiveDraft(phoneTextDraftKey("content://phone/root/notes.txt"), """{"original":"before","text":"draft"}""") }
		compose.setContent { ClaraTheme { PhoneFoldersPane(repository, "", actions) } }
		compose.waitUntil(5_000) { compose.onAllNodesWithText("draft").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("Save to phone").assertIsEnabled()
	}

	@Test
	fun externallyChangedTextRequiresExplicitConflictResolution() {
		val source = FakeSystemSource(emptyMap())
		val repository = ClaraRepository(source)
		val actions = FakePhoneFolderActions()
		actions.text = "changed elsewhere"
		runBlocking { repository.saveSensitiveDraft(
			PHONE_TEXT_ACTIVE_DETAIL,
			"""{"folderId":"folder","uri":"content://phone/root/notes.txt"}""",
		) }
		runBlocking { repository.saveSensitiveDraft(phoneTextDraftKey("content://phone/root/notes.txt"), """{"original":"before","text":"my draft"}""") }
		compose.setContent { ClaraTheme { PhoneFoldersPane(repository, "", actions) } }
		compose.waitUntil(5_000) { compose.onAllNodesWithText("Use saved draft").fetchSemanticsNodes().isNotEmpty() }
		compose.runOnIdle {
			assertTrue(
				runBlocking { repository.loadSensitiveDraft(phoneTextDraftKey("content://phone/root/notes.txt")) }.orEmpty()
					.contains("\"conflict\":true"),
			)
		}
		compose.onNodeWithText("Save to phone").assertIsNotEnabled()
		compose.onNodeWithText("Use saved draft").performClick()
		compose.onNodeWithText("Save to phone").assertIsEnabled()
	}

	@Test
	fun backOffersToKeepAnUnfinishedEncryptedDraft() {
		val repository = ClaraRepository(FakeSystemSource(emptyMap()))
		val actions = FakePhoneFolderActions()
		compose.setContent { ClaraTheme { PhoneFoldersPane(repository, "", actions) } }

		compose.onNodeWithText("Selected files").performClick()
		compose.waitUntil(5_000) { compose.onAllNodesWithText("notes.txt").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("notes.txt").performClick()
		compose.waitUntil(5_000) { compose.onAllNodesWithText("before").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("before").performTextReplacement("unfinished")
		compose.runOnIdle {
			assertTrue(
				runBlocking { repository.loadSensitiveDraft(phoneTextDraftKey("content://phone/root/notes.txt")) }.orEmpty()
					.contains("unfinished"),
			)
		}
		compose.onNodeWithContentDescription("Back to phone folder").performClick()
		compose.onNodeWithText("Keep changes for later?").assertIsDisplayed()
		compose.onNodeWithText("Keep draft").performClick()
		compose.onNodeWithText("notes.txt").performClick()
		compose.waitUntil(5_000) { compose.onAllNodesWithText("unfinished").fetchSemanticsNodes().isNotEmpty() }
		assertEquals("before", actions.text)
	}

	@Test
	fun editorKeepsCurrentTextVisibleAndCannotDiscardPastStorageFailure() {
		val source = FakeSystemSource(emptyMap())
		val repository = ClaraRepository(source)
		val actions = FakePhoneFolderActions()
		compose.setContent { ClaraTheme { PhoneFoldersPane(repository, "", actions) } }

		compose.onNodeWithText("Selected files").performClick()
		compose.waitUntil(5_000) { compose.onAllNodesWithText("notes.txt").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("notes.txt").performClick()
		compose.waitUntil(5_000) { compose.onAllNodesWithText("before").fetchSemanticsNodes().isNotEmpty() }
		compose.runOnIdle { source.sensitiveDraftSaveSuccess = false }
		compose.onNodeWithText("before").performTextReplacement("current unsaved phone text")
		compose.onNodeWithText("Couldn’t save this phone-file draft securely", substring = true).assertIsDisplayed()
		compose.onNodeWithText("current unsaved phone text").assertIsDisplayed()
		compose.runOnIdle { assertEquals(null, runBlocking { repository.loadSensitiveDraft(phoneTextDraftKey("content://phone/root/notes.txt")) }) }

		compose.runOnIdle { source.sensitiveDraftSaveSuccess = true }
		compose.onNodeWithText("current unsaved phone text").performSemanticsAction(SemanticsActions.SetText) {
			it(AnnotatedString("durable draft"))
		}
		compose.waitUntil(5_000) {
			runBlocking { repository.loadSensitiveDraft(phoneTextDraftKey("content://phone/root/notes.txt")) }.orEmpty().contains("durable draft")
		}
		compose.runOnIdle { source.sensitiveDraftSaveSuccess = false }
		compose.onNodeWithContentDescription("Back to phone folder").performClick()
		compose.onNodeWithText("Discard changes").performClick()
		compose.onAllNodesWithText("Couldn’t discard this phone-file draft securely", substring = true).assertCountEquals(2)
		compose.onNodeWithText("Keep changes for later?").assertIsDisplayed()
		compose.runOnIdle {
			assertTrue(runBlocking { repository.loadSensitiveDraft(phoneTextDraftKey("content://phone/root/notes.txt")) }.orEmpty().contains("durable draft"))
		}
	}

	@Test
	fun saveTimeExternalChangeRequiresExplicitReplacement() {
		val repository = ClaraRepository(FakeSystemSource(emptyMap()))
		val actions = FakePhoneFolderActions()
		compose.setContent { ClaraTheme { PhoneFoldersPane(repository, "", actions) } }

		compose.onNodeWithText("Selected files").performClick()
		compose.waitUntil(5_000) { compose.onAllNodesWithText("notes.txt").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("notes.txt").performClick()
		compose.waitUntil(5_000) { compose.onAllNodesWithText("before").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("before").performTextReplacement("my draft")
		actions.text = "newer external value"
		compose.onNodeWithText("Save to phone").performClick()
		compose.waitUntil(5_000) { compose.onAllNodesWithText("Use saved draft").fetchSemanticsNodes().isNotEmpty() }
		assertEquals("newer external value", actions.text)
		compose.onNodeWithText("Save to phone").assertIsNotEnabled()
		compose.onNodeWithText("Use saved draft").performClick()
		compose.onNodeWithText("Save to phone").performClick()
		compose.waitUntil(5_000) { actions.text == "my draft" }
	}
}

internal class FakePhoneFolderActions : PhoneFolderUiActions {
	var folder = LinkedPhoneFolder("folder", "Selected files", "content://phone/tree/root", true, 1)
	var text = "before"
	val documents =
		mutableListOf(
			document("notes.txt", "text/plain", write = true),
			document("Archive", android.provider.DocumentsContract.Document.MIME_TYPE_DIR, write = true),
		)
	val pending = mutableListOf<PendingUpload>()
	private val stagedRoot = File(ApplicationProvider.getApplicationContext<android.content.Context>().cacheDir, "phone-folder-ui-test")

	override suspend fun link(uri: Uri, grantedFlags: Int): LinkedPhoneFolder = folder
	override suspend fun folders(): List<LinkedPhoneFolder> = listOf(folder)
	override suspend fun unlink(folderId: String) = Unit
	override suspend fun list(folderId: String, directoryUri: String?): PhoneFolderListing =
		PhoneFolderListing(folder, rootDocument(), documents.toList(), truncated = false)
	override suspend fun inspect(folderId: String, documentUri: String): PhoneFolderDocument = documents.first { it.uri == documentUri }
	override suspend fun readText(folderId: String, documentUri: String): String = text
	override suspend fun writeText(folderId: String, documentUri: String, expectedOriginal: String, text: String) {
		if (this.text != expectedOriginal) throw clara.app.system.files.PhoneFolderException("document_changed")
		this.text = text
	}
	override suspend fun createDirectory(folderId: String, parentUri: String, name: String): PhoneFolderDocument =
		document(name, android.provider.DocumentsContract.Document.MIME_TYPE_DIR, write = true).also(documents::add)
	override suspend fun createTextFile(folderId: String, parentUri: String, name: String, content: String): PhoneFolderDocument =
		document(name, "text/plain", write = true).also { documents += it; text = content }
	override suspend fun rename(folderId: String, documentUri: String, name: String): PhoneFolderDocument {
		val index = documents.indexOfFirst { it.uri == documentUri }
		return documents[index].copy(displayName = name, uri = "content://phone/root/$name").also { documents[index] = it }
	}
	override suspend fun delete(folderId: String, documentUri: String) { documents.removeAll { it.uri == documentUri } }
	override suspend fun stageUpload(document: PhoneFolderDocument, workspaceDirectory: String): PendingUpload {
		stagedRoot.mkdirs()
		val file = File(stagedRoot, document.displayName).apply { writeText(text) }
		return PendingUpload(
			file = file,
			source = RemoteFileSource.WORKSPACE,
			purpose = UploadPurpose.PHONE_FOLDER,
			path = document.displayName,
			filename = document.displayName,
			mimeType = document.mimeType,
		).also(pending::add)
	}
	override suspend fun pendingUploads(): List<PendingUpload> = pending.toList()
	override suspend fun discardUpload(uploadId: String) { pending.removeAll { it.uploadId == uploadId } }
	override fun open(document: PhoneFolderDocument) = Unit
	override fun edit(document: PhoneFolderDocument) = Unit
	override fun share(document: PhoneFolderDocument) = Unit

	fun pendingUpload(filename: String): PendingUpload {
		stagedRoot.mkdirs()
		val file = File(stagedRoot, filename).apply { writeText(filename) }
		return PendingUpload(
			file = file,
			source = RemoteFileSource.WORKSPACE,
			purpose = UploadPurpose.PHONE_FOLDER,
			path = filename,
			filename = filename,
			mimeType = "text/plain",
		)
	}

	private fun rootDocument() = document("Selected files", android.provider.DocumentsContract.Document.MIME_TYPE_DIR, write = true, uri = "content://phone/root")

	companion object {
		private fun document(name: String, mime: String, write: Boolean, uri: String = "content://phone/root/$name") =
			PhoneFolderDocument(
				folderId = "folder",
				uri = uri,
				displayName = name,
				mimeType = mime,
				sizeBytes = if (mime == android.provider.DocumentsContract.Document.MIME_TYPE_DIR) null else 6,
				modifiedAt = 1,
				directory = mime == android.provider.DocumentsContract.Document.MIME_TYPE_DIR,
				canWrite = write,
				canCreate = write && mime == android.provider.DocumentsContract.Document.MIME_TYPE_DIR,
				canRename = write,
				canDelete = write,
			)
	}
}

private object EmptyWorkspaceActions : WorkspaceFileUiActions {
	override suspend fun stageUpload(uri: Uri, directory: String, overwrite: Boolean): PendingUpload = error("unused")
	override suspend fun pendingUploads(): List<PendingUpload> = emptyList()
	override suspend fun discardUpload(uploadId: String) = Unit
	override fun open(download: DownloadedFile) = Unit
	override fun share(download: DownloadedFile) = Unit
	override suspend fun export(download: DownloadedFile, destination: Uri) = Unit
}

private fun emptyWorkspaceListing() =
	kotlinx.serialization.json.buildJsonObject {
		put("path", "")
		put("parentPath", kotlinx.serialization.json.JsonNull)
		put("entries", kotlinx.serialization.json.buildJsonArray {})
	}
