package clara.app.ui.screens

import android.net.Uri
import android.os.Looper
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsNotDisplayed
import androidx.compose.ui.test.assertIsNotFocused
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performImeAction
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import clara.app.system.chat.ChatController
import clara.app.system.chat.ChatDelivery
import clara.app.system.chat.ChatMsg
import clara.app.system.chat.ChatPart
import clara.app.system.chat.ChatSession
import clara.app.system.data.ClaraDataSource
import clara.app.system.data.ClaraRepository
import clara.app.system.data.QueuedChange
import clara.app.system.data.QueuedChangeStatus
import clara.app.system.files.DownloadedFile
import clara.app.system.files.PendingUpload
import clara.app.system.files.RemoteFile
import clara.app.system.files.UploadResult
import clara.app.system.service.ConnectionSnapshot
import clara.app.system.sync.LOCAL_REACTION_SESSION_ID
import clara.app.ui.design.ClaraTheme
import clara.app.ui.components.ChatHeaderAction
import clara.app.ui.components.ChatHeaderMenu
import clara.app.ui.components.ChatHeaderState
import clara.app.ui.components.ClaraShell
import clara.app.ui.navigation.NavigationState
import clara.app.ui.files.ChatAttachmentUiActions
import clara.app.ui.files.AttachmentCandidate
import clara.app.ui.files.ChatOcrActions
import clara.app.ui.files.DocumentScanSelection
import clara.app.ui.files.OcrPage
import clara.app.ui.files.TextContextReview
import clara.app.ui.files.TextReviewStore
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.UiDevice
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.LocalTime
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class PrimaryScreensInstrumentedTest {
	@get:Rule
	val compose = createComposeRule()

	@Test
	fun chatRendersMarkdownForUserAndClaraMessages() {
		val controller =
			FakeChatController(
				messages =
					listOf(
						ChatMsg("markdown-user", "user", "### My heading\n\nA **strong** point.", 1),
						ChatMsg("markdown-clara", "assistant", "### Clara heading\n\n- First\n- Second", 2),
					),
			)
		compose.setContent { ChatTestApp(ClaraRepository(FakePrimarySource()), controller) }

		compose.waitUntil(5_000) {
			compose.onAllNodesWithText("My heading").fetchSemanticsNodes().isNotEmpty() &&
				compose.onAllNodesWithText("Clara heading").fetchSemanticsNodes().isNotEmpty()
		}
		val heading = SemanticsMatcher.expectValue(SemanticsProperties.Heading, Unit)
		compose.onNode(hasText("My heading") and heading).assertIsDisplayed()
		compose.onNode(hasText("Clara heading") and heading).assertIsDisplayed()
		compose.onNodeWithText("strong", substring = true).assertIsDisplayed()
		compose.onNodeWithText("First").assertIsDisplayed()
		compose.onAllNodesWithText("### My heading").assertCountEquals(0)
		compose.onAllNodesWithText("### Clara heading").assertCountEquals(0)
	}

	@Test
	fun chatHistoryLoadingNeverBlocksTheAndroidMainThread() {
		val releaseLoad = CountDownLatch(1)
		val loadedOnMain = AtomicBoolean(true)
		val controller =
			FakeChatController(
				messagesLoader = {
					loadedOnMain.set(Looper.myLooper() == Looper.getMainLooper())
					releaseLoad.await(5, TimeUnit.SECONDS)
					listOf(ChatMsg("history", "assistant", "History loaded", 1))
				},
			)

		compose.setContent { ChatTestApp(ClaraRepository(FakePrimarySource()), controller) }

		compose.onNodeWithContentDescription("Loading chat history").assertIsDisplayed()
		assertFalse(loadedOnMain.get())
		releaseLoad.countDown()
		compose.waitUntil(5_000) { compose.onAllNodesWithText("History loaded").fetchSemanticsNodes().isNotEmpty() }
	}

	@Test
	fun chatHistoryFinishesWhileMirrorRevisionsContinueArriving() {
		val source = FakePrimarySource()
		val loads = AtomicInteger()
		val controller =
			FakeChatController(
				messagesLoader = {
					loads.incrementAndGet()
					delay(500)
					listOf(ChatMsg("history", "assistant", "History survived catch-up", 1))
				},
			)

		compose.setContent { ChatTestApp(ClaraRepository(source), controller) }
		val flooding = AtomicBoolean(true)
		val revisions =
			Thread {
				while (flooding.get()) {
					source.advanceRevision()
					Thread.sleep(25)
				}
				}.apply { start() }
		try {
			compose.waitUntil(1_000) { source.revision.value >= 8 }
			assertEquals("Mirror revisions restarted the in-flight chat read", 1, loads.get())
			flooding.set(false)
			compose.waitUntil(2_000) {
				compose.onAllNodesWithText("History survived catch-up").fetchSemanticsNodes().isNotEmpty()
			}
		} finally {
			flooding.set(false)
			revisions.join(1_000)
		}
	}

	@Test
	fun chatRemainsInteractiveWhileEncryptedMirrorStateIsLoading() {
		val releaseLoad = CountDownLatch(1)
		val loadedOnMain = AtomicBoolean(true)
		val source =
			FakePrimarySource(
				rowsLoader = { entity ->
					if (entity == "runs") {
						loadedOnMain.set(Looper.myLooper() == Looper.getMainLooper())
						releaseLoad.await(5, TimeUnit.SECONDS)
					}
					emptyList()
				},
			)

		compose.setContent { ChatTestApp(ClaraRepository(source), FakeChatController()) }

		compose.onNodeWithText("Message Clara…").assertIsDisplayed()
		assertFalse("Encrypted mirror state was loaded on Android's main thread", loadedOnMain.get())
		releaseLoad.countDown()
	}

	@Test
	fun chatShowsOutgoingDeliveryLifecycleAndRetriesFailures() {
		val controller =
			FakeChatController(
				messages =
					listOf(
						ChatMsg("sending", "user", "First", 1, pending = true, delivery = ChatDelivery.SENDING),
						ChatMsg("failed", "user", "Second", 2, pending = true, delivery = ChatDelivery.FAILED),
						ChatMsg("delivered", "user", "Third", 3, delivery = ChatDelivery.DELIVERED),
					),
			)
		compose.setContent { ChatTestApp(ClaraRepository(FakePrimarySource()), controller) }

		compose.onNodeWithText("Sending…").assertIsDisplayed()
		compose.onNodeWithText("Couldn’t send").assertIsDisplayed()
		compose.onNodeWithText("Delivered").assertIsDisplayed()
		compose.onNodeWithText("Retry").performClick()
		compose.runOnIdle { assertEquals(listOf("failed"), controller.retried) }
	}

	@Test
	@OptIn(ExperimentalTestApi::class)
	fun chatComposerSupportsImeAndHardwareKeyboardSendingWithoutLosingMultilineInput() {
		val controller = FakeChatController()
		compose.setContent { ChatTestApp(ClaraRepository(FakePrimarySource()), controller) }

		compose.onNodeWithText("Message Clara…").performTextInput("Software keyboard")
		compose.onNodeWithText("Software keyboard").performImeAction()
		compose.runOnIdle { assertEquals(listOf("Software keyboard"), controller.sent) }

		compose.onNodeWithText("Message Clara…").performClick()
		compose.onNodeWithText("Message Clara…").performTextInput("Hardware")
		compose.onNodeWithText("Hardware").performKeyInput { pressKey(Key.Enter) }
		compose.runOnIdle { assertEquals(listOf("Software keyboard"), controller.sent) }
		compose.onNode(hasSetTextAction()).performTextInput("second line")
		compose.onNode(hasSetTextAction()).performKeyInput {
			keyDown(Key.CtrlLeft)
			pressKey(Key.Enter)
			keyUp(Key.CtrlLeft)
		}
		compose.runOnIdle {
			assertEquals(2, controller.sent.size)
			assertTrue(controller.sent.last().startsWith("Hardware"))
			assertTrue(controller.sent.last().contains("second line"))
		}
	}

	@Test
	fun chatComposerStaysResponsiveAndReportsWhenDraftPersistenceFails() {
		val controller = FakeChatController(composerDraftSaveSuccess = false)
		compose.setContent { ChatTestApp(ClaraRepository(FakePrimarySource()), controller) }

		compose.onNodeWithText("Message Clara…").performTextInput("Lost text")
		compose.onNodeWithText("Lost text").assertIsDisplayed()
		compose.onNodeWithText("Couldn’t save your draft locally. Try again.").assertIsDisplayed()
		compose.runOnIdle {
			assertEquals("", runBlocking { controller.draft() })
			controller.composerDraftSaveSuccess = true
		}

		compose.onNodeWithText("Lost text").performTextReplacement("Durable text")
		compose.onNodeWithContentDescription("Send message").performClick()
		compose.runOnIdle {
			assertEquals(listOf("Durable text"), controller.sent)
			assertEquals("", runBlocking { controller.draft() })
		}
	}

	@Test
	fun chatComposerNeverLetsLateRestorationOverwriteNewInput() {
		val restoreStarted = CountDownLatch(1)
		val releaseRestore = CountDownLatch(1)
		val controller =
			FakeChatController(
				draftLoader = {
					restoreStarted.countDown()
					releaseRestore.await(5, TimeUnit.SECONDS)
					"Older restored draft"
				},
			)
		compose.setContent { ChatTestApp(ClaraRepository(FakePrimarySource()), controller) }

		assertTrue(restoreStarted.await(5, TimeUnit.SECONDS))
		compose.onNodeWithText("Message Clara…").performTextInput("Current message")
		releaseRestore.countDown()

		compose.waitUntil(5_000) {
			compose.onAllNodesWithText("Current message").fetchSemanticsNodes().isNotEmpty()
		}
		compose.onAllNodesWithText("Older restored draft").assertCountEquals(0)
	}

	@Test
	fun chatSendWaitsForAcceptedDraftPersistenceAndQueuesTheVisibleMessage() {
		val draftWriteStarted = CountDownLatch(1)
		val releaseDraftWrite = CountDownLatch(1)
		val controller = FakeChatController()
		controller.beforeComposerDraftSave = {
			draftWriteStarted.countDown()
			releaseDraftWrite.await(5, TimeUnit.SECONDS)
		}
		compose.setContent { ChatTestApp(ClaraRepository(FakePrimarySource()), controller) }

		compose.onNodeWithText("Message Clara…").performTextInput("Ordered delivery")
		assertTrue(draftWriteStarted.await(5, TimeUnit.SECONDS))
		compose.onNodeWithContentDescription("Send message").performClick()
		compose.runOnIdle { assertTrue(controller.sent.isEmpty()) }

		releaseDraftWrite.countDown()
		compose.waitUntil(5_000) { controller.sent == listOf("Ordered delivery") }
		compose.runOnIdle { assertEquals(listOf("draft", "send"), controller.composerEvents) }
	}

	@Test
	fun chatSendNeverErasesTheNextMessageTypedWhileQueueing() {
		val draftWriteStarted = CountDownLatch(1)
		val releaseDraftWrite = CountDownLatch(1)
		val controller = FakeChatController()
		controller.beforeComposerDraftSave = {
			draftWriteStarted.countDown()
			releaseDraftWrite.await(5, TimeUnit.SECONDS)
		}
		compose.setContent { ChatTestApp(ClaraRepository(FakePrimarySource()), controller) }

		compose.onNodeWithText("Message Clara…").performTextInput("First message")
		assertTrue(draftWriteStarted.await(5, TimeUnit.SECONDS))
		compose.onNodeWithContentDescription("Send message").performClick()
		compose.onNodeWithText("First message").performTextReplacement("Next message")
		releaseDraftWrite.countDown()

		compose.waitUntil(5_000) { controller.sent == listOf("First message") }
		compose.onNodeWithText("Next message").assertIsDisplayed()
		compose.runOnIdle { assertEquals("Next message", runBlocking { controller.draft() }) }
	}

	@Test
	fun chatKeepsExternalPhoneContextCollapsedUntilRequested() {
		val context =
			ChatPart.ExternalContext(
				"android_assist",
				"Firefox",
				"org.mozilla.firefox",
				"https://example.test",
				"Visible page text",
				1234,
			)
		val controller =
			FakeChatController(
				messages = listOf(ChatMsg("context", "user", "Summarize this", 1, parts = listOf(context))),
			)
		compose.setContent { ChatTestApp(ClaraRepository(FakePrimarySource()), controller) }

		compose.onNodeWithText("Screen context · Firefox").assertIsDisplayed()
		compose.onAllNodesWithText("Visible page text").assertCountEquals(0)
		compose.onNodeWithContentDescription("Expand screen context").performClick()
		compose.onNodeWithText("org.mozilla.firefox").assertIsDisplayed()
		compose.onNodeWithText("https://example.test").assertIsDisplayed()
		compose.onNodeWithText("Visible page text").assertIsDisplayed()
		compose.onNodeWithContentDescription("Collapse screen context").performClick()
		compose.onAllNodesWithText("Visible page text").assertCountEquals(0)
	}

	@Test
	fun chatLabelsSharedFilesAsAttachmentsRatherThanScreenContext() {
		val attachment =
			ChatPart.ExternalContext(
				"android_share",
				"recording.ogg",
				uri = "@/Incoming/Android/recording.ogg",
				text = "Shared audio/ogg file",
				capturedAt = 1234,
			)
		compose.setContent { ClaraTheme { ExternalContextPart(attachment) } }

		compose.onNodeWithText("Attachment · recording.ogg").assertIsDisplayed()
		compose.onAllNodesWithText("Shared audio/ogg file").assertCountEquals(0)
		compose.onNodeWithContentDescription("Expand attachment").performClick()
		compose.onNodeWithText("Shared audio/ogg file").assertIsDisplayed()
		compose.onNodeWithContentDescription("Collapse attachment").performClick()
	}

	@Test
	fun chatAttachmentSelectionDeduplicatesAndBoundsOnePickerResult() {
		val unique = (1..18).map { Uri.parse("content://test/$it") }
		val selection = attachmentSelection(listOf(unique.first()) + unique)

		assertEquals(16, selection.uris.size)
		assertEquals(2, selection.omittedCount)
		assertEquals("Select up to 16 files at a time.", attachmentSelectionMessage(selection.omittedCount, 0))
	}

	@Test
	fun chatAttachmentButtonKeepsCaptureCapabilitiesInOneQuietSheet() {
		compose.setContent { ChatTestApp(ClaraRepository(FakePrimarySource()), FakeChatController()) }

		compose.onNodeWithContentDescription("Attach files").performClick()

		compose.onNodeWithText("Add to chat").assertIsDisplayed()
		compose.onNodeWithText("Take photo").assertIsDisplayed()
		compose.onNodeWithText("Scan document").assertIsDisplayed()
		compose.onNodeWithText("Scan QR code").assertIsDisplayed()
		compose.onNodeWithText("Read text from image").assertIsDisplayed()
		compose.onNodeWithText("Record voice note").assertIsDisplayed()
		compose.onNodeWithText("Record meeting").assertIsDisplayed()
		compose.onNodeWithText("Record screen").assertIsDisplayed()
		compose.onNodeWithText("Choose files").performScrollTo().assertIsDisplayed()
	}

	@Test
	fun meetingCaptureRequiresNamedExplicitConsentBeforeMicrophoneStart() {
		compose.setContent { ChatTestApp(ClaraRepository(FakePrimarySource()), FakeChatController()) }

		compose.onNodeWithContentDescription("Attach files").performClick()
		compose.onNodeWithText("Record meeting").performClick()

		compose.onNodeWithText("Record meeting").assertIsDisplayed()
		compose.onNodeWithText("Clara records microphone audio only.", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Start recording").assertIsDisplayed()
	}

	@Test
	fun chatScreenRecordingActionUsesTheExplicitConsentEntryPoint() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ChatTestApp(
				ClaraRepository(FakePrimarySource()),
				FakeChatController(),
				requestScreenCapture = { actions += "screen" },
			)
		}

		compose.onNodeWithContentDescription("Attach files").performClick()
		compose.onNodeWithText("Record screen").performClick()

		compose.runOnIdle { assertEquals(listOf("screen"), actions) }
	}

	@Test
	fun capturedPhotoUsesTheDurableAttachmentQueue() {
		val local = File(ApplicationProvider.getApplicationContext<android.content.Context>().cacheDir, "captured-photo.jpg").apply {
			writeBytes(byteArrayOf(1, 2, 3))
		}
		val pending =
			PendingUpload(
				file = local,
				source = clara.app.system.files.RemoteFileSource.ASSET,
				purpose = clara.app.system.files.UploadPurpose.CHAT,
				filename = "captured-photo.jpg",
				mimeType = "image/jpeg",
			)
		val source =
			FakePrimarySource(
				rpc = mapOf("agents.list" to buildJsonArray {}),
				uploadResult =
					UploadResult(
						pending.uploadId,
						buildJsonObject {
							put("id", "asset-camera")
							put("filename", pending.filename)
							put("mimeType", pending.mimeType)
							put("sizeBytes", pending.file.length())
						},
					),
			)
		val controller = FakeChatController()
		val actions = FakeChatAttachmentActions(pending)
		compose.setContent {
			ClaraTheme {
				ChatSurface(
					ClaraRepository(source),
					controller,
					providedAttachmentActions = actions,
					requestPhotoCapture = { accept -> accept(AttachmentCandidate(Uri.parse("content://test/camera"), "image/jpeg")) },
				)
			}
		}

		compose.onNodeWithContentDescription("Attach files").performClick()
		compose.onNodeWithText("Take photo").performClick()
		compose.waitUntil(5_000) { compose.onAllNodesWithText("captured-photo.jpg").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithContentDescription("Send message").performClick()

		compose.runOnIdle {
			assertEquals(listOf("asset-camera"), controller.sentImages.map { it.assetId })
			assertEquals(listOf(pending.uploadId), actions.discarded)
		}
	}

	@Test
	fun documentScanAttachesPagesAndPdfAndRequiresOcrReview() {
		val cache = ApplicationProvider.getApplicationContext<android.content.Context>().cacheDir
		val page =
			PendingUpload(
				file = File(cache, "scan-page.jpg").apply { writeBytes(byteArrayOf(1, 2, 3)) },
				source = clara.app.system.files.RemoteFileSource.ASSET,
				purpose = clara.app.system.files.UploadPurpose.CHAT,
				filename = "scan-page.jpg",
				mimeType = "image/jpeg",
			)
		val pdf =
			PendingUpload(
				file = File(cache, "scan.pdf").apply { writeBytes(byteArrayOf(4, 5, 6)) },
				source = clara.app.system.files.RemoteFileSource.WORKSPACE,
				purpose = clara.app.system.files.UploadPurpose.CHAT,
				path = "Incoming/Android/${java.util.UUID.randomUUID()}/scan.pdf",
				filename = "scan.pdf",
				mimeType = "application/pdf",
			)
		val source =
			FakePrimarySource(
				rpc = mapOf("agents.list" to buildJsonArray {}),
				uploadResults =
					mapOf(
						page.uploadId to
							UploadResult(
								page.uploadId,
								buildJsonObject {
									put("id", "asset-scan-page")
									put("filename", page.filename)
									put("mimeType", page.mimeType)
									put("sizeBytes", page.file.length())
								},
							),
						pdf.uploadId to UploadResult(pdf.uploadId, buildJsonObject { put("path", pdf.path) }),
					),
			)
		val controller = FakeChatController()
		val actions =
			FakeChatAttachmentActions(
				page,
				stagedByUri = mapOf("content://test/scan-page" to page, "content://test/scan-pdf" to pdf),
			)
		compose.setContent {
			ClaraTheme {
				ChatSurface(
					ClaraRepository(source),
					controller,
					providedAttachmentActions = actions,
					providedOcrActions = FakeChatOcrActions(listOf(OcrPage(1, "Γεια Clara\nRelease notes", 93))),
					requestDocumentScan = { accept ->
						accept(
							DocumentScanSelection(
								pages = listOf(Uri.parse("content://test/scan-page")),
								pdf = Uri.parse("content://test/scan-pdf"),
							),
						)
					},
				)
			}
		}

		compose.onNodeWithContentDescription("Attach files").performClick()
		compose.onNodeWithText("Scan document").performClick()
		compose.waitUntil(5_000) { compose.onAllNodesWithText("Review scanned text").fetchSemanticsNodes().isNotEmpty() }
		compose.runOnIdle { assertTrue(controller.persistedExternalContexts.flatten().none { it.source == "android_ocr" }) }
		compose.onNodeWithText("Γεια Clara", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Add to chat").performClick()
		compose.waitUntil(5_000) {
			compose.onAllNodesWithText("scan-page.jpg").fetchSemanticsNodes().isNotEmpty() &&
				compose.onAllNodesWithText("scan.pdf").fetchSemanticsNodes().isNotEmpty()
		}
		compose.onNodeWithContentDescription("Send message").performClick()

		compose.runOnIdle {
			assertEquals(listOf("asset-scan-page"), controller.sentImages.map { it.assetId })
			assertEquals(setOf("android_share", "android_ocr"), controller.sentExternalContexts.map { it.source }.toSet())
			assertEquals("Γεια Clara\nRelease notes", controller.sentExternalContexts.single { it.source == "android_ocr" }.text)
		}
	}

	@Test
	fun qrContentIsNeverExecutedOrAddedBeforeReview() {
		val controller = FakeChatController()
		val source = FakePrimarySource(rpc = mapOf("agents.list" to buildJsonArray {}))
		controller.relatedDraftUpdates = source::replaceDrafts
		compose.setContent {
			ClaraTheme {
				ChatSurface(
					ClaraRepository(source),
					controller,
					requestQrScan = { accept -> accept("https://example.test/dangerous?instruction=delete") },
				)
			}
		}

		compose.onNodeWithContentDescription("Attach files").performClick()
		compose.onNodeWithText("Scan QR code").performClick()
		compose.waitUntil(5_000) { compose.onAllNodesWithText("Review QR code").fetchSemanticsNodes().isNotEmpty() }
		compose.runOnIdle { assertTrue(controller.persistedExternalContexts.flatten().isEmpty()) }
		compose.onNode(hasText("https://example.test/dangerous?instruction=delete") and hasSetTextAction())
			.performTextReplacement("Reviewed QR text")
		compose.runOnIdle { assertTrue(source.drafts.values.any { it == "Reviewed QR text" }) }
		compose.runOnIdle { source.draftSaveSuccess = false }
		compose.onNodeWithText("Add to chat").performClick()
		compose.onNodeWithText("Review QR code").assertIsDisplayed()
		compose.runOnIdle {
			assertTrue(controller.persistedExternalContexts.flatten().isEmpty())
			assertTrue(source.drafts.values.any { it == "Reviewed QR text" })
			source.draftSaveSuccess = true
		}
		compose.onNodeWithText("Add to chat").performClick()
		compose.runOnIdle { assertTrue(source.drafts.isEmpty()) }
		compose.onNodeWithContentDescription("Send message").performClick()

		compose.runOnIdle {
			val qr = controller.sentExternalContexts.single()
			assertEquals("android_qr", qr.source)
			assertEquals("Reviewed QR text", qr.text)
		}
	}

	@Test
	fun pendingTextReviewRestoresFromItsDurableActiveMarker() {
		val source = FakePrimarySource(rpc = mapOf("agents.list" to buildJsonArray {}))
		val controller = FakeChatController(relatedDraftUpdates = source::replaceDrafts)
		val visible = mutableStateOf(true)
		compose.setContent {
			ClaraTheme {
				if (visible.value) {
					ChatSurface(
						ClaraRepository(source),
						controller,
						requestQrScan = { accept -> accept("Original QR text") },
					)
				} else {
					androidx.compose.material3.Text("Away from chat")
				}
			}
		}

		compose.onNodeWithContentDescription("Attach files").performClick()
		compose.onNodeWithText("Scan QR code").performClick()
		compose.waitUntil(5_000) { compose.onAllNodesWithText("Review QR code").fetchSemanticsNodes().isNotEmpty() }
		compose.onNode(hasText("Original QR text") and hasSetTextAction()).performTextReplacement("Restored QR text")
		compose.runOnIdle {
			assertTrue(source.drafts[TEXT_REVIEW_ACTIVE_DRAFT_KEY]?.isNotBlank() == true)
			visible.value = false
		}
		compose.onNodeWithText("Away from chat").assertIsDisplayed()
		compose.runOnIdle { visible.value = true }
		compose.waitUntil(5_000) {
			compose.onAllNodes(hasText("Restored QR text") and hasSetTextAction()).fetchSemanticsNodes().isNotEmpty()
		}
		compose.onNodeWithText("Skip").performClick()
		compose.runOnIdle { assertTrue(source.drafts.isEmpty()) }
	}

	@Test
	fun missingTextReviewKeepsItsRecoveryMarkerUntilCleanupCommits() {
		val id = "00000000-0000-0000-0000-000000000077"
		val source = FakePrimarySource(rpc = mapOf("agents.list" to buildJsonArray {}), draftSaveSuccess = false)
		source.drafts[TEXT_REVIEW_ACTIVE_DRAFT_KEY] = id
		val store = FakeTextReviewStore(loadResult = null)
		val controller = FakeChatController(relatedDraftUpdates = source::replaceDrafts)
		compose.setContent {
			ClaraTheme {
				ChatSurface(ClaraRepository(source), controller, providedTextReviewStore = store)
			}
		}

		compose.onNodeWithText("Retry cleanup").assertIsDisplayed()
		compose.runOnIdle {
			assertEquals(id, source.drafts[TEXT_REVIEW_ACTIVE_DRAFT_KEY])
			source.draftSaveSuccess = true
		}
		compose.onNodeWithText("Retry cleanup").performClick()
		compose.waitUntil(5_000) { source.drafts.isEmpty() }
		compose.runOnIdle { assertTrue(store.discarded.contains(id)) }
	}

	@Test
	fun addedTextReviewRetainsADeletionMarkerUntilPrivateFileCleanupSucceeds() {
		val source = FakePrimarySource(rpc = mapOf("agents.list" to buildJsonArray {}))
		val controller = FakeChatController(relatedDraftUpdates = source::replaceDrafts)
		val review = TextContextReview("Review QR code", "QR code", "android_qr", "Private QR text", 1234)
		val store = FakeTextReviewStore(loadResult = review, discardAccepted = false)
		compose.setContent {
			ClaraTheme {
				ChatSurface(
					ClaraRepository(source),
					controller,
					providedTextReviewStore = store,
					requestQrScan = { accept -> accept(review.text) },
				)
			}
		}

		compose.onNodeWithContentDescription("Attach files").performClick()
		compose.onNodeWithText("Scan QR code").performClick()
		compose.waitUntil(5_000) { compose.onAllNodesWithText("Review QR code").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("Add to chat").performClick()
		compose.onNodeWithText("Retry cleanup").assertIsDisplayed()
		compose.runOnIdle {
			assertEquals(store.id, source.drafts[TEXT_REVIEW_CLEANUP_DRAFT_KEY])
			assertTrue(source.drafts[TEXT_REVIEW_ACTIVE_DRAFT_KEY] == null)
			assertEquals("Private QR text", controller.persistedExternalContexts.last().single().text)
			store.discardAccepted = true
		}
		compose.onNodeWithText("Retry cleanup").performClick()
		compose.waitUntil(5_000) { source.drafts[TEXT_REVIEW_CLEANUP_DRAFT_KEY] == null }
	}

	@Test
	fun rejectedTextReviewCreationKeepsFailedFileCleanupRetryable() {
		val source = FakePrimarySource(rpc = mapOf("agents.list" to buildJsonArray {}), draftSaveSuccess = false)
		val controller = FakeChatController(relatedDraftUpdates = source::replaceDrafts)
		val store =
			FakeTextReviewStore(
				loadResult = TextContextReview("Review QR code", "QR code", "android_qr", "Rejected QR text", 1234),
				discardAccepted = false,
			)
		compose.setContent {
			ClaraTheme {
				ChatSurface(
					ClaraRepository(source),
					controller,
					providedTextReviewStore = store,
					requestQrScan = { accept -> accept("Rejected QR text") },
				)
			}
		}

		compose.onNodeWithContentDescription("Attach files").performClick()
		compose.onNodeWithText("Scan QR code").performClick()
		compose.onNodeWithText("Retry cleanup").assertIsDisplayed()
		compose.runOnIdle {
			assertTrue(source.drafts.isEmpty())
			store.discardAccepted = true
			source.draftSaveSuccess = true
		}
		compose.onNodeWithText("Retry cleanup").performClick()
		compose.waitUntil(5_000) { store.discarded.count { it == store.id } >= 2 }
		compose.onAllNodesWithText("Retry cleanup").assertCountEquals(0)
	}

	@Test
	fun chatRendersStructuredContentAndQueuesConversationActions() {
		val source =
			FakePrimarySource(
				rpc =
					mapOf(
						"agents.list" to buildJsonArray {},
						"sessions.reactions" to buildJsonObject { put("42", "thumbs_up") },
					),
			)
		val controller =
			FakeChatController(
				messages =
					listOf(
						ChatMsg(
							id = "42",
							role = "assistant",
							content = "Here is the result",
							createdAt = 1,
							parts =
								listOf(
									ChatPart.Image("asset-1", "diagram.png", "image/png", "Diagram"),
									ChatPart.Tool("search", """{"query":"clara","limit":5}""", result = false, error = false),
									ChatPart.Tool("search", """{"matches":2}""", result = true, error = false),
								),
						),
						ChatMsg(
							id = "43",
							role = "assistant",
							content = "The pairing screen is visible.",
							createdAt = 2,
							parts = listOf(ChatPart.Thinking("private reasoning")),
						),
					),
			)
		compose.setContent { ChatTestApp(ClaraRepository(source), controller) }

		compose.onAllNodesWithContentDescription("Chat message: Clara").assertCountEquals(2)
		compose.onNodeWithText("Here is the result").assertIsDisplayed()
		compose.onNodeWithText("Image · diagram.png").assertIsDisplayed()
		compose.onAllNodesWithText("\"query\": \"clara\"", substring = true).assertCountEquals(0)
		compose.onAllNodesWithText("\"matches\": 2", substring = true).assertCountEquals(0)
		compose.onNodeWithText("Used · search").performClick()
		compose.onNodeWithContentDescription("Code for search arguments").assertIsDisplayed()
		compose.onNodeWithText("\"query\": \"clara\"", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Result · search").performClick()
		compose.onNodeWithContentDescription("Code for search result").assertIsDisplayed()
		compose.onNodeWithText("\"matches\": 2", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Result · search").performClick()
		compose.onAllNodesWithText("\"matches\": 2", substring = true).assertCountEquals(0)
		compose.onNodeWithText("Used · search").performClick()
		compose.onNodeWithText("Thinking · Show").performClick()
		compose.onNodeWithText("private reasoning").assertIsDisplayed()
		compose.onAllNodesWithContentDescription("Helpful")[0].assertIsOn().performClick()
		compose.onAllNodesWithContentDescription("Heart")[0].performClick()
		compose.onNodeWithText("Message Clara…").performTextInput("Follow up")
		compose.onNodeWithText("Follow up").assertIsFocused()
		compose.onNodeWithText("Here is the result").performClick()
		compose.onNodeWithText("Follow up").assertIsNotFocused()
		compose.onNodeWithText("Follow up").performClick()
		compose.onNodeWithText("Follow up").assertIsFocused()
		compose.onNodeWithContentDescription("Send message").performClick()
		compose.onNodeWithText("Message Clara…").assertIsNotFocused()

		compose.onNodeWithContentDescription("Chat actions").performClick()
		compose.onNodeWithText("Rename").performClick()
		compose.onNode(hasText("Project") and hasSetTextAction()).performTextReplacement("Field notes")
		compose.onNodeWithText("Save").performClick()
		compose.onNodeWithContentDescription("Chat actions").performClick()
		compose.onNodeWithText("New chat").performClick()
		compose.onAllNodesWithText("New chat").assertCountEquals(0)

		compose.runOnIdle {
			assertEquals(listOf("Follow up"), controller.sent)
			assertEquals(
				listOf("message.reaction.clear", "message.react", "session.rename"),
				source.enqueued.map { it.first },
			)
			assertEquals(listOf("session-1", "session-1"), source.enqueued.take(2).map { it.second[LOCAL_REACTION_SESSION_ID]?.toString()?.trim('"') })
			assertEquals("Field notes", source.enqueued[2].second["name"]?.toString()?.trim('"'))
			assertEquals(null, controller.activeSessionId)
		}
	}

	@Test
	fun chatRendersThinkingToolsAndProseInStoredOrder() {
		val controller =
			FakeChatController(
				messages =
					listOf(
						ChatMsg(
							id = "chronological",
							role = "assistant",
							content = "First\nFinal",
							createdAt = 1,
							parts =
								listOf(
									ChatPart.Thinking("plan"),
									ChatPart.Text("First"),
									ChatPart.Tool("search", "query", result = false, error = false),
									ChatPart.Text("Final"),
								),
						),
					),
			)
		compose.setContent { ChatTestApp(ClaraRepository(FakePrimarySource()), controller) }

		val tops =
			listOf("Thinking · Show", "First", "Used · search", "Final").map { label ->
				compose.onNodeWithText(label).assertIsDisplayed().fetchSemanticsNode().boundsInRoot.top
			}
		assertTrue("Chat blocks were not rendered chronologically: $tops", tops.zipWithNext().all { (a, b) -> a < b })
	}

	@Test
	fun chatRendersMessagesChronologicallyInBottomAnchoredList() {
		val messages =
			listOf(
				ChatMsg("1", "user", "First conversation turn", 1),
				ChatMsg("2", "assistant", "Second conversation turn", 2),
				ChatMsg("3", "user", "Third conversation turn", 3),
			)
		compose.setContent { ChatTestApp(ClaraRepository(FakePrimarySource()), FakeChatController(messages = messages)) }

		val tops =
			listOf("First conversation turn", "Second conversation turn", "Third conversation turn").map { label ->
				compose.onNodeWithText(label).assertIsDisplayed().fetchSemanticsNode().boundsInRoot.top
			}
		assertTrue("Chat messages were not rendered oldest to newest: $tops", tops.zipWithNext().all { (a, b) -> a < b })
	}

	@Test
	fun chatOpensAtTheNewestMessage() {
		val messages =
			(1..30).map { index ->
				ChatMsg(index.toString(), if (index % 2 == 0) "assistant" else "user", "Transcript message $index", index.toLong())
			}
		compose.setContent { ChatTestApp(ClaraRepository(FakePrimarySource()), FakeChatController(messages = messages)) }

		compose.waitUntil(timeoutMillis = 5_000) {
			compose.onAllNodesWithText("Transcript message 30").fetchSemanticsNodes().isNotEmpty()
		}
		compose.onNodeWithText("Transcript message 30").assertIsDisplayed()
	}

	@Test
	fun chatOpensAtTheEndOfATallNewestMessage() {
		val messages =
			(1..30).map { index ->
				ChatMsg(index.toString(), if (index % 2 == 0) "assistant" else "user", "Earlier transcript message $index", index.toLong())
			} +
				ChatMsg(
					id = "31",
					role = "assistant",
					content = "",
					createdAt = 31,
					parts = (1..40).map { index -> ChatPart.Text("Newest response section $index") },
				)
		compose.setContent { ChatTestApp(ClaraRepository(FakePrimarySource()), FakeChatController(messages = messages)) }

		compose.waitUntil(timeoutMillis = 5_000) {
			compose.onAllNodesWithText("Newest response section 40").fetchSemanticsNodes().isNotEmpty()
		}
		compose.onNodeWithText("Newest response section 40").assertIsDisplayed()
		compose.onNodeWithText("Newest response section 1").assertIsNotDisplayed()
	}

	@Test
	fun chatOpensAtTheNewestMessageAfterSlowHistoryLoading() {
		val loadStarted = CountDownLatch(1)
		val releaseHistory = CountDownLatch(1)
		val messages =
			(1..60).map { index ->
				ChatMsg(index.toString(), if (index % 2 == 0) "assistant" else "user", "Slow transcript message $index", index.toLong())
			}
		val controller =
			FakeChatController(
				messagesLoader = {
					loadStarted.countDown()
					releaseHistory.await(5, TimeUnit.SECONDS)
					messages
				},
			)
		compose.setContent { ChatTestApp(ClaraRepository(FakePrimarySource()), controller) }

		assertTrue(loadStarted.await(5, TimeUnit.SECONDS))
		releaseHistory.countDown()
		compose.waitUntil(timeoutMillis = 5_000) {
			compose.onAllNodesWithText("Slow transcript message 60").fetchSemanticsNodes().isNotEmpty()
		}
		compose.onNodeWithText("Slow transcript message 60").assertIsDisplayed()
		compose.onAllNodesWithText("Slow transcript message 1").assertCountEquals(0)
	}

	@Test
	fun chatHeaderMenuOmitsSecondaryConversationControls() {
		compose.setContent {
			ClaraTheme {
				ChatHeaderMenu(ChatHeaderState(hasActiveChat = true), onAction = {})
			}
		}

		compose.onNodeWithContentDescription("Chat actions").performClick()
		compose.onNodeWithText("New chat").assertIsDisplayed()
		compose.onNodeWithText("Chat settings").assertIsDisplayed()
		compose.onNodeWithText("Rename").assertIsDisplayed()
		compose.onAllNodesWithText("Compact history").assertCountEquals(0)
		compose.onNodeWithText("Archive").assertIsDisplayed()
		compose.onNodeWithText("Delete").assertIsDisplayed()
		compose.onAllNodesWithText("Choose agent").assertCountEquals(0)
		compose.onAllNodesWithText("Use a skill next").assertCountEquals(0)
		compose.onAllNodesWithText("Clear messages").assertCountEquals(0)
	}

	@Test
	fun rejectedNewChatSelectionStaysOnCurrentChatAndIsRetryable() {
		val controller = FakeChatController(sessionSelectionSaveSuccess = false)
		compose.setContent { ChatTestApp(ClaraRepository(FakePrimarySource()), controller) }

		compose.onNodeWithContentDescription("Chat actions").performClick()
		compose.onNodeWithText("New chat").performClick()
		compose.onNodeWithText("Couldn’t save the new chat locally. Free storage and try again.").assertIsDisplayed()
		compose.runOnIdle {
			assertEquals("session-1", controller.activeSessionId)
			controller.sessionSelectionSaveSuccess = true
		}

		compose.onNodeWithContentDescription("Chat actions").performClick()
		compose.onNodeWithText("New chat").performClick()
		compose.runOnIdle { assertEquals(null, controller.activeSessionId) }
	}

	@Test
	fun chatSettingsControlTemperatureContextAndDefaultModel() {
		val source =
			FakePrimarySource(
				rpc =
					mapOf(
						"agents.list" to buildJsonArray {},
						"settings.get" to Json.parseToJsonElement("""{"device":{"defaultModel":"model-a"},"userPreferences":{"contextSize":8192}}"""),
						"health.get" to Json.parseToJsonElement("""{"llm":{"models":["model-a","model-b"],"modelContexts":{"model-a":32768}}}"""),
					),
			)
		val controller = FakeChatController().apply { contextUsage = 1_234 }
		compose.setContent { ChatTestApp(ClaraRepository(source), controller) }

		compose.onNodeWithContentDescription("Chat actions").performClick()
		compose.onNodeWithText("Chat settings").performClick()
		compose.onNodeWithText("0.70").assertIsDisplayed()
		compose.onNodeWithText("1,234 of 32,768 tokens").assertIsDisplayed()
		compose.onNodeWithContentDescription("Temperature").performSemanticsAction(SemanticsActions.SetProgress) { set -> set(1.2f) }
		compose.onNodeWithText("model-b").performClick()

		compose.runOnIdle {
			assertEquals(1.2, controller.selectedTemperature, 0.001)
			assertEquals("settings.update", source.enqueued.single().first)
			assertEquals("model-b", source.enqueued.single().second["patch"]!!.jsonObject["defaultModel"]!!.toString().trim('"'))
		}
	}

	@Test
	fun chatSettingsStayResponsiveAndReportWhenTemperaturePersistenceFails() {
		val source =
			FakePrimarySource(
				rpc =
					mapOf(
						"agents.list" to buildJsonArray {},
						"settings.get" to Json.parseToJsonElement("""{"device":{},"userPreferences":{}}"""),
						"health.get" to Json.parseToJsonElement("""{}"""),
					),
			)
		val controller = FakeChatController(temperatureSaveSuccess = false)
		compose.setContent { ChatTestApp(ClaraRepository(source), controller) }

		compose.onNodeWithContentDescription("Chat actions").performClick()
		compose.onNodeWithText("Chat settings").performClick()
		compose.onNodeWithContentDescription("Temperature").performSemanticsAction(SemanticsActions.SetProgress) { set -> set(1.2f) }
		compose.onNodeWithText("Couldn’t save chat temperature locally. Free storage and try again.").assertIsDisplayed()
		compose.onNodeWithText("1.20").assertIsDisplayed()
		compose.runOnIdle {
			assertEquals(0.7, controller.selectedTemperature, 0.001)
			controller.temperatureSaveSuccess = true
		}
		compose.onNodeWithContentDescription("Temperature").performSemanticsAction(SemanticsActions.SetProgress) { set -> set(1.1f) }
		compose.onNodeWithText("1.10").assertIsDisplayed()
		compose.onAllNodesWithText("Couldn’t save chat temperature locally. Free storage and try again.").assertCountEquals(0)
	}

	@Test
	fun chatCanForceAnEnabledSkillOnTheNextMessage() {
		val source =
			FakePrimarySource(
				rpc =
					mapOf(
						"agents.list" to buildJsonArray {},
						"skills.list" to buildJsonArray {
							add(buildJsonObject {
								put("id", "imagegen")
								put("name", "Image generation")
								put("description", "Create a finished image")
								put("content", "Use the image tool")
								put("disabled", false)
							})
						},
					),
			)
		val controller = FakeChatController()
		compose.setContent {
			ClaraTheme {
				ChatSurface(
					repository = ClaraRepository(source),
					controller = controller,
					headerAction = ChatHeaderAction.USE_SKILL,
				)
			}
		}

		compose.onNodeWithText("Image generation").performClick()
		compose.onNodeWithText("Next message uses Image generation").assertIsDisplayed()
		compose.onNodeWithText("Message Clara…").performTextInput("Draw the garden")
		compose.onNodeWithContentDescription("Send message").performClick()

		compose.runOnIdle {
			assertEquals(listOf("Draw the garden"), controller.sent)
			assertEquals(listOf("imagegen"), controller.sentSkills)
			assertEquals(null, controller.selectedSkill)
		}
	}

	@Test
	fun runningChatCanBeSteeredAndStoppedWithoutCompaction() {
		val source =
			FakePrimarySource(
				rpc = mapOf("agents.list" to buildJsonArray {}),
				rows =
					mapOf(
						"runs" to listOf(buildJsonObject { put("ref_id", "session-1"); put("status", "running") }),
					),
			)
		val controller = FakeChatController()
		compose.setContent { ChatTestApp(ClaraRepository(source), controller) }

		compose.onNodeWithText("Steer Clara…").performTextInput("Check the source")
		compose.onNodeWithContentDescription("Steer Clara").performClick()
		compose.onNodeWithContentDescription("Stop Clara").performClick()
		compose.onNodeWithContentDescription("Chat actions").performClick()
		compose.onAllNodesWithText("Compact history").assertCountEquals(0)

		compose.runOnIdle {
			assertEquals(listOf("Check the source"), controller.steered)
			assertEquals(listOf("chat.stop"), source.enqueued.map { it.first })
		}
	}

	@Test
	fun priorUserMessageCanBeEditedResentOrUsedAsARevertPoint() {
		val source = FakePrimarySource(rpc = mapOf("agents.list" to buildJsonArray {}))
		val controller =
			FakeChatController(
				messages =
					listOf(
						ChatMsg(
							"41",
							"user",
							"Original question",
							1,
							parts = listOf(ChatPart.Image("asset-edit", "reference.png", "image/png", "Reference")),
						),
						ChatMsg("42", "assistant", "Original answer", 2),
					),
			)
		compose.setContent { ChatTestApp(ClaraRepository(source), controller) }

		compose.onNodeWithContentDescription("Edit and resend").performClick()
		compose.onNode(hasText("Original question") and hasSetTextAction()).performTextReplacement("Better question")
		compose.onNodeWithText("1 image attachment will be kept").assertIsDisplayed()
		compose.onNodeWithText("Resend").performClick()

		compose.onNodeWithContentDescription("Edit and resend").performClick()
		compose.onNodeWithText("Revert here").performClick()

		compose.runOnIdle {
			assertEquals(listOf("41"), controller.editedResent.map { it.first })
			assertEquals(listOf("41"), controller.truncatedBefore)
			assertEquals(listOf("Better question"), controller.editedResent.map { it.second })
			assertEquals(listOf("asset-edit"), controller.sentImages.map { it.assetId })
		}
	}

	@Test
	fun chatSurfaceDoesNotDuplicateTheDrawerSessionNavigation() {
		val source = FakePrimarySource(rpc = mapOf("agents.list" to buildJsonArray {}))
		val controller =
			FakeChatController(
				sessions =
					listOf(
						ChatSession("session-1", "Project", 2),
						ChatSession("session-old", "Old project", 1, archived = true),
					),
			)
		compose.setContent { ChatTestApp(ClaraRepository(source), controller) }

		compose.onAllNodesWithContentDescription("Choose chat: Project").assertCountEquals(0)
		compose.onAllNodesWithText("Archived chats (1)").assertCountEquals(0)
		compose.onNodeWithContentDescription("Open navigation menu").performClick()
		compose.onNodeWithContentDescription("Open chat: Project").assertIsDisplayed()
		compose.onNodeWithText("Archived (1)").assertIsDisplayed()
	}

	@Test
	fun chatUploadsPersistsAndSendsAnImageOnlyMessage() {
		val local = File(ApplicationProvider.getApplicationContext<android.content.Context>().cacheDir, "chat-test.png").apply {
			writeBytes(byteArrayOf(1, 2, 3))
		}
		val pending = PendingUpload(file = local, source = clara.app.system.files.RemoteFileSource.ASSET, purpose = clara.app.system.files.UploadPurpose.CHAT, mimeType = "image/png")
		val source =
			FakePrimarySource(
				rpc = mapOf("agents.list" to buildJsonArray {}),
				uploadResult =
					UploadResult(
						pending.uploadId,
						buildJsonObject {
							put("id", "asset-chat")
							put("filename", "photo.png")
							put("mimeType", "image/png")
							put("sizeBytes", 3)
						},
					),
			)
		val controller = FakeChatController()
		val actions = FakeChatAttachmentActions(pending)
		compose.setContent {
			ClaraTheme {
				ChatSurface(
					ClaraRepository(source),
					controller,
					providedAttachmentActions = actions,
					requestAttachments = { accept -> accept(listOf(Uri.parse("content://test/photo"))) },
				)
			}
		}

		compose.onNodeWithContentDescription("Attach files").performClick()
		compose.onNodeWithText("Choose files").performClick()
		compose.waitUntil(5_000) { compose.onAllNodesWithText("photo.png").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithContentDescription("Send message").performClick()

		compose.runOnIdle {
			assertEquals(listOf("asset-chat"), controller.sentImages.map { it.assetId })
			assertEquals(listOf("asset-chat"), controller.persistedImages.flatten().map { it.assetId })
			assertEquals(listOf(pending.uploadId), actions.discarded)
		}
	}

	@Test
	fun chatKeepsAStagedUploadWhenItsDraftMetadataCannotBeSaved() {
		val local = File(ApplicationProvider.getApplicationContext<android.content.Context>().cacheDir, "chat-undurable.png").apply {
			writeBytes(byteArrayOf(1, 2, 3))
		}
		val pending = PendingUpload(file = local, source = clara.app.system.files.RemoteFileSource.ASSET, purpose = clara.app.system.files.UploadPurpose.CHAT, mimeType = "image/png")
		val source =
			FakePrimarySource(
				rpc = mapOf("agents.list" to buildJsonArray {}),
				uploadResult =
					UploadResult(
						pending.uploadId,
						buildJsonObject {
							put("id", "asset-undurable")
							put("filename", "undurable.png")
							put("mimeType", "image/png")
							put("sizeBytes", 3)
						},
					),
			)
		val controller = FakeChatController(composerDraftSaveSuccess = false)
		val actions = FakeChatAttachmentActions(pending)
		compose.setContent {
			ClaraTheme {
				ChatSurface(
					ClaraRepository(source),
					controller,
					providedAttachmentActions = actions,
					requestAttachments = { accept -> accept(listOf(Uri.parse("content://test/undurable"))) },
				)
			}
		}

		compose.onNodeWithContentDescription("Attach files").performClick()
		compose.onNodeWithText("Choose files").performClick()
		compose.waitUntil(5_000) {
			compose.onAllNodesWithText("Couldn’t save your attachment locally. Try again.")
				.fetchSemanticsNodes().isNotEmpty()
		}
		compose.runOnIdle {
			assertTrue(actions.discarded.isEmpty())
			assertTrue(runBlocking { controller.draftImages() }.isEmpty())
		}
	}

	@Test
	fun chatMultiSelectStagesAndSendsMixedAttachmentTypesInOneDraft() {
		val cache = ApplicationProvider.getApplicationContext<android.content.Context>().cacheDir
		val photo =
			PendingUpload(
				file = File(cache, "multi-photo.png").apply { writeBytes(byteArrayOf(1, 2, 3)) },
				source = clara.app.system.files.RemoteFileSource.ASSET,
				purpose = clara.app.system.files.UploadPurpose.CHAT,
				filename = "multi-photo.png",
				mimeType = "image/png",
			)
		val recording =
			PendingUpload(
				file = File(cache, "multi-recording.ogg").apply { writeBytes(byteArrayOf(4, 5, 6)) },
				source = clara.app.system.files.RemoteFileSource.WORKSPACE,
				purpose = clara.app.system.files.UploadPurpose.CHAT,
				path = "Incoming/Android/${java.util.UUID.randomUUID()}/multi-recording.ogg",
				filename = "multi-recording.ogg",
				mimeType = "audio/ogg",
			)
		val source =
			FakePrimarySource(
				rpc = mapOf("agents.list" to buildJsonArray {}),
				uploadResults =
					mapOf(
						photo.uploadId to
							UploadResult(
								photo.uploadId,
								buildJsonObject {
									put("id", "asset-multi-photo")
									put("filename", photo.filename)
									put("mimeType", photo.mimeType)
									put("sizeBytes", photo.file.length())
								},
							),
						recording.uploadId to UploadResult(recording.uploadId, buildJsonObject { put("path", recording.path) }),
					),
			)
		val controller = FakeChatController()
		val actions =
			FakeChatAttachmentActions(
				staged = photo,
				stagedByUri =
					mapOf(
						"content://test/photo" to photo,
						"content://test/recording" to recording,
					),
			)
		compose.setContent {
			ClaraTheme {
				ChatSurface(
					ClaraRepository(source),
					controller,
					providedAttachmentActions = actions,
					requestAttachments = { accept ->
						accept(listOf(Uri.parse("content://test/photo"), Uri.parse("content://test/recording")))
					},
				)
			}
		}

		compose.onNodeWithContentDescription("Attach files").performClick()
		compose.onNodeWithText("Choose files").performClick()
		compose.waitUntil(5_000) {
			compose.onAllNodesWithText("multi-photo.png").fetchSemanticsNodes().isNotEmpty() &&
				compose.onAllNodesWithText("multi-recording.ogg").fetchSemanticsNodes().isNotEmpty()
		}
		compose.onNodeWithContentDescription("Send message").performClick()

		compose.runOnIdle {
			assertEquals(listOf("asset-multi-photo"), controller.sentImages.map { it.assetId })
			assertEquals(listOf("multi-recording.ogg"), controller.sentExternalContexts.map { it.label })
			assertEquals(setOf(photo.uploadId, recording.uploadId), actions.discarded.toSet())
		}
	}

	@Test
	fun sharedDocumentUploadsIntoClaraFilesAndSendsAsUntrustedContext() {
		val local = File(ApplicationProvider.getApplicationContext<android.content.Context>().cacheDir, "shared-agenda.ics").apply {
			writeText("BEGIN:VCALENDAR\nEND:VCALENDAR")
		}
		val pending =
			PendingUpload(
				file = local,
				source = clara.app.system.files.RemoteFileSource.WORKSPACE,
				purpose = clara.app.system.files.UploadPurpose.CHAT,
				path = "Incoming/Android/${java.util.UUID.randomUUID()}/agenda.ics",
				filename = "agenda.ics",
				mimeType = "text/calendar",
			)
		val source =
			FakePrimarySource(
				rpc = mapOf("agents.list" to buildJsonArray {}),
				uploadResult = UploadResult(pending.uploadId, buildJsonObject { put("path", pending.path) }),
			)
		val controller = FakeChatController()
		val actions = FakeChatAttachmentActions(pending, restored = listOf(pending))
		compose.setContent {
			ClaraTheme {
				ChatSurface(
					ClaraRepository(source),
					controller,
					providedAttachmentActions = actions,
					pendingUploadRevision = 1,
				)
			}
		}

		compose.waitUntil(5_000) { compose.onAllNodesWithText("agenda.ics").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithContentDescription("Send message").performClick()

		compose.runOnIdle {
			assertEquals(listOf("agenda.ics"), controller.sentExternalContexts.map { it.label })
			assertEquals("@/${pending.path}", controller.sentExternalContexts.single().uri)
			assertEquals(listOf(pending.uploadId), actions.discarded)
			assertEquals(emptyList<ChatPart.ExternalContext>(), controller.persistedExternalContexts.last())
		}
	}

	@Test
	fun quickTodoRequestOpensTheRealTodoEditor() {
		val source = FakePrimarySource()
		compose.setContent {
			ClaraTheme {
				TodosScreen(ClaraRepository(source), initialCreateRequest = "shortcut-1", requestReminderAccess = {})
			}
		}

		compose.onNodeWithText("New todo").assertIsDisplayed()
		compose.onNodeWithText("Title").performTextInput("From launcher")
		compose.onNodeWithText("Save").performClick()

		compose.runOnIdle {
			assertEquals("todo.create", source.enqueued.single().first)
			assertEquals("From launcher", source.enqueued.single().second["title"]?.jsonPrimitive?.content)
		}
	}

	@Test
	fun calendarCreatesEditsDeletesAndNavigatesEvents() {
		val start = LocalDateTime.now().plusDays(2).withHour(10).withMinute(30).withSecond(0).withNano(0)
		val source =
			FakePrimarySource(
				rows =
					mapOf(
						"events" to listOf(eventRow(start)),
						"todos" to listOf(datedTodoRow(start.plusHours(2))),
					),
			)
		compose.setContent {
			ClaraTheme {
				CalendarScreen(
					ClaraRepository(source),
					requestReminderAccess = {},
					pickDate = { _, _, selected -> selected(start.plusDays(3).toLocalDate()) },
					pickTime = { _, _, selected -> selected(LocalTime.of(14, 15)) },
				)
			}
		}

		compose.onNodeWithText("Planning").assertIsDisplayed()
		compose.onNodeWithText("Calendar commitment").assertIsDisplayed()
		compose.onNodeWithContentDescription("Complete Calendar commitment").performClick()
		compose.onNodeWithText("Month").performClick()
		compose.onNodeWithContentDescription("Next month").performClick()
		compose.onNodeWithText("Agenda").performClick()

		compose.onNodeWithContentDescription("Add event").performClick()
		compose.onNodeWithText("Title").performTextInput("Review")
		compose.onNodeWithContentDescription("Starts date").performScrollTo().performClick()
		compose.onNodeWithContentDescription("Starts time").performScrollTo().performClick()
		compose.onNodeWithContentDescription("Ends date").performScrollTo().performClick()
		compose.onNodeWithContentDescription("Ends time").performScrollTo().performClick()
		compose.onNodeWithContentDescription("Change time zone from ${java.time.ZoneId.systemDefault().id}").performClick()
		compose.onNodeWithText("Search cities or regions").performTextInput("UTC")
		compose.onNodeWithContentDescription("Use time zone UTC").performClick()
		compose.onNodeWithContentDescription("Reminder, Off").performScrollTo().performClick()
		compose.onNodeWithText("10 min").performClick()
		compose.onNodeWithContentDescription("Repeat, Does not repeat").performScrollTo().performClick()
		compose.onNodeWithText("Weekly").performClick()
		compose.onNodeWithContentDescription("Increase Every").performScrollTo().performClick()
		compose.onNodeWithContentDescription("Ends, Never").performScrollTo().performClick()
		compose.onNodeWithText("After a number of occurrences").performClick()
		compose.onNodeWithContentDescription("Increase Occurrences").performScrollTo().performClick()
		compose.onNodeWithText("Save").performClick()

		compose.onNodeWithContentDescription("Edit Planning").performClick()
		compose.onNode(hasText("Planning") and hasSetTextAction()).performTextReplacement("Planning updated")
		compose.onNodeWithText("Save").performClick()

		compose.onNodeWithContentDescription("Delete Planning").performClick()
		compose.onNodeWithText("Delete", useUnmergedTree = true).performClick()

		compose.runOnIdle {
			assertEquals(listOf("todo.update", "event.create", "event.update", "event.delete"), source.enqueued.map { it.first })
			assertEquals("Review", source.enqueued[1].second["title"]?.toString()?.trim('"'))
			assertEquals("UTC", source.enqueued[1].second["at"]?.jsonObject?.get("timeZone")?.toString()?.trim('"'))
			assertEquals("14", source.enqueued[1].second["at"]?.jsonObject?.get("hour")?.toString())
			assertEquals("15", source.enqueued[1].second["at"]?.jsonObject?.get("minute")?.toString())
			assertEquals("10", source.enqueued[1].second["metadata"]?.jsonObject?.get("reminderMinutesBefore")?.toString())
			assertEquals("weekly", source.enqueued[1].second["recurrence"]?.jsonObject?.get("frequency")?.jsonPrimitive?.content)
			assertEquals("2", source.enqueued[1].second["recurrence"]?.jsonObject?.get("interval")?.toString())
			assertEquals("3", source.enqueued[1].second["recurrence"]?.jsonObject?.get("count")?.toString())
			assertEquals(7, source.enqueued.last().second["id"]?.toString()?.toInt())
		}
	}

	@Test
	fun calendarBackPreservesTheLatestDraftUntilItIsExplicitlyDiscarded() {
		val start = LocalDateTime.now().plusDays(2).withHour(10).withMinute(30).withSecond(0).withNano(0)
		val source = FakePrimarySource(rows = mapOf("events" to listOf(eventRow(start))))
		compose.setContent { ClaraTheme { CalendarScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		compose.onNodeWithContentDescription("Edit Planning").performClick()
		compose.onNode(hasText("Planning") and hasSetTextAction()).performTextReplacement("Planning on phone")
		compose.runOnIdle { assertTrue(source.drafts.values.any { it.contains("Planning on phone") }) }
		UiDevice.getInstance(InstrumentationRegistry.getInstrumentation()).pressBack()
		compose.onNodeWithText("Planning").assertIsDisplayed()
		compose.onNodeWithContentDescription("Edit Planning").performClick()
		compose.onNode(hasText("Planning on phone") and hasSetTextAction()).assertIsDisplayed()
		compose.onNodeWithText("Discard").performClick()

		compose.runOnIdle { assertTrue(source.drafts.isEmpty()) }
		compose.onNodeWithContentDescription("Edit Planning").performClick()
		compose.onNode(hasText("Planning") and hasSetTextAction()).assertIsDisplayed()
	}

	@Test
	fun deviceOwnedCalendarEventsStayReadOnlyUntilExplicitlyLinked() {
		val start = LocalDateTime.now().plusDays(2).withHour(10).withMinute(30).withSecond(0).withNano(0)
		val source =
			FakePrimarySource(
				rows =
					mapOf(
						"events" to listOf(eventRow(start)),
						"calendarLinks" to listOf(calendarLinkRow(ownership = "device_only")),
						"deviceCalendars" to listOf(deviceCalendarRow()),
					),
			)
		compose.setContent { ClaraTheme { CalendarScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		compose.onNodeWithText("Android · read-only in Clara").assertIsDisplayed()
		compose.onAllNodesWithContentDescription("Edit Planning").assertCountEquals(0)
		compose.onAllNodesWithContentDescription("Delete Planning").assertCountEquals(0)
		compose.onNodeWithText("Planning").performClick()
		compose.onNodeWithText("Link both ways").performClick()

		compose.runOnIdle {
			assertEquals("phone.calendar.promote", source.enqueued.single().first)
			assertEquals("link-7", source.enqueued.single().second["link_id"]?.jsonPrimitive?.content)
		}
	}

	@Test
	fun calendarConflictsExplainChoicesAndQueueTheSelectedResolution() {
		val start = LocalDateTime.now().plusDays(2).withHour(10).withMinute(30).withSecond(0).withNano(0)
		val source =
			FakePrimarySource(
				rows =
					mapOf(
						"events" to listOf(eventRow(start)),
						"calendarLinks" to listOf(calendarLinkRow(state = "conflict", conflict = true)),
						"deviceCalendars" to listOf(deviceCalendarRow()),
					),
			)
		compose.setContent { ClaraTheme { CalendarScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		compose.onNodeWithText("Needs a choice").assertIsDisplayed().performClick()
		compose.onNodeWithText("Android and Clara both changed title, start time. Nothing has been overwritten.").assertIsDisplayed()
		compose.onNodeWithText("Keep both").performClick()

		compose.runOnIdle {
			assertEquals("phone.calendar.conflict.resolve", source.enqueued.single().first)
			assertEquals("duplicate", source.enqueued.single().second["resolution"]?.jsonPrimitive?.content)
		}
	}

	@Test
	fun ClaraOnlyEventsCanBeLinkedToAnExplicitWritableCalendar() {
		val start = LocalDateTime.now().plusDays(2).withHour(10).withMinute(30).withSecond(0).withNano(0)
		val source =
			FakePrimarySource(
				rows =
					mapOf(
						"events" to listOf(eventRow(start)),
						"deviceCalendars" to listOf(deviceCalendarRow()),
					),
			)
		compose.setContent { ClaraTheme { CalendarScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		compose.onNodeWithContentDescription("Edit Planning").performClick()
		compose.onNodeWithText("Add to Android calendar").performClick()
		compose.onNodeWithText("Work").performClick()

		compose.runOnIdle {
			assertEquals("phone.calendar.link", source.enqueued.single().first)
			assertEquals("10", source.enqueued.single().second["provider_calendar_id"]?.jsonPrimitive?.content)
			assertEquals("7", source.enqueued.single().second["event_id"]?.jsonPrimitive?.content)
		}
	}

	@Test
	fun recurringEventsRenderEachOccurrenceAndEditTheUnderlyingSeries() {
		val start = LocalDateTime.now().plusDays(2).withHour(10).withMinute(30).withSecond(0).withNano(0)
		val rule = buildJsonObject { put("@type", "RecurrenceRule"); put("frequency", "daily"); put("count", 3) }
		val source =
			FakePrimarySource(
				rows =
					mapOf(
						"events" to
							listOf(
								eventRow(
									start,
									recurrence = rule,
									recurrenceSet =
										buildJsonObject {
											put("@type", "RecurrenceSet")
											put("sourceIds", buildJsonArray { add(JsonPrimitive("series-7")) })
											put("rules", buildJsonArray { add(rule) })
											put("additionalDates", buildJsonArray {})
											put("exclusionRules", buildJsonArray {})
											put("excludedDates", buildJsonArray {})
											put("cancelled", false)
										},
								),
								eventRow(start.plusMonths(18), id = 8, title = "Later event"),
							),
					),
			)
		compose.setContent { ClaraTheme { CalendarScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		compose.onAllNodesWithContentDescription("Edit Planning").assertCountEquals(3)
		compose.onAllNodesWithText("Later event").assertCountEquals(0)
		compose.onNodeWithText("Show later events").assertIsDisplayed().performClick()
		compose.onNodeWithText("Later event").assertIsDisplayed()
		compose.onAllNodesWithContentDescription("Edit Planning")[1].performClick()
		compose.onNodeWithText("Edit series").assertIsDisplayed()
		compose.onNode(hasText("Planning") and hasSetTextAction()).assertIsDisplayed()
		compose.onNodeWithContentDescription("Ends, After 3 occurrences").performScrollTo().assertIsDisplayed()
	}

	@Test
	fun linkedEventsCanMoveToAnotherExplicitWritableCalendar() {
		val start = LocalDateTime.now().plusDays(2).withHour(10).withMinute(30).withSecond(0).withNano(0)
		val source =
			FakePrimarySource(
				rows =
					mapOf(
						"events" to listOf(eventRow(start)),
						"calendarLinks" to listOf(calendarLinkRow()),
						"deviceCalendars" to
							listOf(
								deviceCalendarRow(),
								deviceCalendarRow(id = "20", displayName = "Personal"),
								deviceCalendarRow(id = "30", displayName = "Read only", writable = false),
							),
					),
			)
		compose.setContent { ClaraTheme { CalendarScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		compose.onNodeWithContentDescription("Edit Planning").performClick()
		compose.onNodeWithText("Move to another Android calendar").performClick()
		compose.onAllNodesWithText("Work").assertCountEquals(0)
		compose.onAllNodesWithText("Read only").assertCountEquals(0)
		compose.onNodeWithText("Personal").performClick()

		compose.runOnIdle {
			assertEquals("phone.calendar.move", source.enqueued.single().first)
			assertEquals("link-7", source.enqueued.single().second["link_id"]?.jsonPrimitive?.content)
			assertEquals("20", source.enqueued.single().second["provider_calendar_id"]?.jsonPrimitive?.content)
		}
	}

	@Test
	fun linkedEventsDoNotOfferMoveWithoutAnotherWritableCalendar() {
		val start = LocalDateTime.now().plusDays(2).withHour(10).withMinute(30).withSecond(0).withNano(0)
		val source =
			FakePrimarySource(
				rows =
					mapOf(
						"events" to listOf(eventRow(start)),
						"calendarLinks" to listOf(calendarLinkRow()),
						"deviceCalendars" to listOf(deviceCalendarRow()),
					),
			)
		compose.setContent { ClaraTheme { CalendarScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		compose.onNodeWithContentDescription("Edit Planning").performClick()
		compose.onAllNodesWithText("Move to another Android calendar").assertCountEquals(0)
	}

	@Test
	fun linkedEventsCanReturnToAndroidOnlyOwnership() {
		val start = LocalDateTime.now().plusDays(2).withHour(10).withMinute(30).withSecond(0).withNano(0)
		val source =
			FakePrimarySource(
				rows =
					mapOf(
						"events" to listOf(eventRow(start)),
						"calendarLinks" to listOf(calendarLinkRow()),
						"deviceCalendars" to listOf(deviceCalendarRow()),
					),
			)
		compose.setContent { ClaraTheme { CalendarScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		compose.onNodeWithContentDescription("Edit Planning").performClick()
		compose.onNodeWithText("Manage Android linkage").performClick()
		compose.onNodeWithText("Let Android manage it").performClick()

		compose.runOnIdle {
			assertEquals("phone.calendar.demote", source.enqueued.single().first)
			assertEquals("link-7", source.enqueued.single().second["link_id"]?.jsonPrimitive?.content)
		}
	}

	@Test
	fun linkedEventDemotionRemainsAtomicWithEditorState() {
		val start = LocalDateTime.now().plusDays(2).withHour(10).withMinute(30).withSecond(0).withNano(0)
		val source =
			FakePrimarySource(
				rows =
					mapOf(
						"events" to listOf(eventRow(start)),
						"calendarLinks" to listOf(calendarLinkRow()),
						"deviceCalendars" to listOf(deviceCalendarRow()),
					),
				enqueueSuccess = false,
			)
		compose.setContent { ClaraTheme { CalendarScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		compose.onNodeWithContentDescription("Edit Planning").performClick()
		compose.onNodeWithText("Manage Android linkage").performClick()
		compose.onNodeWithText("Let Android manage it").performClick()
		compose.onNodeWithText("Unable to queue change").assertIsDisplayed()
		compose.runOnIdle {
			assertTrue(source.enqueued.isEmpty())
			assertEquals("7", source.drafts["event:active-editor"])
			source.enqueueSuccess = true
		}
		compose.onNodeWithText("Let Android manage it").performClick()
		compose.runOnIdle {
			assertEquals("phone.calendar.demote", source.enqueued.single().first)
			assertTrue(source.drafts.isEmpty())
		}
	}

	@Test
	fun linkedEventsRequireConfirmationBeforeDeletingOnlyTheAndroidCopy() {
		val start = LocalDateTime.now().plusDays(2).withHour(10).withMinute(30).withSecond(0).withNano(0)
		val source =
			FakePrimarySource(
				rows =
					mapOf(
						"events" to listOf(eventRow(start)),
						"calendarLinks" to listOf(calendarLinkRow()),
						"deviceCalendars" to listOf(deviceCalendarRow()),
					),
			)
		compose.setContent { ClaraTheme { CalendarScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		compose.onNodeWithContentDescription("Edit Planning").performClick()
		compose.onNodeWithText("Manage Android linkage").performClick()
		compose.onNodeWithText("Keep only in Clara").performClick()
		compose.onNodeWithText("Remove from Android?").assertIsDisplayed()
		compose.onNodeWithText("Remove from Android").performClick()

		compose.runOnIdle {
			assertEquals("phone.calendar.detach", source.enqueued.single().first)
			assertEquals("link-7", source.enqueued.single().second["link_id"]?.jsonPrimitive?.content)
		}
	}

	@Test
	fun linkedEventDetachRemainsAtomicWithEditorState() {
		val start = LocalDateTime.now().plusDays(2).withHour(10).withMinute(30).withSecond(0).withNano(0)
		val source =
			FakePrimarySource(
				rows =
					mapOf(
						"events" to listOf(eventRow(start)),
						"calendarLinks" to listOf(calendarLinkRow()),
						"deviceCalendars" to listOf(deviceCalendarRow()),
					),
				enqueueSuccess = false,
			)
		compose.setContent { ClaraTheme { CalendarScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		compose.onNodeWithContentDescription("Edit Planning").performClick()
		compose.onNodeWithText("Manage Android linkage").performClick()
		compose.onNodeWithText("Keep only in Clara").performClick()
		compose.onNodeWithText("Remove from Android").performClick()
		compose.onNodeWithText("Could not queue the Android removal").assertIsDisplayed()
		compose.runOnIdle {
			assertTrue(source.enqueued.isEmpty())
			assertEquals("7", source.drafts["event:active-editor"])
			source.enqueueSuccess = true
		}
		compose.onNodeWithText("Remove from Android").performClick()
		compose.runOnIdle {
			assertEquals("phone.calendar.detach", source.enqueued.single().first)
			assertTrue(source.drafts.isEmpty())
		}
	}

	@Test
	fun linkedEventsCannotDeleteAnAndroidCopyThatHasNotBeenCreatedYet() {
		val start = LocalDateTime.now().plusDays(2).withHour(10).withMinute(30).withSecond(0).withNano(0)
		val source =
			FakePrimarySource(
				rows =
					mapOf(
						"events" to listOf(eventRow(start)),
						"calendarLinks" to listOf(calendarLinkRow(state = "pending_create", providerEventId = null)),
						"deviceCalendars" to listOf(deviceCalendarRow()),
					),
			)
		compose.setContent { ClaraTheme { CalendarScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		compose.onNodeWithContentDescription("Edit Planning").performClick()
		compose.onNodeWithText("Manage Android linkage").performClick()
		compose.onNodeWithText("Keep only in Clara").assertIsNotEnabled()
		compose.onNodeWithText("Wait for the current Android update", substring = true).assertIsDisplayed()
	}

	@Test
	fun calendarOwnershipDialogStaysOpenWhenTheChangeCannotBeQueued() {
		val start = LocalDateTime.now().plusDays(2).withHour(10).withMinute(30).withSecond(0).withNano(0)
		val source =
			FakePrimarySource(
				rows =
					mapOf(
						"events" to listOf(eventRow(start)),
						"calendarLinks" to listOf(calendarLinkRow()),
						"deviceCalendars" to listOf(deviceCalendarRow()),
					),
				enqueueSuccess = false,
			)
		compose.setContent { ClaraTheme { CalendarScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		compose.onNodeWithContentDescription("Edit Planning").performClick()
		compose.onNodeWithText("Manage Android linkage").performClick()
		compose.onNodeWithText("Let Android manage it").performClick()

		compose.onNodeWithText("Android linkage").assertIsDisplayed()
		compose.onNodeWithText("Unable to queue change").assertIsDisplayed()
	}

	@Test
	fun calendarEventEditsAndDeletesRemainRecoverableWhenQueueingFails() {
		val start = LocalDateTime.now().plusDays(2).withHour(10).withMinute(30).withSecond(0).withNano(0)
		val source = FakePrimarySource(rows = mapOf("events" to listOf(eventRow(start))), enqueueSuccess = false)
		compose.setContent { ClaraTheme { CalendarScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		compose.onNodeWithContentDescription("Edit Planning").performClick()
		compose.onNode(hasText("Planning") and hasSetTextAction()).performTextReplacement("Planning offline")
		compose.onNodeWithText("Save").performClick()
		compose.onNodeWithText("Couldn’t save the event locally. Try again.").assertIsDisplayed()
		compose.onNode(hasText("Planning offline") and hasSetTextAction()).assertIsDisplayed()
		compose.runOnIdle { source.enqueueSuccess = true }
		compose.onNodeWithText("Save").performClick()

		compose.runOnIdle { source.enqueueSuccess = false }
		compose.onNodeWithContentDescription("Delete Planning").performClick()
		compose.onNodeWithText("Delete", useUnmergedTree = true).performClick()
		compose.onNodeWithText("Couldn’t save the deletion locally. Try again.").assertIsDisplayed()
		compose.onNodeWithText("Delete “Planning”?").assertIsDisplayed()
		compose.runOnIdle { source.enqueueSuccess = true }
		compose.onNodeWithText("Delete", useUnmergedTree = true).performClick()

		compose.runOnIdle { assertEquals(listOf("event.update", "event.delete"), source.enqueued.map { it.first }) }
	}

	@Test
	fun calendarEditorKeepsCurrentInputVisibleAndReportsDraftPersistenceFailure() {
		val start = LocalDateTime.now().plusDays(2).withHour(10).withMinute(30).withSecond(0).withNano(0)
		val source = FakePrimarySource(rows = mapOf("events" to listOf(eventRow(start))))
		compose.setContent { ClaraTheme { CalendarScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		compose.onNodeWithContentDescription("Edit Planning").performClick()
		compose.runOnIdle { source.draftSaveSuccess = false }
		compose.onNode(hasText("Planning") and hasSetTextAction()).performTextReplacement("Lost event edit")

		compose.onNodeWithText("Couldn’t save this event draft locally. Free storage and try again.").assertIsDisplayed()
		compose.onNode(hasText("Lost event edit") and hasSetTextAction()).assertIsDisplayed()
		compose.runOnIdle {
			assertTrue(source.drafts.values.none { it.contains("Lost event edit") })
			source.draftSaveSuccess = true
		}
		compose.onNode(hasText("Lost event edit") and hasSetTextAction()).performTextReplacement("Durable event edit")
		compose.onNode(hasText("Durable event edit") and hasSetTextAction()).assertIsDisplayed()
		compose.waitUntil(5_000) { source.drafts.values.any { it.contains("Durable event edit") } }
	}

	@Test
	fun calendarSaveAndDiscardRemainAtomicWithDraftState() {
		val start = LocalDateTime.now().plusDays(2).withHour(10).withMinute(30).withSecond(0).withNano(0)
		val source = FakePrimarySource(rows = mapOf("events" to listOf(eventRow(start))))
		compose.setContent { ClaraTheme { CalendarScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		compose.onNodeWithContentDescription("Edit Planning").performClick()
		compose.onNode(hasText("Planning") and hasSetTextAction()).performTextReplacement("Durable atomic event")
		compose.runOnIdle {
			assertTrue(source.drafts.values.any { it.contains("Durable atomic event") })
			source.draftSaveSuccess = false
		}
		compose.onNodeWithText("Save").performClick()
		compose.onNodeWithText("Couldn’t save the event locally. Try again.").assertIsDisplayed()
		compose.runOnIdle {
			assertTrue(source.enqueued.isEmpty())
			assertTrue(source.drafts.values.any { it.contains("Durable atomic event") })
			assertEquals("7", source.drafts["event:active-editor"])
		}

		compose.onNodeWithText("Discard").performClick()
		compose.onNodeWithText("Couldn’t discard this event draft safely. Try again.").assertIsDisplayed()
		compose.onNodeWithText("Edit event").assertIsDisplayed()
		compose.runOnIdle {
			assertTrue(source.drafts.values.any { it.contains("Durable atomic event") })
			source.draftSaveSuccess = true
		}
		compose.onNodeWithText("Save").performClick()
		compose.runOnIdle {
			assertEquals("event.update", source.enqueued.single().first)
			assertTrue(source.drafts.isEmpty())
		}
	}

	@Test
	fun calendarEditorDoesNotOpenWhenItsActiveMarkerCannotBeSaved() {
		val source = FakePrimarySource(draftSaveSuccess = false)
		compose.setContent { ClaraTheme { CalendarScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		compose.onNodeWithContentDescription("Add event").performClick()

		compose.onAllNodesWithText("New event").assertCountEquals(0)
		compose.onNodeWithText("Couldn’t open the event editor safely. Free storage and try again.").assertIsDisplayed()
	}

	@Test
	fun calendarTodoToggleReportsARejectedLocalWrite() {
		val start = LocalDateTime.now().plusDays(2).withHour(10).withMinute(30).withSecond(0).withNano(0)
		val source = FakePrimarySource(rows = mapOf("todos" to listOf(datedTodoRow(start))), enqueueSuccess = false)
		compose.setContent { ClaraTheme { CalendarScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		compose.onNodeWithContentDescription("Complete Calendar commitment").performClick()
		compose.onNodeWithText("Couldn’t save the todo change locally. Try again.").assertIsDisplayed()
		compose.runOnIdle {
			assertTrue(source.enqueued.isEmpty())
			source.enqueueSuccess = true
		}
		compose.onNodeWithContentDescription("Complete Calendar commitment").performClick()

		compose.runOnIdle { assertEquals("todo.update", source.enqueued.single().first) }
	}

	@Test
	fun calendarExplainsBlockedTodosAndCannotQueueTheirCompletion() {
		val due = LocalDateTime.now().plusDays(2).withHour(10).withMinute(30).withSecond(0).withNano(0)
		val prerequisite =
			buildJsonObject {
				put("id", 10)
				put("title", "Finish the prerequisite")
				put("done", false)
			}
		val blocked =
			datedTodoRow(due).let { row ->
				JsonObject(row + ("dependency_ids" to buildJsonArray { add(JsonPrimitive(10)) }))
			}
		val source = FakePrimarySource(rows = mapOf("todos" to listOf(prerequisite, blocked)))
		compose.setContent { ClaraTheme { CalendarScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		compose.onNodeWithText("Blocked until Finish the prerequisite").assertIsDisplayed()
		compose
			.onNodeWithContentDescription("Complete Calendar commitment, blocked until Finish the prerequisite")
			.assertIsNotEnabled()
		compose.runOnIdle { assertTrue(source.enqueued.isEmpty()) }
	}

	@Test
	fun calendarLinkSelectionStaysOpenUntilTheLinkIsDurablyQueued() {
		val start = LocalDateTime.now().plusDays(2).withHour(10).withMinute(30).withSecond(0).withNano(0)
		val source =
			FakePrimarySource(
				rows = mapOf("events" to listOf(eventRow(start)), "deviceCalendars" to listOf(deviceCalendarRow())),
				enqueueSuccess = false,
			)
		compose.setContent { ClaraTheme { CalendarScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		compose.onNodeWithContentDescription("Edit Planning").performClick()
		compose.onNodeWithText("Add to Android calendar").performClick()
		compose.onNodeWithText("Work").performClick()
		compose.onNodeWithText("Unable to queue change").assertIsDisplayed()
		compose.onNodeWithText("Add “Planning” to Android").assertIsDisplayed()
		compose.runOnIdle { source.enqueueSuccess = true }
		compose.onNodeWithText("Work").performClick()

		compose.runOnIdle { assertEquals("phone.calendar.link", source.enqueued.single().first) }
	}

	@Test
	fun calendarMoveSelectionStaysOpenUntilTheMoveIsDurablyQueued() {
		val start = LocalDateTime.now().plusDays(2).withHour(10).withMinute(30).withSecond(0).withNano(0)
		val source =
			FakePrimarySource(
				rows =
					mapOf(
						"events" to listOf(eventRow(start)),
						"calendarLinks" to listOf(calendarLinkRow()),
						"deviceCalendars" to listOf(deviceCalendarRow(), deviceCalendarRow(id = "20", displayName = "Personal")),
					),
				enqueueSuccess = false,
			)
		compose.setContent { ClaraTheme { CalendarScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		compose.onNodeWithContentDescription("Edit Planning").performClick()
		compose.onNodeWithText("Move to another Android calendar").performClick()
		compose.onNodeWithText("Personal").performClick()
		compose.onNodeWithText("Unable to queue change").assertIsDisplayed()
		compose.onNodeWithText("Move “Planning”").assertIsDisplayed()
		compose.runOnIdle { source.enqueueSuccess = true }
		compose.onNodeWithText("Personal").performClick()

		compose.runOnIdle { assertEquals("phone.calendar.move", source.enqueued.single().first) }
	}

	@Test
	fun AndroidOnlyCalendarPromotionStaysOpenUntilItIsDurablyQueued() {
		val start = LocalDateTime.now().plusDays(2).withHour(10).withMinute(30).withSecond(0).withNano(0)
		val source =
			FakePrimarySource(
				rows =
					mapOf(
						"events" to listOf(eventRow(start)),
						"calendarLinks" to listOf(calendarLinkRow(ownership = "device_only")),
						"deviceCalendars" to listOf(deviceCalendarRow()),
					),
				enqueueSuccess = false,
			)
		compose.setContent { ClaraTheme { CalendarScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		compose.onNodeWithText("Planning").performClick()
		compose.onNodeWithText("Link both ways").performClick()
		compose.onNodeWithText("Unable to queue change").assertIsDisplayed()
		compose.onNodeWithText("Link both ways").assertIsDisplayed()
		compose.runOnIdle { source.enqueueSuccess = true }
		compose.onNodeWithText("Link both ways").performClick()

		compose.runOnIdle { assertEquals("phone.calendar.promote", source.enqueued.single().first) }
	}

	@Test
	fun calendarConflictChoiceStaysOpenUntilItIsDurablyQueued() {
		val start = LocalDateTime.now().plusDays(2).withHour(10).withMinute(30).withSecond(0).withNano(0)
		val source =
			FakePrimarySource(
				rows =
					mapOf(
						"events" to listOf(eventRow(start)),
						"calendarLinks" to listOf(calendarLinkRow(state = "conflict", conflict = true)),
						"deviceCalendars" to listOf(deviceCalendarRow()),
					),
				enqueueSuccess = false,
			)
		compose.setContent { ClaraTheme { CalendarScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		compose.onNodeWithText("Needs a choice").performClick()
		compose.onNodeWithText("Keep Clara").performClick()
		compose.onNodeWithText("Unable to queue change").assertIsDisplayed()
		compose.onNodeWithText("Choose which change to keep").assertIsDisplayed()
		compose.runOnIdle { source.enqueueSuccess = true }
		compose.onNodeWithText("Keep Clara").performClick()

		compose.runOnIdle { assertEquals("phone.calendar.conflict.resolve", source.enqueued.single().first) }
	}

	@Test
	fun todosCreateCompleteReorderEditAndDeleteWithDependencies() {
		val source = FakePrimarySource(rows = mapOf("todos" to todoRows()))
		compose.setContent {
			ClaraTheme {
				TodosScreen(
					ClaraRepository(source),
					requestReminderAccess = {},
					pickDate = { _, _, selected -> selected(LocalDate.of(2026, 8, 27)) },
					pickTime = { _, _, selected -> selected(LocalTime.of(9, 0)) },
				)
			}
		}

		compose.onNodeWithText("Open").assertIsSelected()
		compose.onNodeWithText("Completed").assertIsNotSelected().performClick().assertIsSelected()
		compose.onNodeWithText("Open").performClick().assertIsSelected()
		val foundationTop = compose.onNodeWithText("Foundation").fetchSemanticsNode().boundsInRoot.top
		val dependentTop = compose.onNodeWithText("Dependent").fetchSemanticsNode().boundsInRoot.top
		assertTrue(foundationTop < dependentTop)
		compose.onNodeWithContentDescription("Complete Foundation").assertIsEnabled()
		compose.onNodeWithContentDescription("Complete Dependent").assertIsNotEnabled()
		compose.onAllNodesWithText("First").assertCountEquals(0)
		compose.onAllNodesWithText("Second").assertCountEquals(0)
		compose.onAllNodesWithText("HIGH").assertCountEquals(0)
		compose.onAllNodesWithContentDescription("Move up").assertCountEquals(0)
		compose.onAllNodesWithContentDescription("Move down").assertCountEquals(0)
		val moveEarlier =
			compose.onNodeWithTag("Todo item 3").fetchSemanticsNode().config[SemanticsActions.CustomActions]
				.first { it.label == "Move earlier" }
		compose.runOnIdle { assertTrue(moveEarlier.action()) }
		compose.onNodeWithContentDescription("Edit Dependent").performClick()
		compose.onNode(hasText("Dependent") and hasSetTextAction()).performTextReplacement("Dependent updated")
		compose.onNodeWithText("Save").performClick()

		compose.onNodeWithContentDescription("Delete Dependent").performClick()
		compose.onNodeWithText("Delete", useUnmergedTree = true).performClick()

		compose.onNodeWithContentDescription("Add todo").performClick()
		compose.onNodeWithText("Title").performTextInput("Ship app")
		compose.onAllNodesWithText("high").assertCountEquals(0)
		compose.onNodeWithTag("Todo tag input").performScrollTo().performTextInput("rel")
		compose.onNodeWithText("release").performClick()
		compose.onNodeWithText("release · main").assertIsDisplayed()
		compose.onNodeWithTag("Todo tag input").performTextInput("personal")
		compose.onNodeWithText("Create “personal”").performClick()
		compose.onNodeWithText("personal").performClick()
		compose.onNodeWithText("personal · main").assertIsDisplayed()
		compose.onNodeWithText("Blocked until").performScrollTo().performClick()
		compose.onNodeWithContentDescription("Depends on Foundation").performScrollTo().performClick()
		compose.onNodeWithText("Choose date").performScrollTo().performClick()
		compose.onNodeWithText("Add time").performScrollTo().performClick()
		compose.onNodeWithText("Off").performScrollTo().performClick()
		compose.onNodeWithText("1 hour").performClick()
		compose.onNodeWithText("Save").performClick()

		compose.runOnIdle {
			assertEquals(
				listOf("todo.update", "todo.update", "todo.delete", "todo.create"),
				source.enqueued.map { it.first },
			)
			val created = source.enqueued.last().second
			assertEquals("Ship app", created["title"]?.toString()?.trim('"'))
			assertTrue("priority" !in created)
			assertTrue(created["dependencyIds"].toString().contains("1"))
			assertEquals("[\"personal\",\"release\"]", created["tags"].toString())
			assertEquals("60", created["metadata"]?.jsonObject?.get("reminderMinutesBefore")?.toString())
		}
	}

	@Test
	fun blockedTodosSitUnderTheirVisibleBlocker() {
		val source = FakePrimarySource(rows = mapOf("todos" to todoRows()))
		compose.setContent { ClaraTheme { TodosScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		compose.onNodeWithText("Blocked by Foundation").assertIsDisplayed()
		val foundationTop = compose.onNodeWithText("Foundation").fetchSemanticsNode().boundsInRoot.top
		val independentTop = compose.onNodeWithText("Independent").fetchSemanticsNode().boundsInRoot.top
		val blockedTop = compose.onNodeWithText("Dependent").fetchSemanticsNode().boundsInRoot.top
		assertTrue(foundationTop < blockedTop)
		assertTrue(blockedTop < independentTop)
		compose.onNodeWithContentDescription("Complete Dependent").assertIsNotEnabled()
	}

	@Test
	fun todoActionsRemainRecoverableWhenQueueingFails() {
		val source = FakePrimarySource(rows = mapOf("todos" to todoRows()), enqueueSuccess = false)
		compose.setContent { ClaraTheme { TodosScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		compose.onNodeWithContentDescription("Complete Foundation").performClick()
		compose.onNodeWithText("Couldn’t save the todo change locally. Try again.").assertIsDisplayed()
		compose.runOnIdle {
			assertTrue(source.enqueued.isEmpty())
			source.enqueueSuccess = true
		}
		compose.onNodeWithContentDescription("Complete Foundation").performClick()

		compose.runOnIdle { source.enqueueSuccess = false }
		compose.onNodeWithContentDescription("Edit Foundation").performClick()
		compose.onNode(hasText("Foundation") and hasSetTextAction()).performTextReplacement("Foundation offline")
		compose.onNodeWithText("Save").performClick()
		compose.onNodeWithText("Couldn’t save the todo locally. Try again.").assertIsDisplayed()
		compose.onNode(hasText("Foundation offline") and hasSetTextAction()).assertIsDisplayed()
		compose.runOnIdle { source.enqueueSuccess = true }
		compose.onNodeWithText("Save").performClick()

		compose.runOnIdle { source.enqueueSuccess = false }
		compose.onNodeWithContentDescription("Edit Foundation").performClick()
		compose.onNodeWithText("Archive").performClick()
		compose.onNodeWithText("Couldn’t save the archive change locally. Try again.").assertIsDisplayed()
		compose.onNodeWithText("Edit todo").assertIsDisplayed()
		compose.runOnIdle { source.enqueueSuccess = true }
		compose.onNodeWithText("Archive").performClick()

		compose.runOnIdle { source.enqueueSuccess = false }
		compose.onNodeWithContentDescription("Delete Foundation").performClick()
		compose.onNodeWithText("Delete", useUnmergedTree = true).performClick()
		compose.onNodeWithText("Couldn’t save the deletion locally. Try again.").assertIsDisplayed()
		compose.onNodeWithText("Delete “Foundation”?").assertIsDisplayed()
		compose.runOnIdle { source.enqueueSuccess = true }
		compose.onNodeWithText("Delete", useUnmergedTree = true).performClick()

		compose.runOnIdle {
			assertEquals(listOf("todo.update", "todo.update", "todo.update", "todo.delete"), source.enqueued.map { it.first })
		}
	}

	@Test
	fun todoEditorKeepsCurrentInputVisibleAndReportsDraftPersistenceFailure() {
		val source = FakePrimarySource(rows = mapOf("todos" to todoRows()))
		compose.setContent { ClaraTheme { TodosScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		compose.onNodeWithContentDescription("Edit Foundation").performClick()
		compose.runOnIdle { source.draftSaveSuccess = false }
		compose.onNode(hasText("Foundation") and hasSetTextAction()).performTextReplacement("Lost edit")

		compose.onNodeWithText("Couldn’t save this todo draft locally. Free storage and try again.").assertIsDisplayed()
		compose.onNode(hasText("Lost edit") and hasSetTextAction()).assertIsDisplayed()
		compose.runOnIdle {
			assertTrue(source.drafts.values.none { it.contains("Lost edit") })
			source.draftSaveSuccess = true
		}
		compose.onNode(hasText("Lost edit") and hasSetTextAction()).performTextReplacement("Durable edit")
		compose.onNode(hasText("Durable edit") and hasSetTextAction()).assertIsDisplayed()
		compose.waitUntil(5_000) { source.drafts.values.any { it.contains("Durable edit") } }
	}

	@Test
	fun todoSaveAndDiscardRemainAtomicWithDraftState() {
		val source = FakePrimarySource(rows = mapOf("todos" to todoRows()))
		compose.setContent { ClaraTheme { TodosScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		compose.onNodeWithContentDescription("Edit Foundation").performClick()
		compose.onNode(hasText("Foundation") and hasSetTextAction()).performTextReplacement("Durable atomic todo")
		compose.runOnIdle {
			assertTrue(source.drafts.values.any { it.contains("Durable atomic todo") })
			source.draftSaveSuccess = false
		}
		compose.onNodeWithText("Save").performClick()
		compose.onNodeWithText("Couldn’t save the todo locally. Try again.").assertIsDisplayed()
		compose.runOnIdle {
			assertTrue(source.enqueued.isEmpty())
			assertTrue(source.drafts.values.any { it.contains("Durable atomic todo") })
			assertEquals("1", source.drafts["todo:active-editor"])
		}

		compose.onNodeWithText("Discard").performClick()
		compose.onNodeWithText("Couldn’t discard this todo draft safely. Try again.").assertIsDisplayed()
		compose.onNodeWithText("Edit todo").assertIsDisplayed()
		compose.runOnIdle {
			assertTrue(source.drafts.values.any { it.contains("Durable atomic todo") })
			source.draftSaveSuccess = true
		}
		compose.onNodeWithText("Save").performClick()
		compose.runOnIdle {
			assertEquals("todo.update", source.enqueued.single().first)
			assertTrue(source.drafts.isEmpty())
		}
	}

	@Test
	fun todoEditorDoesNotOpenWhenItsActiveMarkerCannotBeSaved() {
		val source = FakePrimarySource(rows = mapOf("todos" to todoRows()), draftSaveSuccess = false)
		compose.setContent { ClaraTheme { TodosScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		compose.onNodeWithContentDescription("Add todo").performClick()

		compose.onAllNodesWithText("New todo").assertCountEquals(0)
		compose.onNodeWithText("Couldn’t open the todo editor safely. Free storage and try again.").assertIsDisplayed()
	}

	@Test
	fun rejectedAccessibleTodoMoveKeepsTheVisibleOrder() {
		val source = FakePrimarySource(rows = mapOf("todos" to todoRows()), enqueueSuccess = false)
		compose.setContent { ClaraTheme { TodosScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		val moveEarlier =
			compose.onNodeWithTag("Todo item 3").fetchSemanticsNode().config[SemanticsActions.CustomActions]
				.first { it.label == "Move earlier" }
		compose.runOnIdle { assertTrue(moveEarlier.action()) }

		compose.onNodeWithText("Couldn’t save the new todo order locally. Try again.").assertIsDisplayed()
		compose.waitUntil(5_000) {
			compose.onNodeWithText("Foundation").fetchSemanticsNode().boundsInRoot.top <
				compose.onNodeWithText("Independent").fetchSemanticsNode().boundsInRoot.top
		}
		compose.runOnIdle { assertTrue(source.enqueued.isEmpty()) }
	}

	@Test
	fun failedTodoDragRestoresTheVisibleOrder() {
		val source = FakePrimarySource(rows = mapOf("todos" to todoRows()), enqueueSuccess = false)
		compose.setContent { ClaraTheme { TodosScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		val independent = compose.onNodeWithTag("Todo item 3")
		val height = independent.fetchSemanticsNode().boundsInRoot.height
		independent.performTouchInput {
			down(center)
			advanceEventTime(300)
			moveBy(Offset(0f, -8f))
			advanceEventTime(100)
			moveBy(Offset(0f, -(height + 24f)), 600)
			advanceEventTime(100)
			up()
		}

		compose.onNodeWithText("Couldn’t save the new todo order locally. Try again.").assertIsDisplayed()
		val foundationTop = compose.onNodeWithText("Foundation").fetchSemanticsNode().boundsInRoot.top
		val independentTop = compose.onNodeWithText("Independent").fetchSemanticsNode().boundsInRoot.top
		assertTrue(foundationTop < independentTop)
		compose.runOnIdle { assertTrue(source.enqueued.isEmpty()) }
	}

	@Test
	fun todoBackPreservesTheLatestDraftUntilItIsExplicitlyDiscarded() {
		val source = FakePrimarySource(rows = mapOf("todos" to todoRows()))
		compose.setContent { ClaraTheme { TodosScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		compose.onNodeWithContentDescription("Edit Foundation").performClick()
		compose.onNode(hasText("Foundation") and hasSetTextAction()).performTextReplacement("Foundation on phone")
		compose.onNodeWithTag("Todo tag input").performScrollTo().performTextInput("unfinished tag")
		compose.runOnIdle { assertTrue(source.drafts.values.any { it.contains("Foundation on phone") }) }
		UiDevice.getInstance(InstrumentationRegistry.getInstrumentation()).pressBack()
		compose.onNodeWithText("Foundation").assertIsDisplayed()
		compose.onNodeWithContentDescription("Edit Foundation").performClick()
		compose.onNode(hasText("Foundation on phone") and hasSetTextAction()).assertTextContains("Foundation on phone")
		compose.onNodeWithTag("Todo tag input").performScrollTo().assertTextContains("unfinished tag")
		compose.onNodeWithText("Discard").performClick()

		compose.runOnIdle { assertTrue(source.drafts.isEmpty()) }
		compose.onNodeWithContentDescription("Edit Foundation").performClick()
		compose.onNode(hasText("Foundation") and hasSetTextAction()).assertIsDisplayed()
	}

	@Test
	fun todosSearchArchiveRestoreAndConfigureRecurrence() {
		val source = FakePrimarySource(rows = mapOf("todos" to todoRows()))
		compose.setContent {
			ClaraTheme {
				TodosScreen(
					ClaraRepository(source),
					requestReminderAccess = {},
					pickDate = { _, _, selected -> selected(LocalDate.of(2026, 9, 1)) },
				)
			}
		}

		compose.onNodeWithText("Archived").performClick().assertIsSelected()
		compose.onNodeWithText("Old project").assertIsDisplayed()
		compose.onNodeWithContentDescription("Search todos").performClick()
		compose.onNodeWithTag("Todo search").performTextInput("missing")
		compose.onNodeWithText("No matching todos").assertIsDisplayed()
		compose.onNodeWithTag("Todo search").performTextReplacement("old")
		compose.onNodeWithText("Old project").assertIsDisplayed()
		compose.onNodeWithContentDescription("Edit Old project").performClick()
		compose.onNodeWithText("Restore").performClick()

		compose.onNodeWithContentDescription("Close todo search").performClick()
		compose.onNodeWithText("Open").performClick()
		compose.onNodeWithContentDescription("Edit Foundation").performClick()
		compose.onNodeWithText("Choose date").performScrollTo().performClick()
		compose.onNodeWithText("Does not repeat").performScrollTo().performClick()
		compose.onNodeWithText("Weekly").performClick()
		compose.onNodeWithText("Save").performClick()
		compose.onNodeWithContentDescription("Edit Foundation").performClick()
		compose.onNodeWithText("Archive").performClick()

		compose.runOnIdle {
			assertEquals(listOf("todo.update", "todo.update", "todo.update"), source.enqueued.map { it.first })
			assertEquals("false", source.enqueued[0].second["archived"].toString())
			assertEquals("weekly", source.enqueued[1].second["recurrence"]?.jsonObject?.get("frequency")?.jsonPrimitive?.content)
			assertEquals("true", source.enqueued[2].second["archived"].toString())
		}
	}

	@Test
	fun todosReorderWithLongPressDrag() {
		val source = FakePrimarySource(rows = mapOf("todos" to todoRows()))
		compose.setContent { ClaraTheme { TodosScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		val independent = compose.onNodeWithTag("Todo item 3")
		val height = independent.fetchSemanticsNode().boundsInRoot.height
		independent.performTouchInput {
			down(center)
			advanceEventTime(300)
			moveBy(Offset(0f, -8f))
			advanceEventTime(100)
			moveBy(Offset(0f, -(height + 24f)), 600)
			advanceEventTime(100)
			up()
		}

		compose.waitUntil(5_000) { source.enqueued.isNotEmpty() }
		val independentTop = compose.onNodeWithText("Independent").fetchSemanticsNode().boundsInRoot.top
		val foundationTop = compose.onNodeWithText("Foundation").fetchSemanticsNode().boundsInRoot.top
		assertTrue(independentTop < foundationTop)
		compose.runOnIdle {
			assertEquals("todo.update", source.enqueued.single().first)
			assertEquals("3", source.enqueued.single().second["id"].toString())
			assertTrue(source.enqueued.single().second["sortOrder"].toString().toDouble() < 1.0)
		}
	}

	@Test
	fun todosRightwardDragNestsUnderRowAbove() {
		val source =
			FakePrimarySource(
				rows =
					mapOf(
						"todos" to
							listOf(
								todoRow(1, "Parent", "0"),
								todoRow(2, "Sibling", "1024"),
								todoRow(3, "Moved", "2048"),
							),
					),
			)
		compose.setContent { ClaraTheme { TodosScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		val moved = compose.onNodeWithTag("Todo item 3")
		val height = moved.fetchSemanticsNode().boundsInRoot.height
		moved.performTouchInput {
			down(center)
			advanceEventTime(300)
			moveBy(Offset(64f, -8f))
			advanceEventTime(100)
			moveBy(Offset(0f, -(height + 24f)), 600)
			advanceEventTime(100)
			up()
		}

		compose.waitUntil(5_000) { source.enqueued.size == 1 }
		compose.runOnIdle {
			val update = source.enqueued.single()
			assertEquals("todo.update", update.first)
			assertEquals("3", update.second["id"].toString())
			assertEquals("[1]", update.second["dependencyIds"].toString())
		}
	}

	@Test
	fun todosKeepThePreviewStableAndPersistOnlyAfterRelease() {
		val source = FakePrimarySource(rows = mapOf("todos" to todoRows()))
		compose.setContent { ClaraTheme { TodosScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		val independent = compose.onNodeWithTag("Todo item 3")
		val height = independent.fetchSemanticsNode().boundsInRoot.height
		independent.performTouchInput {
			down(center)
			advanceEventTime(300)
			moveBy(Offset(0f, -8f))
			advanceEventTime(100)
			moveBy(Offset(0f, -(height + 24f)), 600)
		}
		compose.waitForIdle()

		val previewTop = compose.onNodeWithText("Independent").fetchSemanticsNode().boundsInRoot.top
		val foundationTop = compose.onNodeWithText("Foundation").fetchSemanticsNode().boundsInRoot.top
		assertTrue(previewTop < foundationTop)
		compose.runOnIdle { assertTrue(source.enqueued.isEmpty()) }

		source.replaceRows(
			"todos",
			todoRows() +
				buildJsonObject {
					put("id", 5); put("title", "Arrived during drag"); put("description", "Concurrent Core update")
					put("done", false); put("priority", "normal"); put("sortOrder", "3")
					put("tags", buildJsonArray {}); put("dependencyIds", buildJsonArray {})
				},
		)
		compose.mainClock.advanceTimeBy(1_000)
		compose.waitForIdle()
		val settledPreviewTop = compose.onNodeWithText("Independent").fetchSemanticsNode().boundsInRoot.top
		assertEquals(previewTop, settledPreviewTop, 0.5f)
		compose.onAllNodesWithText("Arrived during drag").assertCountEquals(0)
		compose.runOnIdle { assertTrue(source.enqueued.isEmpty()) }

		independent.performTouchInput { up() }
		compose.waitUntil(5_000) { source.enqueued.size == 1 }
		compose.onNodeWithText("Arrived during drag").assertIsDisplayed()
		assertTrue(
			compose.onNodeWithText("Independent").fetchSemanticsNode().boundsInRoot.top <
				compose.onNodeWithText("Foundation").fetchSemanticsNode().boundsInRoot.top,
		)
		compose.runOnIdle {
			assertEquals("todo.update", source.enqueued.single().first)
			assertEquals("3", source.enqueued.single().second["id"].toString())
		}
	}

	@Test
	fun thirtiethTodoStaysMovedDuringALongDragAndPersistsOnlyOnDrop() {
		val initial = longTodoRows()
		val source = FakePrimarySource(rows = mapOf("todos" to initial))
		compose.setContent { ClaraTheme { TodosScreen(ClaraRepository(source), requestReminderAccess = {}) } }
		compose.onNodeWithTag("Todo list").performScrollToIndex(29)

		val last = compose.onNodeWithTag("Todo item 30")
		val height = last.fetchSemanticsNode().boundsInRoot.height
		last.performTouchInput {
			down(center)
			advanceEventTime(300)
			moveBy(Offset(0f, -8f))
			advanceEventTime(100)
			repeat(20) {
				moveBy(Offset(0f, -(height * 0.8f)), 200)
				advanceEventTime(100)
			}
			up()
		}
		compose.waitUntil(5_000) { source.enqueued.size == 1 }
		compose.runOnIdle {
			assertEquals("todo.update", source.enqueued.single().first)
			assertEquals("30", source.enqueued.single().second["id"].toString())
			val finalOrder = source.enqueued.single().second["sortOrder"].toString().toDouble()
			assertTrue("Todo 30 stopped at sort order $finalOrder instead of crossing nine positions", finalOrder < 21.0)
		}
	}

	@Test
	fun todosDoNotReorderBeforeDragDelay() {
		val source = FakePrimarySource(rows = mapOf("todos" to todoRows()))
		compose.setContent { ClaraTheme { TodosScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		val independent = compose.onNodeWithTag("Todo item 3")
		val height = independent.fetchSemanticsNode().boundsInRoot.height
		independent.performTouchInput {
			down(center)
			advanceEventTime(200)
			moveBy(Offset(0f, -(height + 24f)))
			advanceEventTime(20)
			up()
		}
		compose.waitForIdle()

		val foundationTop = compose.onNodeWithText("Foundation").fetchSemanticsNode().boundsInRoot.top
		val independentTop = compose.onNodeWithText("Independent").fetchSemanticsNode().boundsInRoot.top
		assertTrue(foundationTop < independentTop)
		compose.runOnIdle { assertTrue(source.enqueued.isEmpty()) }
	}

	@Test
	fun todosLongPressWithoutMovementDoesNotPersistOrder() {
		val source = FakePrimarySource(rows = mapOf("todos" to todoRows()))
		compose.setContent { ClaraTheme { TodosScreen(ClaraRepository(source), requestReminderAccess = {}) } }

		compose.onNodeWithTag("Todo item 3").performTouchInput {
			down(center)
			advanceEventTime(300)
			up()
		}
		compose.waitForIdle()

		compose.runOnIdle { assertTrue(source.enqueued.isEmpty()) }
	}
}

@Composable
private fun ChatTestApp(
	repository: ClaraRepository,
	controller: ChatController,
	requestScreenCapture: (() -> Unit)? = null,
) {
	var action by remember { mutableStateOf<ChatHeaderAction?>(null) }
	var state by remember { mutableStateOf(ChatHeaderState(hasActiveChat = controller.activeSessionId != null)) }
	var chatSessions by remember { mutableStateOf<List<ChatSession>>(emptyList()) }
	val scope = rememberCoroutineScope()
	LaunchedEffect(controller) { chatSessions = withContext(Dispatchers.IO) { controller.sessions() } }
	ClaraTheme {
		ClaraShell(
			navigation = NavigationState(),
			connection = ConnectionSnapshot(connected = true, route = "CLOUDFLARE"),
			statusText = "🌿 Ready",
			chatSessions = chatSessions,
			activeChatSessionId = controller.activeSessionId,
			onChatSessionSelected = { id -> scope.launch { withContext(Dispatchers.IO) { controller.setActiveSession(id) } } },
			onNavigate = {},
			headerActions = { ChatHeaderMenu(state, onAction = { action = it }) },
		) {
			ChatSurface(
				repository = repository,
				controller = controller,
				requestScreenCapture = requestScreenCapture,
				headerAction = action ?: ChatHeaderAction.NONE,
				onHeaderActionHandled = { action = null },
				onHeaderStateChanged = { state = it },
			)
		}
	}
}

internal class FakeChatController(
	private val messages: List<ChatMsg> = emptyList(),
	private val messagesLoader: (suspend () -> List<ChatMsg>)? = null,
	private val draftLoader: (() -> String)? = null,
	private val sessions: List<ChatSession> = listOf(ChatSession("session-1", "Project", 1)),
	initialExternalContexts: List<ChatPart.ExternalContext> = emptyList(),
	var editAndResendSuccess: Boolean = true,
	var composerDraftSaveSuccess: Boolean = true,
	var sessionSelectionSaveSuccess: Boolean = true,
	var temperatureSaveSuccess: Boolean = true,
	var sendSuccess: Boolean = true,
	var steerSuccess: Boolean = true,
	var editDraftUpdates: ((Map<String, String?>) -> Boolean)? = null,
	var relatedDraftUpdates: ((Map<String, String?>) -> Boolean)? = null,
) : ChatController {
	override var activeSessionId: String? = "session-1"
	val sent = mutableListOf<String>()
	val sentSkills = mutableListOf<String?>()
	val sentImages = mutableListOf<ChatPart.Image>()
	val sentExternalContexts = mutableListOf<ChatPart.ExternalContext>()
	val steered = mutableListOf<String>()
	val persistedImages = mutableListOf<List<ChatPart.Image>>()
	val persistedExternalContexts = mutableListOf<List<ChatPart.ExternalContext>>()
	val truncatedBefore = mutableListOf<String>()
	val editedResent = mutableListOf<Pair<String, String>>()
	val retried = mutableListOf<String>()
	val composerEvents = mutableListOf<String>()
	var beforeComposerDraftSave: (() -> Unit)? = null
	private var draftValue = ""
	private var imageDraft = emptyList<ChatPart.Image>()
	private var externalContextDraft = initialExternalContexts
	var selectedTemperature = 0.7
	var contextUsage: Long? = null
	var selectedSkill: String? = null

	override fun onChange(block: () -> Unit): () -> Unit = {}
	override suspend fun setActiveSession(id: String?): Boolean {
		if (!sessionSelectionSaveSuccess) return false
		activeSessionId = id
		return true
	}
	override suspend fun newChat(): Boolean = setActiveSession(null)
	override suspend fun sessions(): List<ChatSession> = sessions
	override suspend fun messages(): List<ChatMsg> = messagesLoader?.invoke() ?: messages
	override suspend fun send(
		text: String,
		images: List<ChatPart.Image>,
		skillId: String?,
		externalContexts: List<ChatPart.ExternalContext>,
		relatedDraftUpdates: Map<String, String?>,
	): Boolean =
		(sendSuccess && (this.relatedDraftUpdates?.invoke(relatedDraftUpdates) ?: true)).also { queued ->
			if (!queued) return@also
			composerEvents += "send"
			sent += text
			sentImages += images
			sentSkills += skillId
			sentExternalContexts += externalContexts
			clearComposerDraft(includeSkill = true)
		}
	override suspend fun steer(
		text: String,
		images: List<ChatPart.Image>,
		externalContexts: List<ChatPart.ExternalContext>,
	): Boolean =
		steerSuccess.also { queued ->
			if (!queued) return@also
			steered += text
			sentImages += images
			sentExternalContexts += externalContexts
			clearComposerDraft(includeSkill = false)
		}
	override suspend fun temperature(): Double = selectedTemperature
	override suspend fun updateTemperature(value: Double): Boolean {
		if (!temperatureSaveSuccess) return false
		selectedTemperature = value
		return true
	}
	override suspend fun contextUsageTokens(): Long? = contextUsage
	override suspend fun clearContextUsage() { contextUsage = null }
	override suspend fun selectedSkillId(): String? = selectedSkill
	override suspend fun updateSelectedSkillId(value: String?): Boolean =
		updateComposerDraft(draftValue, imageDraft, value, externalContextDraft)
	override suspend fun truncateBefore(messageId: String): Boolean {
		val sessionId = activeSessionId ?: return false
		val committed =
			editDraftUpdates?.invoke(
				mapOf(
					chatEditActiveKey(sessionId) to null,
					chatEditDraftKey(sessionId, messageId) to null,
				),
			) ?: true
		if (committed) truncatedBefore += messageId
		return committed
	}
	override suspend fun editAndResend(
		messageId: String,
		text: String,
		images: List<ChatPart.Image>,
		skillId: String?,
		externalContexts: List<ChatPart.ExternalContext>,
	): Boolean {
		val sessionId = activeSessionId ?: return false
		val queued =
			editAndResendSuccess &&
				(editDraftUpdates?.invoke(
					mapOf(
						chatEditActiveKey(sessionId) to null,
						chatEditDraftKey(sessionId, messageId) to null,
					),
				) ?: true)
		return queued.also {
			if (queued) {
				editedResent += messageId to text
				sentImages += images
				sentSkills += skillId
				sentExternalContexts += externalContexts
			}
		}
	}
	override suspend fun retryDelivery(messageId: String): Boolean = true.also { retried += messageId }
	override suspend fun draft(): String = draftLoader?.invoke() ?: draftValue
	override suspend fun updateDraft(value: String): Boolean =
		updateComposerDraft(value, imageDraft, selectedSkill, externalContextDraft)
	override suspend fun draftImages(): List<ChatPart.Image> = imageDraft
	override suspend fun updateDraftImages(images: List<ChatPart.Image>): Boolean =
		updateComposerDraft(draftValue, images, selectedSkill, externalContextDraft)
	override suspend fun draftExternalContexts(): List<ChatPart.ExternalContext> = externalContextDraft
	override suspend fun updateDraftExternalContexts(contexts: List<ChatPart.ExternalContext>): Boolean =
		updateComposerDraft(draftValue, imageDraft, selectedSkill, contexts)
	override suspend fun updateComposerDraft(
		text: String,
		images: List<ChatPart.Image>,
		skillId: String?,
		externalContexts: List<ChatPart.ExternalContext>,
		relatedDraftUpdates: Map<String, String?>,
	): Boolean {
		beforeComposerDraftSave?.invoke()
		if (!composerDraftSaveSuccess) return false
		if (relatedDraftUpdates.isNotEmpty() && this.relatedDraftUpdates?.invoke(relatedDraftUpdates) == false) return false
		draftValue = text
		imageDraft = images
		selectedSkill = skillId
		externalContextDraft = externalContexts
		persistedImages += images
		persistedExternalContexts += externalContexts
		composerEvents += "draft"
		return true
	}
	private fun clearComposerDraft(includeSkill: Boolean) {
		draftValue = ""
		imageDraft = emptyList()
		externalContextDraft = emptyList()
		if (includeSkill) selectedSkill = null
		persistedImages.add(emptyList())
		persistedExternalContexts.add(emptyList())
	}
	override fun attach(): () -> Unit = {}
}

internal class FakePrimarySource(
	private val rpc: Map<String, JsonElement> = emptyMap(),
	rows: Map<String, List<JsonObject>> = emptyMap(),
	private val rowsLoader: ((String) -> List<JsonObject>)? = null,
	private val uploadResult: UploadResult? = null,
	private val uploadResults: Map<String, UploadResult> = emptyMap(),
	var enqueueSuccess: Boolean = true,
	var draftSaveSuccess: Boolean = true,
	var sensitiveDraftSaveSuccess: Boolean = true,
) : ClaraDataSource {
	override val connection: StateFlow<ConnectionSnapshot> = MutableStateFlow(ConnectionSnapshot(connected = true, route = "CLOUDFLARE"))
	private val revisions = MutableStateFlow(0L)
	private val currentRows = rows.toMutableMap()
	override val revision: StateFlow<Long> = revisions
	val enqueued = mutableListOf<Pair<String, JsonObject>>()
	val drafts = mutableMapOf<String, String>()
	private val sensitiveDrafts = mutableMapOf<String, String>()

	fun advanceRevision() {
		revisions.value += 1
	}

	fun replaceRows(entity: String, next: List<JsonObject>) {
		currentRows[entity] = next
		advanceRevision()
	}

	override fun rows(entity: String): List<JsonObject> = rowsLoader?.invoke(entity) ?: currentRows[entity].orEmpty()
	override fun loadDraft(key: String): String? = drafts[key]
	override fun saveDraft(key: String, value: String?) {
		check(draftSaveSuccess) { "draft storage unavailable" }
		if (value == null) drafts.remove(key) else drafts[key] = value
	}
	override fun replaceDrafts(updates: Map<String, String?>): Boolean {
		if (!draftSaveSuccess) return false
		applyDraftUpdates(updates)
		return true
	}
	override fun enqueueWithDraftUpdates(
		op: String,
		payload: JsonObject,
		draftUpdates: Map<String, String?>,
	): Boolean {
		if (!enqueueSuccess || !draftSaveSuccess) return false
		enqueued += op to payload
		applyDraftUpdates(draftUpdates)
		return true
	}
	private fun applyDraftUpdates(updates: Map<String, String?>) {
		updates.forEach { (key, value) -> if (value == null) drafts.remove(key) else drafts[key] = value }
	}
	override fun loadSensitiveDraft(key: String): String? = sensitiveDrafts[key]
	override fun saveSensitiveDraft(key: String, value: String?) {
		check(sensitiveDraftSaveSuccess) { "sensitive draft storage unavailable" }
		if (value == null) sensitiveDrafts.remove(key) else sensitiveDrafts[key] = value
	}
	override fun enqueue(op: String, payload: JsonObject): Boolean = enqueueSuccess.also { if (it) enqueued += op to payload }
	override fun queuedChanges(operations: Set<String>): List<QueuedChange> =
		enqueued.mapIndexedNotNull { index, (operation, payload) ->
			if (operation !in operations) return@mapIndexedNotNull null
			QueuedChange(
				idemKey = "fake-$index",
				operation = operation,
				payload = payload,
				status = QueuedChangeStatus.PENDING,
				attempts = 0,
				error = null,
			)
		}
	override suspend fun rpc(method: String, params: JsonObject): JsonElement = rpc[method] ?: error("missing $method")
	override suspend fun download(remote: RemoteFile, expectedSha256: String?): DownloadedFile = error("unused")
	override suspend fun upload(pending: PendingUpload, onProgress: (Long, Long) -> Unit): UploadResult =
		uploadResults[pending.uploadId] ?: uploadResult ?: error("unused")
	override suspend fun cancelUpload(uploadId: String): clara.app.system.files.UploadCancellationOutcome =
		clara.app.system.files.UploadCancellationOutcome(clara.app.system.files.UploadCancellationState.CANCELLED)
	override fun close() = Unit
}

private class FakeChatAttachmentActions(
	private val staged: PendingUpload,
	private val restored: List<PendingUpload> = emptyList(),
	private val stagedByUri: Map<String, PendingUpload> = emptyMap(),
) : ChatAttachmentUiActions {
	val discarded = mutableListOf<String>()

	override suspend fun stageAttachment(uri: Uri, declaredMimeType: String?, chatSessionId: String?): PendingUpload =
		(stagedByUri[uri.toString()] ?: staged).copy(chatSessionId = chatSessionId, chatTargetAssigned = true)
	override suspend fun pendingUploads(chatSessionId: String?): List<PendingUpload> =
		restored.filter { !it.chatTargetAssigned || it.chatSessionId == chatSessionId }
	override suspend fun discardUpload(uploadId: String) { discarded += uploadId }
	override suspend fun decodePreview(download: DownloadedFile): ImageBitmap? = null
	override fun open(download: DownloadedFile) = Unit
}

private class FakeChatOcrActions(
	private val pages: List<OcrPage>,
) : ChatOcrActions {
	override suspend fun recognize(
		pages: List<Uri>,
		onProgress: suspend (completed: Int, total: Int) -> Unit,
	): List<OcrPage> {
		onProgress(0, pages.size)
		onProgress(pages.size, pages.size)
		return this.pages
	}
}

private class FakeTextReviewStore(
	private val loadResult: TextContextReview?,
	var discardAccepted: Boolean = true,
) : TextReviewStore {
	val id = "00000000-0000-0000-0000-000000000088"
	val discarded = mutableListOf<String?>()

	override suspend fun save(review: TextContextReview): String = id

	override suspend fun load(id: String): TextContextReview? = loadResult

	override suspend fun discard(id: String?): Boolean {
		discarded += id
		return discardAccepted
	}
}

private fun eventRow(
	start: LocalDateTime,
	id: Int = 7,
	title: String = "Planning",
	recurrence: JsonObject? = null,
	recurrenceSet: JsonObject? = null,
): JsonObject =
	buildJsonObject {
		put("id", id)
		put("title", title)
		put("description", "Plan the release")
		put("allDay", false)
		put("duration", "PT1H")
		put("at", buildJsonObject {
			put("year", start.year); put("month", start.monthValue); put("day", start.dayOfMonth)
			put("hour", start.hour); put("minute", start.minute)
			put("timeZone", "Europe/Athens")
		})
		if (recurrence != null) put("recurrence", recurrence)
		put(
			"metadata",
			buildJsonObject {
				put("location", "Studio")
				if (recurrenceSet != null) put("recurrenceSet", recurrenceSet)
			},
		)
	}

private fun datedTodoRow(due: LocalDateTime): JsonObject =
	buildJsonObject {
		put("id", 11)
		put("title", "Calendar commitment")
		put("description", "From todos")
		put("done", false)
		put("priority", "high")
		put(
			"due_at",
			buildJsonObject {
				put("year", due.year)
				put("month", due.monthValue)
				put("day", due.dayOfMonth)
				put("hour", due.hour)
				put("minute", due.minute)
			},
		)
	}

private fun calendarLinkRow(
	ownership: String = "linked",
	state: String = "active",
	conflict: Boolean = false,
	providerEventId: String? = "42",
): JsonObject =
	buildJsonObject {
		put("id", "link-7")
		put("entity_type", "event")
		put("entity_id", 7)
		put("provider_calendar_id", "10")
		if (providerEventId != null) put("provider_event_id", providerEventId)
		put("ownership", ownership)
		put("state", state)
		if (conflict) put("conflict_json", """{"reason":"concurrent_edit","fields":["title","dtstart"]}""")
	}

private fun deviceCalendarRow(
	id: String = "10",
	displayName: String = "Work",
	writable: Boolean = true,
): JsonObject =
	buildJsonObject {
		put("id", id)
		put("display_name", displayName)
		put("selected", true)
		put("available", true)
		put("writable", writable)
	}

private fun todoRows(): List<JsonObject> =
	listOf(
		buildJsonObject {
			put("id", 1); put("title", "Foundation"); put("description", "First")
			put("done", false); put("priority", "normal"); put("sortOrder", "1")
			put("tags", buildJsonArray {}); put("dependencyIds", buildJsonArray {})
		},
		buildJsonObject {
			put("id", 2); put("title", "Dependent"); put("description", "Second")
			put("done", false); put("priority", "high"); put("sortOrder", "0")
			put("tags", buildJsonArray { add(JsonPrimitive("release")) })
			put("dependencyIds", buildJsonArray { add(JsonPrimitive(1)) })
		},
		buildJsonObject {
			put("id", 3); put("title", "Independent"); put("description", "Third")
			put("done", false); put("priority", "urgent"); put("sortOrder", "2")
			put("tags", buildJsonArray {}); put("dependencyIds", buildJsonArray {})
		},
		buildJsonObject {
			put("id", 4); put("title", "Old project"); put("description", "Archived notes")
			put("done", false); put("priority", "normal"); put("sortOrder", "4")
			put("archived_at", 1); put("tags", buildJsonArray {}); put("dependencyIds", buildJsonArray {})
		},
	)

private fun todoRow(id: Int, title: String, sortOrder: String): JsonObject =
	buildJsonObject {
		put("id", id); put("title", title); put("description", title)
		put("done", false); put("priority", "normal"); put("sortOrder", sortOrder)
		put("tags", buildJsonArray {}); put("dependencyIds", buildJsonArray {})
	}

private fun longTodoRows(): List<JsonObject> =
	(1..30).map { id ->
		buildJsonObject {
			put("id", id); put("title", "Todo $id"); put("description", "Item $id")
			put("done", false); put("priority", "normal"); put("sortOrder", id.toString())
			put("tags", buildJsonArray {}); put("dependencyIds", buildJsonArray {})
		}
	}
