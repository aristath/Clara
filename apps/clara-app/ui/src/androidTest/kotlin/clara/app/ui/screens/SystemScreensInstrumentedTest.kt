package clara.app.ui.screens

import android.content.Context
import android.net.Uri
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.semantics.SemanticsActions
import clara.app.system.data.ClaraDataSource
import clara.app.system.data.FailedChange
import clara.app.system.data.QueuedChange
import clara.app.system.data.QueuedChangeStatus
import clara.app.system.files.DownloadedFile
import clara.app.system.files.PendingUpload
import clara.app.system.files.RemoteFile
import clara.app.system.files.UploadResult
import clara.app.system.data.ClaraRepository
import clara.app.system.service.ConnectionSnapshot
import clara.app.system.service.DataSyncService
import clara.app.ui.design.ClaraTheme
import clara.app.ui.files.WorkspaceFileUiActions
import clara.app.ui.files.ArtifactUiActions
import clara.app.ui.files.UploadDiscardPendingException
import androidx.test.core.app.ApplicationProvider
import androidx.compose.ui.graphics.ImageBitmap
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import java.io.File

class SystemScreensInstrumentedTest {
	@get:Rule
	val compose = createComposeRule()

	@Test
	fun connectListsAndRevokesAPairedDevice() {
		val source =
			FakeSystemSource(
				mapOf(
					"connect.status" to
						buildJsonObject {
							put("enabled", true)
							put("port", 4100)
							put("rungs", buildJsonArray { add(JsonPrimitive("cloudflare")) })
							put(
								"cloudflare",
								buildJsonObject {
									put("enabled", true)
									put("host", "clara.example.invalid")
									put("path", "/api/pipe/ws")
									put("user", "user-1")
								},
							)
						},
					"connect.devices" to
						buildJsonObject {
							put(
								"devices",
								buildJsonArray {
									add(
										buildJsonObject {
											put("id", 7)
											put("label", "Nothing Phone")
											put("user", "user-1")
											put("pubkey", "key")
											put("createdAt", 1)
											put("revoked", false)
										},
									)
								},
							)
						},
				),
			)
		val repository = ClaraRepository(source)
		var unpaired = false
		compose.setContent { ClaraTheme { ConnectScreen(repository) { unpaired = true; true } } }

		compose.waitUntil(5_000) { compose.onAllNodesWithText("Nothing Phone").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithContentDescription("Revoke Nothing Phone").performClick()
		compose.onNodeWithText("Revoke", useUnmergedTree = true).performClick()
		compose.runOnIdle {
			assertEquals("device.revoke", source.enqueued.single().first)
			assertFalse(unpaired)
		}
		compose.onNodeWithText("Revocation queued").assertIsDisplayed()
	}

	@Test
	fun connectRetainsSingleRevocationUntilItIsDurablyQueued() {
		val source = FakeSystemSource(connectValues(), enqueueSuccess = false)
		compose.setContent { ClaraTheme { ConnectScreen(ClaraRepository(source), onUnpair = { true }) } }

		compose.waitUntil(5_000) { compose.onAllNodesWithText("Nothing Phone").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithContentDescription("Revoke Nothing Phone").performClick()
		compose.onNodeWithText("Revoke", useUnmergedTree = true).performClick()
		compose.onNodeWithText("Could not queue the revocation").assertIsDisplayed()
		compose.onNodeWithText("Revoke Nothing Phone?").assertIsDisplayed()
		compose.runOnIdle { source.enqueueSuccess = true }
		compose.onNodeWithText("Revoke", useUnmergedTree = true).performClick()

		compose.onNodeWithText("Revocation queued").assertIsDisplayed()
		compose.runOnIdle { assertEquals("device.revoke", source.enqueued.single().first) }
	}

	@Test
	fun connectRetainsBulkRevocationUntilItIsDurablyQueued() {
		val source = FakeSystemSource(connectValues(), enqueueSuccess = false)
		compose.setContent { ClaraTheme { ConnectScreen(ClaraRepository(source), onUnpair = { true }) } }

		compose.waitUntil(5_000) { compose.onAllNodesWithText("Revoke every device").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("Revoke every device").performClick()
		compose.onNodeWithText("Revoke all", useUnmergedTree = true).performClick()
		compose.onNodeWithText("Could not queue all revocations").assertIsDisplayed()
		compose.onNodeWithText("Revoke every paired device?").assertIsDisplayed()
		compose.runOnIdle { source.enqueueSuccess = true }
		compose.onNodeWithText("Revoke all", useUnmergedTree = true).performClick()

		compose.onNodeWithText("All revocations queued").assertIsDisplayed()
		compose.runOnIdle { assertEquals("device.revokeAll", source.enqueued.single().first) }
	}

	@Test
	fun connectLabelsCachedServerStateWhileTorIsOffline() {
		val source =
			FakeSystemSource(
				mapOf(
					"connect.status" to buildJsonObject {
						put("enabled", true)
						put("rungs", buildJsonArray { add(JsonPrimitive("cloudflare")) })
						put(
							"cloudflare",
							buildJsonObject {
								put("enabled", true)
								put("host", "clara.example.invalid")
								put("path", "/api/pipe/ws")
								put("user", "user-1")
							},
						)
					},
					"connect.devices" to buildJsonObject { put("devices", buildJsonArray {}) },
				),
				connected = false,
			)
		compose.setContent { ClaraTheme { ConnectScreen(ClaraRepository(source), onUnpair = { true }) } }

		compose.onNodeWithText("Offline — showing the last known Clara configuration").assertIsDisplayed()
		compose.onNodeWithText("Cached Clara Pipe configuration").assertIsDisplayed()
	}

	@Test
	fun connectKeepsRevokedDevicesCollapsedUntilRequested() {
		val source =
			FakeSystemSource(
				mapOf(
					"connect.devices" to
						buildJsonObject {
							put(
								"devices",
								buildJsonArray {
									add(
										buildJsonObject {
											put("id", 8)
											put("label", "Old phone")
											put("user", "user-1")
											put("pubkey", "old-key")
											put("createdAt", 1)
											put("revoked", true)
										},
									)
								},
							)
						},
				),
			)
		compose.setContent { ClaraTheme { ConnectScreen(ClaraRepository(source)) { true } } }

		compose.waitUntil(5_000) { compose.onAllNodesWithText("Revoked (1)").fetchSemanticsNodes().isNotEmpty() }
		assertTrue(compose.onAllNodesWithText("Old phone").fetchSemanticsNodes().isEmpty())
		compose.onNodeWithText("Revoked (1)").performClick()
		compose.onNodeWithText("Old phone").assertIsDisplayed()
		compose.onNodeWithText("Hide revoked (1)").performClick()
		assertTrue(compose.onAllNodesWithText("Old phone").fetchSemanticsNodes().isEmpty())
	}

	@Test
	fun connectCanRepairWithoutErasingThePhone() {
		val source = FakeSystemSource(diagnosticsValues())
		var repair = false
		var unpaired = false
		compose.setContent {
			ClaraTheme {
				ConnectScreen(ClaraRepository(source), onRepair = { repair = true }) { unpaired = true; true }
			}
		}

		compose.onNodeWithText("Re-pair").performScrollTo().performClick()
		compose.runOnIdle {
			assertTrue(repair)
			assertFalse(unpaired)
		}
	}

	@Test
	fun backgroundLiveConnectionRequiresNotificationConsentAndCanBeDisabled() {
		val context = ApplicationProvider.getApplicationContext<Context>()
		DataSyncService.setKeepLiveInBackground(context, false)
		var permissionResult: ((Boolean) -> Unit)? = null
		try {
			compose.setContent {
				ClaraTheme {
					ConnectScreen(
						repository = ClaraRepository(FakeSystemSource(diagnosticsValues())),
						notificationPermissionGranted = { false },
						requestNotificationPermission = { callback -> permissionResult = callback },
						onUnpair = { true },
					)
				}
			}

			compose.onNodeWithContentDescription("Stay connected in background").performScrollTo().performClick()
			compose.runOnIdle {
				assertFalse(DataSyncService.keepLiveInBackground(context))
				checkNotNull(permissionResult)(true)
			}
			compose.onNodeWithText("Clara will keep a private live connection with a persistent notification").assertIsDisplayed()
			compose.runOnIdle { assertTrue(DataSyncService.keepLiveInBackground(context)) }

			compose.onNodeWithContentDescription("Stay connected in background").performClick()
			compose.runOnIdle { assertFalse(DataSyncService.keepLiveInBackground(context)) }
		} finally {
			DataSyncService.setKeepLiveInBackground(context, false)
		}
	}

	@Test
	fun rejectedBackgroundConnectionPreferenceStaysVisibleAndRetryable() {
		var accepted = false
		compose.setContent {
			ClaraTheme {
				ConnectScreen(
					repository = ClaraRepository(FakeSystemSource(diagnosticsValues())),
					notificationPermissionGranted = { true },
					saveBackgroundPreference = { _, _ -> accepted },
					onUnpair = { true },
				)
			}
		}

		compose.onNodeWithContentDescription("Stay connected in background").performScrollTo().performClick()
		compose.onNodeWithText("Couldn’t save the background connection setting. Free storage and try again.").assertIsDisplayed()
		compose.onNodeWithContentDescription("Stay connected in background").assertIsOff()

		accepted = true
		compose.onNodeWithContentDescription("Stay connected in background").performClick()
		compose.onNodeWithContentDescription("Stay connected in background").assertIsOn()
	}

	@Test
	fun rejectedSecureCleanupRequestKeepsTheDisconnectConfirmationRetryable() {
		var accepted = false
		var attempts = 0
		compose.setContent {
			ClaraTheme {
				ConnectScreen(
					repository = ClaraRepository(FakeSystemSource(diagnosticsValues())),
					onUnpair = {
						attempts += 1
						accepted
					},
				)
			}
		}

		compose.onNodeWithText("Disconnect this phone").performScrollTo().performClick()
		compose.onNodeWithText("Erase and disconnect").performClick()
		compose.onNodeWithText("Couldn’t start secure local cleanup. Free storage and try again.").assertIsDisplayed()
		compose.onNodeWithText("Erase Clara from this phone?").assertIsDisplayed()

		compose.runOnIdle { accepted = true }
		compose.onNodeWithText("Erase and disconnect").performClick()
		compose.onNodeWithText("Erase Clara from this phone?").assertDoesNotExist()
		compose.runOnIdle { assertEquals(2, attempts) }
	}

	@Test
	fun diagnosticsCanQueueChatMemoryIndexing() {
		val diagnostics =
			buildJsonObject {
				put("core", buildJsonObject { put("version", "2026.8.24-core") })
				put("uptimeSeconds", 60)
				put("llm", buildJsonObject { put("ok", true) })
				put("settings", buildJsonObject { put("defaultModel", "qwen") })
				put("mcp", buildJsonObject { put("configured", 0); put("connected", buildJsonArray {}) })
				put("disk", buildJsonObject { put("capacity", "10%"); put("available", "90G"); put("mount", "/") })
				put("memory", buildJsonObject { put("chatEmbeddings", buildJsonObject { put("coverage", 50); put("embeddings", 5); put("messages", 10) }) })
			}
		val source =
			FakeSystemSource(
				mapOf(
					"diagnostics.get" to diagnostics,
					"activity.list" to buildJsonObject { put("events", buildJsonArray {}) },
				),
			)
		val repository = ClaraRepository(source)
		compose.setContent { ClaraTheme { DiagnosticsScreen(repository) } }

		compose.waitUntil(5_000) { compose.onAllNodesWithText("50% indexed").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("Index missing chat memory").performClick()
		compose.runOnIdle { assertEquals("chatEmbeddings.index", source.enqueued.single().first) }
		compose.onNodeWithText("Chat indexing queued").assertIsDisplayed()
	}

	@Test
	fun diagnosticsShowsVersionsAndSharesRedactedReport() {
		val source = FakeSystemSource(diagnosticsValues())
		var shared = ""
		compose.setContent {
			ClaraTheme {
				DiagnosticsScreen(ClaraRepository(source), appVersion = "2026.8.24") { shared = it }
			}
		}

		compose.waitUntil(5_000) { compose.onAllNodesWithText("Share redacted report").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("2026.8.24").assertIsDisplayed()
		compose.onNodeWithText("2026.8.24-core").assertIsDisplayed()
		compose.onNodeWithText("Share redacted report").performClick()
		compose.runOnIdle {
			assertTrue(shared.contains("Android app: 2026.8.24"))
			assertTrue(shared.contains("Clara Core: 2026.8.24-core"))
		}
	}

	@Test
	fun diagnosticsRetriesFailedChangesWithoutExposingInternalKeys() {
		val source = FakeSystemSource(diagnosticsValues(), failures = listOf(FailedChange("secret-key-1234", "todo.create", 1, "title required")))
		compose.setContent { ClaraTheme { DiagnosticsScreen(ClaraRepository(source)) } }

		compose.waitUntil(5_000) { compose.onAllNodesWithText("Create todo").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("title required").assertIsDisplayed()
		assertTrue(compose.onAllNodesWithText("secret-key-1234").fetchSemanticsNodes().isEmpty())
		compose.onNodeWithText("Retry").performClick()
		compose.onNodeWithText("Create todo queued to retry").assertIsDisplayed()
		assertTrue(compose.onAllNodesWithText("Create todo").fetchSemanticsNodes().isEmpty())
		compose.runOnIdle { assertEquals(listOf("secret-key-1234"), source.retried) }
	}

	@Test
	fun diagnosticsConfirmsBeforeDiscardingFailedChanges() {
		val source = FakeSystemSource(diagnosticsValues(), failures = listOf(FailedChange("failed-file-1234", "file.write", 2, "path is read only")))
		compose.setContent { ClaraTheme { DiagnosticsScreen(ClaraRepository(source)) } }

		compose.waitUntil(5_000) { compose.onAllNodesWithText("Save file").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("Discard").performClick()
		compose.onNodeWithText("Discard Save file?").assertIsDisplayed()
		compose.onNodeWithText("Keep change").assertIsDisplayed()
		compose.onNodeWithContentDescription("Confirm discard Save file").performClick()
		compose.onNodeWithText("Save file discarded").assertIsDisplayed()
		compose.runOnIdle { assertEquals(listOf("failed-file-1234"), source.discarded) }
	}

	@Test
	fun diagnosticsMakesSameFieldConflictsInspectableAndExplicitlyResolvable() {
		val source =
			FakeSystemSource(
				diagnosticsValues(),
				failures =
					listOf(
						FailedChange(
							"todo-conflict-1234",
							"todo.update",
							1,
							"todo_conflict",
							listOf("title", "dueAt"),
						),
					),
			)
		compose.setContent { ClaraTheme { DiagnosticsScreen(ClaraRepository(source)) } }

		compose.waitUntil(5_000) { compose.onAllNodesWithText("Review conflict").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("Review conflict").performClick()
		compose.onNodeWithText("Both versions changed: title, due date").assertIsDisplayed()
		compose.onNodeWithText("Keep phone").performClick()
		compose.onNodeWithText("Update todo queued with the phone version").assertIsDisplayed()
		compose.runOnIdle { assertEquals(listOf("todo-conflict-1234"), source.keptConflicts) }
	}

	@Test
	fun filesBrowseEditAndQueueWorkspaceMutations() {
		val listing =
			buildJsonObject {
				put("path", "")
				put("parentPath", kotlinx.serialization.json.JsonNull)
				put(
					"entries",
					buildJsonArray {
						add(
							buildJsonObject {
								put("name", "today.md")
								put("path", "today.md")
								put("type", "file")
								put("sizeBytes", 5)
								put("extension", ".md")
								put("textLike", true)
								put("image", false)
							},
						)
					},
				)
			}
		val content =
			buildJsonObject {
				put("path", "today.md")
				put("name", "today.md")
				put("sizeBytes", 5)
				put("updatedAt", "now")
				put("mimeType", "text/plain")
				put("textLike", true)
				put("image", false)
				put("content", "Today")
				put("truncated", false)
			}
		val source = FakeSystemSource(mapOf("files.list" to listing, "files.read" to content))
		compose.setContent { ClaraTheme { FilesScreen(ClaraRepository(source)) } }

		compose.waitUntil(5_000) { compose.onAllNodesWithText("today.md").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("today.md").performClick()
		compose.waitUntil(5_000) { compose.onAllNodesWithText("Today").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("Today").performTextReplacement("Today notes")
		compose.onNodeWithText("Save to Clara").performClick()
		compose.runOnIdle {
			assertEquals("file.write", source.enqueued.single().first)
			assertEquals("Today notes", source.enqueued.single().second["content"]?.toString()?.trim('"'))
		}
		compose.onNodeWithText("Save queued — syncing with Clara").assertIsDisplayed()
	}

	@Test
	fun filesCreateFolderOptimistically() {
		val source =
			FakeSystemSource(
				mapOf(
					"files.list" to buildJsonObject { put("path", ""); put("parentPath", kotlinx.serialization.json.JsonNull); put("entries", buildJsonArray {}) },
				),
			)
		compose.setContent { ClaraTheme { FilesScreen(ClaraRepository(source)) } }

		compose.onNode(hasScrollAction()).performScrollToIndex(2)
		compose.waitUntil(5_000) { compose.onAllNodesWithText("New folder").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("New folder").performClick()
		compose.onNodeWithText("Name").performTextInput("Notes")
		compose.onNodeWithText("Create").performClick()
		compose.onNodeWithText("Notes").assertIsDisplayed()
		compose.runOnIdle { assertEquals("file.mkdir", source.enqueued.single().first) }
	}

	@Test
	fun filesDownloadProducesVerifiedPhoneActions() {
		val context = ApplicationProvider.getApplicationContext<Context>()
		val file = File(context.cacheDir, "clara-downloads/test/archive.bin").apply { parentFile!!.mkdirs(); writeBytes(byteArrayOf(1, 2)) }
		val source =
			FakeSystemSource(
				mapOf(
					"files.list" to
						buildJsonObject {
							put("path", ""); put("parentPath", kotlinx.serialization.json.JsonNull)
							put("entries", buildJsonArray { add(buildJsonObject {
								put("name", "archive.bin"); put("path", "archive.bin"); put("type", "file"); put("sizeBytes", 2)
								put("extension", ".bin"); put("textLike", false); put("image", false)
							}) })
						},
				),
				downloadValue = DownloadedFile(file, "archive.bin", "application/octet-stream", 2, "0".repeat(64)),
			)
		compose.setContent { ClaraTheme { FilesScreen(ClaraRepository(source)) } }

		compose.waitUntil(5_000) { compose.onAllNodesWithText("archive.bin").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("archive.bin").performClick()
		compose.onNodeWithText("Download verified copy").performClick()
		compose.waitUntil(5_000) { compose.onAllNodesWithText("Verified on this phone · 2 B").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("Open").assertIsDisplayed()
		compose.onNodeWithText("Share").assertIsDisplayed()
		compose.runOnIdle { assertEquals("archive.bin", source.lastDownload?.key) }
	}

	@Test
	fun retainedUploadCanRetryAndIsDiscardedAfterSuccess() {
		val context = ApplicationProvider.getApplicationContext<Context>()
		val local = File(context.cacheDir, "test-upload.bin").apply { writeBytes(byteArrayOf(1, 2, 3)) }
		val pending = PendingUpload(file = local, source = clara.app.system.files.RemoteFileSource.WORKSPACE, path = "test-upload.bin")
		val actions = FakeWorkspaceActions(listOf(pending))
		val source =
			FakeSystemSource(
				mapOf(
					"files.list" to buildJsonObject { put("path", ""); put("parentPath", kotlinx.serialization.json.JsonNull); put("entries", buildJsonArray {}) },
				),
			)
		compose.setContent { ClaraTheme { FilesScreen(ClaraRepository(source), actions) } }

		compose.waitUntil(5_000) { compose.onAllNodesWithText("Retry").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("Retry").performClick()
		compose.waitUntil(5_000) { source.lastUpload != null && actions.discarded.contains(pending.uploadId) }
		compose.onNodeWithText("test-upload.bin uploaded to Clara").assertIsDisplayed()
	}

	@Test
	fun uploadedPrivateCopyRemainsVisibleUntilFailedDeletionIsRetried() {
		val context = ApplicationProvider.getApplicationContext<Context>()
		val local = File(context.cacheDir, "test-upload-cleanup.bin").apply { writeBytes(byteArrayOf(1, 2, 3)) }
		val pending = PendingUpload(file = local, source = clara.app.system.files.RemoteFileSource.WORKSPACE, path = "test-upload-cleanup.bin")
		val actions = FakeWorkspaceActions(listOf(pending), discardFailure = UploadDiscardPendingException())
		val source =
			FakeSystemSource(
				mapOf(
					"files.list" to buildJsonObject { put("path", ""); put("parentPath", kotlinx.serialization.json.JsonNull); put("entries", buildJsonArray {}) },
				),
			)
		compose.setContent { ClaraTheme { FilesScreen(ClaraRepository(source), actions) } }

		compose.waitUntil(5_000) { compose.onAllNodesWithText("Retry").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("Retry").performClick()
		compose.waitUntil(5_000) { compose.onAllNodesWithText("Retry deletion").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("Deletion could not finish", substring = true).assertIsDisplayed()

		compose.runOnIdle { actions.discardFailure = null }
		compose.onNodeWithText("Retry deletion").performClick()
		compose.waitUntil(5_000) { compose.onAllNodesWithText("Retry deletion").fetchSemanticsNodes().isEmpty() }
		compose.onNodeWithText("Upload discarded").assertIsDisplayed()
	}

	@Test
	fun cancellationThatLosesToFinalPublicationAppliesTheServerReceipt() {
		val context = ApplicationProvider.getApplicationContext<Context>()
		val local = File(context.cacheDir, "test-upload-cancel-race.bin").apply { writeBytes(byteArrayOf(1, 2, 3)) }
		val pending = PendingUpload(file = local, source = clara.app.system.files.RemoteFileSource.WORKSPACE, path = "test-upload-cancel-race.bin")
		val actions = FakeWorkspaceActions(listOf(pending))
		val source =
			FakeSystemSource(
				mapOf(
					"files.list" to buildJsonObject { put("path", ""); put("parentPath", kotlinx.serialization.json.JsonNull); put("entries", buildJsonArray {}) },
				),
				uploadBlock = CompletableDeferred(),
				cancelUploadValue =
					clara.app.system.files.UploadCancellationOutcome(
						clara.app.system.files.UploadCancellationState.COMPLETED,
						UploadResult(
							pending.uploadId,
						buildJsonObject {
							put("name", pending.filename); put("path", pending.path!!); put("type", "file"); put("sizeBytes", 3)
							put("extension", ".bin"); put("textLike", false); put("image", false)
						},
						),
					),
			)
		compose.setContent { ClaraTheme { FilesScreen(ClaraRepository(source), actions) } }

		compose.waitUntil(5_000) { compose.onAllNodesWithText("Retry").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("Retry").performClick()
		compose.waitUntil(5_000) { source.uploadCalls == 1 && compose.onAllNodesWithText("Cancel").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("Cancel").performClick()

		compose.waitUntil(5_000) { actions.discarded.contains(pending.uploadId) }
		compose.onNodeWithText("test-upload-cancel-race.bin uploaded to Clara").assertIsDisplayed()
		compose.runOnIdle {
			assertEquals(1, source.uploadCalls)
			assertEquals(listOf(pending.uploadId), source.cancelledUploads)
		}
	}

	@Test
	fun activeCancellationCanBeSavedOfflineAndRetriedWithoutUploadingAgain() {
		val context = ApplicationProvider.getApplicationContext<Context>()
		val local = File(context.cacheDir, "test-upload-cancel-offline.bin").apply { writeBytes(byteArrayOf(1, 2, 3)) }
		val pending = PendingUpload(file = local, source = clara.app.system.files.RemoteFileSource.WORKSPACE, path = "test-upload-cancel-offline.bin")
		val actions = FakeWorkspaceActions(listOf(pending))
		val source =
			FakeSystemSource(
				mapOf(
					"files.list" to buildJsonObject { put("path", ""); put("parentPath", kotlinx.serialization.json.JsonNull); put("entries", buildJsonArray {}) },
				),
				uploadBlock = CompletableDeferred(),
				cancelUploadValue =
					clara.app.system.files.UploadCancellationOutcome(clara.app.system.files.UploadCancellationState.QUEUED),
			)
		compose.setContent { ClaraTheme { FilesScreen(ClaraRepository(source), actions) } }

		compose.waitUntil(5_000) { compose.onAllNodesWithText("Retry").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("Retry").performClick()
		compose.waitUntil(5_000) { source.uploadCalls == 1 && compose.onAllNodesWithText("Cancel").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("Cancel").performClick()

		compose.waitUntil(5_000) { compose.onAllNodesWithText("Retry cancellation").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("Cancellation is saved", substring = true).assertIsDisplayed()
		compose.runOnIdle {
			assertEquals(1, source.uploadCalls)
			assertTrue(actions.discarded.isEmpty())
			source.cancelUploadValue =
				clara.app.system.files.UploadCancellationOutcome(clara.app.system.files.UploadCancellationState.CANCELLED)
		}

		compose.onNodeWithText("Retry cancellation").performClick()
		compose.waitUntil(5_000) { compose.onAllNodesWithText("Retry cancellation").fetchSemanticsNodes().isEmpty() }
		compose.onNodeWithText("Upload discarded").assertIsDisplayed()
		compose.runOnIdle { assertEquals(1, source.uploadCalls) }
	}

	@Test
	fun artifactsBrowsePreviewAndRetryRetainedImageUpload() {
		val context = ApplicationProvider.getApplicationContext<Context>()
		val verified = File(context.cacheDir, "clara-downloads/test/garden.png").apply { parentFile!!.mkdirs(); writeBytes(byteArrayOf(1, 2)) }
		val staged = File(context.cacheDir, "artifact-upload.png").apply { writeBytes(byteArrayOf(3, 4)) }
		val pending = PendingUpload(file = staged, source = clara.app.system.files.RemoteFileSource.ASSET, filename = "artifact-upload.png", mimeType = "image/png")
		val actions = FakeArtifactActions(listOf(pending))
		val source =
			FakeSystemSource(
				mapOf(
					"assets.list" to
						buildJsonArray {
							add(buildJsonObject {
								put("id", "asset-1"); put("filename", "garden.png"); put("mimeType", "image/png"); put("sizeBytes", 2)
								put("width", 800); put("height", 600); put("source", "camera"); put("createdAt", 99)
							})
						},
				),
				downloadValue = DownloadedFile(verified, "garden.png", "image/png", 2, "0".repeat(64)),
			)
		compose.setContent { ClaraTheme { ArtifactsScreen(ClaraRepository(source), actions) } }

		compose.waitUntil(5_000) { compose.onAllNodesWithText("garden.png").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("garden.png").performClick()
		compose.onNodeWithText("800 × 600 px").assertIsDisplayed()
		compose.waitUntil(5_000) { compose.onAllNodesWithText("Open").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithContentDescription("Back to artifacts").performClick()
		compose.onNode(hasScrollAction()).performScrollToIndex(4)
		compose.onNodeWithText("Retry").performClick()
		compose.waitUntil(5_000) { source.lastUpload?.uploadId == pending.uploadId && actions.discarded.contains(pending.uploadId) }
		compose.onNodeWithText("artifact-upload.png added to Clara's artifacts").assertIsDisplayed()
	}

	@Test
	fun memorySearchResultCanBeEditedAndReinforced() {
		val source =
			FakeSystemSource(
				mapOf(
					"memory.stats" to buildJsonObject { put("totalMemories", 1); put("recentMemories", 1); put("avgSalience", "0.80"); put("backend", "sqlite-vec") },
					"memory.list" to
						buildJsonObject {
							put("total", 1); put("source", "sqlite-vec")
							put("items", buildJsonArray { add(buildJsonObject {
								put("id", "memory-1"); put("content", "John prefers concise answers")
								put("tags", buildJsonArray { add(JsonPrimitive("preference")) })
								put("metadata", buildJsonObject { put("source", "conversation") }); put("salience", 0.8)
							}) })
						},
				),
			)
		compose.setContent { ClaraTheme { MemoryScreen(ClaraRepository(source)) } }

		compose.waitUntil(5_000) { compose.onAllNodesWithText("John prefers concise answers").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("John prefers concise answers").performClick()
		compose.onNodeWithText("John prefers concise answers").performTextReplacement("John prefers direct answers")
		compose.onNodeWithText("Save memory").performClick()
		compose.runOnIdle {
			assertEquals("memory.update", source.enqueued.single().first)
			assertEquals("memory-1", source.enqueued.single().second["id"]?.toString()?.trim('"'))
		}
		compose.onNodeWithText("Memory update queued").assertIsDisplayed()
	}

	@Test
	fun customizedSkillCanBeEditedAndReset() {
		val source =
			FakeSystemSource(
				mapOf(
					"skills.list" to buildJsonArray { add(buildJsonObject {
						put("id", "research"); put("name", "Research"); put("description", "Use reliable sources")
						put("content", "Use primary sources."); put("source", "overlay"); put("disabled", false)
						put("hasCore", true); put("hasOverlay", true)
					}) },
				),
			)
		compose.setContent { ClaraTheme { SkillsScreen(ClaraRepository(source)) } }

		compose.waitUntil(5_000) { compose.onAllNodesWithText("Research").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("Research").performClick()
		compose.onNodeWithText("Use primary sources.").performTextReplacement("Use primary and official sources.")
		compose.onNodeWithText("Save skill").performClick()
		compose.runOnIdle { assertEquals("skill.update", source.enqueued.single().first) }
		compose.onNodeWithText("Skill update queued").assertIsDisplayed()

		compose.onNodeWithText("Research").performClick()
		compose.onNodeWithText("Reset built-in").performClick()
		compose.onNodeWithText("Reset", useUnmergedTree = true).performClick()
		compose.runOnIdle { assertEquals("skill.reset", source.enqueued.last().first) }
	}

	@Test
	fun settingsSaveRuntimeAndContextAsSeparateScopedChanges() {
		val source = FakeSystemSource(mapOf("settings.get" to settingsSnapshot()))
		compose.setContent { ClaraTheme { SettingsScreen(ClaraRepository(source)) } }

		compose.waitUntil(5_000) { compose.onAllNodesWithText("http://router/v1").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("http://router/v1").performTextReplacement("http://router/v2")
		compose.onNodeWithText("Save runtime settings").performScrollTo().performClick()
		compose.runOnIdle {
			assertEquals("settings.update", source.enqueued.single().first)
			assertEquals("device", source.enqueued.single().second["scope"]?.toString()?.trim('"'))
			val patch = source.enqueued.single().second["patch"] as JsonObject
			assertEquals("http://router/v2", patch["llmBaseUrl"]?.toString()?.trim('"'))
			assertFalse(patch.containsKey("llmApiKey"))
		}

		compose.onNodeWithTag("settings-list").performScrollToIndex(0)
		compose.onNodeWithText("Context").performClick()
		compose.onNodeWithTag("Trusted context limit override (0 = router)").performScrollTo().performSemanticsAction(SemanticsActions.SetText) { action ->
			action(AnnotatedString("65536"))
		}
		compose.onNodeWithTag("Trusted context limit override (0 = router)").assertTextContains("65536")
		compose.onNodeWithText("Save context settings").performClick()
		compose.runOnIdle {
			assertEquals("user", source.enqueued.last().second["scope"]?.toString()?.trim('"'))
			val patch = source.enqueued.last().second["patch"] as JsonObject
			assertEquals("65536", patch["contextSize"]?.toString())
		}
		compose.onNodeWithText("Context settings queued for Clara").assertIsDisplayed()

		compose.onNodeWithTag("settings-list").performScrollToIndex(0)
		compose.onNodeWithText("Automation").performClick()
		compose.onNodeWithTag("Reflection interval (ms)").performScrollTo().performSemanticsAction(SemanticsActions.SetText) { action ->
			action(AnnotatedString("120000"))
		}
		compose.onNodeWithText("Save automation settings").performScrollTo().performClick()
		compose.runOnIdle {
			assertEquals("device", source.enqueued.last().second["scope"]?.toString()?.trim('"'))
			val patch = source.enqueued.last().second["patch"] as JsonObject
			val generic = ((patch["autonomy"] as JsonObject)["generic"] as JsonObject)
			assertEquals("120000", generic["intervalMs"]?.toString())
		}
		compose.onNodeWithText("Automation settings queued for Clara").performScrollTo().assertIsDisplayed()
	}

	@Test
	fun memoryBackendSettingsPreserveConfiguredSecrets() {
		val source = FakeSystemSource(mapOf("settings.get" to settingsSnapshot()))
		compose.setContent { ClaraTheme { SettingsScreen(ClaraRepository(source)) } }

		compose.waitUntil(5_000) { compose.onAllNodesWithText("Model and services").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithTag("settings-sections").performScrollToIndex(4)
		compose.onNodeWithText("Memory").performClick()
		compose.onNodeWithTag("Memory collection").performScrollTo().performSemanticsAction(SemanticsActions.SetText) { action ->
			action(AnnotatedString("clara_phone_memories"))
		}
		compose.onNodeWithText("Save memory backend").performScrollTo().performClick()
		compose.runOnIdle {
			assertEquals("settings.update", source.enqueued.single().first)
			val patch = source.enqueued.single().second["patch"] as JsonObject
			val mem0 = ((patch["memoryStore"] as JsonObject)["mem0"] as JsonObject)
			assertEquals("clara_phone_memories", mem0["collectionName"]?.toString()?.trim('"'))
			assertFalse(mem0.containsKey("embeddingApiKey"))
			assertFalse(mem0.containsKey("llmApiKey"))
		}
		compose.onNodeWithText("Memory backend settings queued for Clara").performScrollTo().assertIsDisplayed()
	}

	@Test
	fun toolPermissionsCanDenyADiscoveredToolForChat() {
		val catalog = buildJsonObject {
			put("profiles", buildJsonArray {})
			put("tools", buildJsonArray {
				add(buildJsonObject {
					put("name", "shell"); put("description", "Run an approved command")
					put("category", "System"); put("source", "builtin")
				})
			})
		}
		val source = FakeSystemSource(mapOf("settings.get" to settingsSnapshot(), "tools.list" to catalog))
		compose.setContent { ClaraTheme { SettingsScreen(ClaraRepository(source)) } }

		compose.waitUntil(5_000) { compose.onAllNodesWithText("Model and services").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithTag("settings-sections").performScrollToIndex(5)
		compose.onNodeWithText("Tools").performClick()
		compose.onNodeWithTag("permission:chat:shell:deny").performScrollTo().performClick()
		compose.onNodeWithText("Save tool permissions").performScrollTo().performClick()
		compose.runOnIdle {
			val patch = source.enqueued.single().second["patch"] as JsonObject
			val profiles = ((patch["toolPermissions"] as JsonObject)["profiles"] as JsonObject)
			val chat = profiles["chat"] as JsonObject
			assertEquals("deny", (chat["tools"] as JsonObject)["shell"]?.toString()?.trim('"'))
		}
		compose.onNodeWithText("Tool permissions queued for Clara").performScrollTo().assertIsDisplayed()
	}

	@Test
	fun mcpEditorReplacesAConfiguredCredentialWithoutEchoingIt() {
		val servers = buildJsonArray {
			add(buildJsonObject {
				put("name", "private"); put("transport", "http"); put("url", "https://mcp.example")
				put("headers", buildJsonObject { put("AuthorizationConfigured", true); put("X-Label", "safe") })
			})
		}
		val source = FakeSystemSource(mapOf("settings.get" to settingsSnapshot(servers)))
		compose.setContent { ClaraTheme { SettingsScreen(ClaraRepository(source)) } }

		compose.waitUntil(5_000) { compose.onAllNodesWithText("Model and services").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithTag("settings-sections").performScrollToIndex(6)
		compose.onNodeWithText("Servers").performClick()
		compose.onNodeWithText("private").performClick()
		compose.onNodeWithTag("mcp-value:Authorization").performScrollTo()
		compose.onNodeWithTag("mcp-value:Authorization").performSemanticsAction(SemanticsActions.SetText) { action ->
			action(AnnotatedString("Bearer replacement"))
		}
		compose.onNodeWithText("Save server").performScrollTo().performClick()
		compose.runOnIdle {
			val payload = source.enqueued.single().second
			assertEquals("device", payload["scope"]?.toString()?.trim('"'))
			assertEquals("{}", payload["patch"].toString())
			val mcp = payload["mcp"] as JsonObject
			val server = mcp["server"] as JsonObject
			assertEquals("Bearer replacement", (server["headers"] as JsonObject)["Authorization"]?.toString()?.trim('"'))
			assertFalse(server.toString().contains("AuthorizationConfigured"))
		}
		compose.onNodeWithText("Server update queued for Clara").performScrollTo().assertIsDisplayed()
	}
}

internal fun settingsSnapshot(mcpServers: kotlinx.serialization.json.JsonArray = buildJsonArray {}): JsonObject =
	buildJsonObject {
		put("defaultModel", "clara")
		put("userPreferences", buildJsonObject {
			put("contextSize", 32768); put("workspace", "/srv/clara")
			put("memoryContext", buildJsonObject {
				put("enabled", true); put("limit", 5); put("minScore", 0.35); put("maxChars", 1600); put("timeoutMs", 1800)
			})
		})
		put("device", buildJsonObject {
			put("llmBaseUrl", "http://router/v1"); put("llmApiKeyConfigured", true); put("defaultModel", "clara")
			put("urlSummarizerBaseUrl", "http://summary"); put("browserSearchBaseUrl", "http://search")
			put("activityHeartbeatMs", 1500); put("soulUpdate", buildJsonObject { put("enabled", true) })
			put("pipe", buildJsonObject { put("enabled", true); put("port", 4100) }); put("mcpServers", mcpServers)
			put("autonomy", buildJsonObject {
				put("generic", buildJsonObject { put("enabled", true); put("intervalMs", 1_800_000); put("minIdleMs", 600_000) })
				put("user", buildJsonObject { put("enabled", true); put("intervalMs", 300_000); put("minIdleMs", 60_000) })
			})
			put("toolIntentGuard", buildJsonObject {
				put("enabled", true); put("preTurnPhrases", buildJsonArray { add(JsonPrimitive("check")) })
				put("postTurnPhrases", buildJsonArray { add(JsonPrimitive("I will save")) })
			})
			put("memoryStore", buildJsonObject {
				put("mem0", buildJsonObject {
					put("userId", "user-1"); put("collectionName", "clara_memories"); put("vectorStoreProvider", "pgvector")
					put("vectorStoreConfig", buildJsonObject { put("host", "127.0.0.1") })
					put("embeddingModel", "local-embed"); put("embeddingApiKeyConfigured", true); put("embeddingDims", 768)
					put("llmApiKeyConfigured", true); put("disableHistory", true); put("infer", false); put("duplicateThreshold", 0.96)
				})
			})
			put("toolPermissions", buildJsonObject {
				put("profiles", buildJsonObject {
					put("chat", buildJsonObject { put("default", "allow"); put("tools", buildJsonObject {}) })
					put("autonomy", buildJsonObject { put("default", "deny"); put("tools", buildJsonObject {}) })
				})
			})
		})
	}

internal class FakeSystemSource(
	private val rpcValues: Map<String, JsonElement>,
	private val downloadValue: DownloadedFile? = null,
	failures: List<FailedChange> = emptyList(),
	connected: Boolean = true,
	var enqueueSuccess: Boolean = true,
	var draftSaveSuccess: Boolean = true,
	var sensitiveDraftSaveSuccess: Boolean = true,
	var uploadBlock: CompletableDeferred<Unit>? = null,
	var cancelUploadValue: clara.app.system.files.UploadCancellationOutcome =
		clara.app.system.files.UploadCancellationOutcome(clara.app.system.files.UploadCancellationState.CANCELLED),
) : ClaraDataSource {
	override val connection: StateFlow<ConnectionSnapshot> = MutableStateFlow(ConnectionSnapshot(connected = connected, route = "CLOUDFLARE"))
	override val revision: StateFlow<Long> = MutableStateFlow(0)
	val enqueued = mutableListOf<Pair<String, JsonObject>>()
	private val failures = failures.toMutableList()
	val retried = mutableListOf<String>()
	val discarded = mutableListOf<String>()
	val keptConflicts = mutableListOf<String>()
	val drafts = mutableMapOf<String, String>()
	private val sensitiveDrafts = mutableMapOf<String, String>()
	var lastDownload: RemoteFile? = null
	var lastUpload: PendingUpload? = null
	var uploadCalls: Int = 0
	val cancelledUploads = mutableListOf<String>()

	override fun rows(entity: String): List<JsonObject> = emptyList()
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
		check(sensitiveDraftSaveSuccess) { "encrypted draft storage unavailable" }
		if (value == null) sensitiveDrafts.remove(key) else sensitiveDrafts[key] = value
	}
	override fun replaceSensitiveDrafts(updates: Map<String, String?>): Boolean {
		if (!sensitiveDraftSaveSuccess) return false
		applySensitiveDraftUpdates(updates)
		return true
	}
	override fun enqueueWithSensitiveDraftUpdates(
		op: String,
		payload: JsonObject,
		draftUpdates: Map<String, String?>,
	): Boolean {
		if (!enqueueSuccess || !sensitiveDraftSaveSuccess) return false
		enqueued += op to payload
		applySensitiveDraftUpdates(draftUpdates)
		return true
	}
	private fun applySensitiveDraftUpdates(updates: Map<String, String?>) {
		updates.forEach { (key, value) -> if (value == null) sensitiveDrafts.remove(key) else sensitiveDrafts[key] = value }
	}
	override fun failedChanges(): List<FailedChange> = failures.toList()
	override fun queuedChanges(operations: Set<String>): List<QueuedChange> =
		enqueued.mapIndexedNotNull { index, (operation, payload) ->
			operation.takeIf { it in operations }?.let {
				QueuedChange("queued-$index", operation, payload, QueuedChangeStatus.PENDING, 0, null)
			}
		}
	override fun retryFailedChange(idemKey: String): Boolean {
		retried += idemKey
		return failures.removeAll { it.idemKey == idemKey }
	}
	override fun discardFailedChange(idemKey: String): Boolean {
		discarded += idemKey
		return failures.removeAll { it.idemKey == idemKey }
	}
	override fun keepFailedConflict(idemKey: String): Boolean {
		keptConflicts += idemKey
		return failures.removeAll { it.idemKey == idemKey }
	}

	override fun enqueue(op: String, payload: JsonObject): Boolean {
		if (enqueueSuccess) enqueued += op to payload
		return enqueueSuccess
	}

	override suspend fun rpc(method: String, params: JsonObject): JsonElement = rpcValues[method] ?: error("missing $method")

	override suspend fun download(remote: RemoteFile, expectedSha256: String?): DownloadedFile {
		lastDownload = remote
		return downloadValue ?: error("unused")
	}
	override suspend fun upload(pending: PendingUpload, onProgress: (Long, Long) -> Unit): UploadResult {
		lastUpload = pending
		uploadCalls += 1
		val block = uploadBlock
		uploadBlock = null
		block?.await()
		onProgress(pending.file.length(), pending.file.length())
		return UploadResult(
			pending.uploadId,
			if (pending.source == clara.app.system.files.RemoteFileSource.ASSET) {
				buildJsonObject {
					put("id", pending.uploadId); put("filename", pending.filename); put("mimeType", pending.mimeType)
					put("sizeBytes", pending.file.length()); put("width", 1); put("height", 1); put("source", "upload"); put("createdAt", 1)
				}
			} else {
				buildJsonObject {
					put("name", pending.filename); put("path", pending.path ?: pending.filename); put("type", "file")
					put("sizeBytes", pending.file.length()); put("extension", ".bin"); put("textLike", false); put("image", false)
				}
			},
		)
	}
	override suspend fun cancelUpload(uploadId: String): clara.app.system.files.UploadCancellationOutcome {
		cancelledUploads += uploadId
		return cancelUploadValue
	}

	override fun close() = Unit
}

private fun connectValues(): Map<String, JsonElement> =
	mapOf(
		"connect.status" to
			buildJsonObject {
				put("enabled", true)
				put("port", 4100)
				put("rungs", buildJsonArray { add(JsonPrimitive("cloudflare")) })
				put(
					"cloudflare",
					buildJsonObject {
						put("enabled", true)
						put("host", "clara.example.invalid")
						put("path", "/api/pipe/ws")
						put("user", "user-1")
					},
				)
			},
		"connect.devices" to
			buildJsonObject {
				put(
					"devices",
					buildJsonArray {
						add(
							buildJsonObject {
								put("id", 7)
								put("label", "Nothing Phone")
								put("user", "user-1")
								put("pubkey", "key")
								put("createdAt", 1)
								put("revoked", false)
							},
						)
					},
				)
			},
	)

private fun diagnosticsValues(): Map<String, JsonElement> =
	mapOf(
		"diagnostics.get" to
			buildJsonObject {
				put("core", buildJsonObject { put("version", "2026.8.24-core") })
				put("uptimeSeconds", 60)
				put("llm", buildJsonObject { put("ok", true) })
				put("settings", buildJsonObject { put("defaultModel", "qwen") })
				put("mcp", buildJsonObject { put("configured", 0); put("connected", buildJsonArray {}) })
				put("disk", buildJsonObject { put("capacity", "10%"); put("available", "90G"); put("mount", "/") })
				put("memory", buildJsonObject { put("chatEmbeddings", buildJsonObject { put("coverage", 50); put("embeddings", 5); put("messages", 10) }) })
			},
		"activity.list" to buildJsonObject { put("events", buildJsonArray {}) },
	)

private class FakeWorkspaceActions(
	private val pending: List<PendingUpload> = emptyList(),
	var discardFailure: Throwable? = null,
) : WorkspaceFileUiActions {
	val discarded = mutableListOf<String>()

	override suspend fun stageUpload(uri: Uri, directory: String, overwrite: Boolean): PendingUpload = error("unused")
	override suspend fun pendingUploads(): List<PendingUpload> = pending
	override suspend fun discardUpload(uploadId: String) {
		discarded += uploadId
		discardFailure?.let { throw it }
	}
	override fun open(download: DownloadedFile) = Unit
	override fun share(download: DownloadedFile) = Unit
	override suspend fun export(download: DownloadedFile, destination: Uri) = Unit
}

private class FakeArtifactActions(
	private val pending: List<PendingUpload> = emptyList(),
) : ArtifactUiActions {
	val discarded = mutableListOf<String>()

	override suspend fun stageUpload(uri: Uri): PendingUpload = error("unused")
	override suspend fun pendingUploads(): List<PendingUpload> = pending
	override suspend fun discardUpload(uploadId: String) { discarded += uploadId }
	override suspend fun decodePreview(download: DownloadedFile): ImageBitmap? = null
	override fun open(download: DownloadedFile) = Unit
	override fun share(download: DownloadedFile) = Unit
	override suspend fun export(download: DownloadedFile, destination: Uri) = Unit
}
