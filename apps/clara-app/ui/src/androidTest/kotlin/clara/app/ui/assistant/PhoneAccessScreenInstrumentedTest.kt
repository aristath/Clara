package clara.app.ui.assistant

import android.content.Context
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.test.core.app.ApplicationProvider
import clara.app.ui.design.ClaraTheme
import clara.app.system.accessibility.AccessibilityAppPolicy
import clara.app.system.accessibility.AccessibilityPolicyState
import clara.app.system.calendar.DeviceCalendar
import clara.app.system.calendar.PhoneCalendarAccessState
import clara.app.system.calendar.PhoneCalendarDraft
import clara.app.system.calendar.PhoneCalendarDraftStore
import clara.app.system.contacts.PhoneContactAccessState
import clara.app.system.contacts.PhoneContactCollectionMode
import clara.app.system.contacts.PhoneContactDraft
import clara.app.system.contacts.PhoneContactDraftStore
import clara.app.system.contacts.PhoneContactField
import clara.app.system.contacts.PhoneContactSummary
import clara.app.system.context.ApprovedBluetoothDevice
import clara.app.system.context.PhoneContextAccessState
import clara.app.system.context.PhoneContextConfiguration
import clara.app.system.context.PhoneContextDraftStore
import clara.app.system.context.PhoneContextPermissions
import clara.app.system.context.PhoneLocationMode
import clara.app.system.context.PhoneLocationPrecision
import clara.app.system.context.PhoneLocationPreview
import clara.app.system.context.PhonePlace
import clara.app.system.context.PhonePlaceDraft
import clara.app.system.context.PhonePlaceDraftStore
import clara.app.system.health.PhoneHealthAccessState
import clara.app.system.health.PhoneHealthAccess
import clara.app.system.health.PhoneHealthAvailability
import clara.app.system.health.PhoneHealthCatalog
import clara.app.system.health.PhoneHealthCategory
import clara.app.system.health.PhoneHealthConfiguration
import clara.app.system.health.PhoneHealthDraft
import clara.app.system.health.PhoneHealthDraftStore
import clara.app.system.health.PhoneHealthPreviewItem
import clara.app.system.health.PhoneHealthPreviewReport
import clara.app.system.health.PhoneHealthTypeGrant
import clara.app.system.notifications.NotificationCapturePreferences
import clara.app.system.notifications.NotificationCaptureMode
import clara.app.system.notifications.PhoneNotificationPreview
import clara.app.system.notifications.PhoneNotificationStatus
import clara.app.system.security.SensitiveDraftStore
import clara.app.system.security.PhoneAccessDraftEditor
import clara.app.system.security.PhoneAccessDraftSessionStore
import clara.app.system.sync.MirrorDb
import clara.app.ui.health.HealthPermissionUsageScreen
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

class PhoneAccessScreenInstrumentedTest {
	@get:Rule
	val compose = createComposeRule()

	@Test
	fun roleAndMicrophoneActionsReflectEffectiveAccess() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				PhoneAccessPanel(
					state = AssistantAccessState(roleAvailable = true, roleHeld = false, microphoneGranted = false),
					onRequestAssistant = { actions += "assistant" },
					onRequestMicrophone = { actions += "microphone" },
					onOpenAssistantSettings = { actions += "settings" },
					onAddQuickSettingsTile = { actions += "tile" },
				)
			}
		}

		compose.onNodeWithText("Another assistant is selected").assertIsDisplayed()
		compose.onNodeWithText("Microphone off", substring = true).assertTextContains("text remains available", substring = true)
		compose.onNodeWithText("Choose Clara").performClick()
		compose.onNodeWithText("Allow microphone").performClick()
		compose.onNodeWithText("Add tile").performClick()
		compose.runOnIdle { assertEquals(listOf("assistant", "microphone", "tile"), actions) }
	}

	@Test
	fun activeAssistantOffersTheAndroidSettingsHandoff() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				PhoneAccessPanel(
					state = AssistantAccessState(roleAvailable = true, roleHeld = true, microphoneGranted = true),
					onRequestAssistant = { actions += "assistant" },
					onRequestMicrophone = { actions += "microphone" },
					onOpenAssistantSettings = { actions += "settings" },
					quickSettingsTileStatus = "Already in Quick Settings",
					onAddQuickSettingsTile = { actions += "tile" },
				)
			}
		}

		compose.onNodeWithText("Clara is the default").assertIsDisplayed()
		compose.onNodeWithText("Microphone allowed").assertIsDisplayed()
		compose.onNodeWithText("Already in Quick Settings").assertIsDisplayed()
		compose.onNodeWithText("Change").performClick()
		compose.runOnIdle { assertEquals(listOf("settings"), actions) }
	}

	@Test
	fun selectedButInactiveAssistantIsNotReportedAsWorking() {
		compose.setContent {
			ClaraTheme {
				PhoneAccessPanel(
					state =
						AssistantAccessState(
							roleAvailable = true,
							roleHeld = true,
							serviceActive = false,
							microphoneGranted = true,
						),
					onRequestAssistant = {},
					onRequestMicrophone = {},
					onOpenAssistantSettings = {},
					onAddQuickSettingsTile = {},
				)
			}
		}

		compose.onNodeWithText("Selected; Android has not activated Clara").assertIsDisplayed()
	}

	@Test
	fun notificationAwarenessRequiresAndroidAccess() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				PhoneAccessPanel(
					state = AssistantAccessState(roleAvailable = false, roleHeld = false, microphoneGranted = true),
					onRequestAssistant = {},
					onRequestMicrophone = {},
					onOpenAssistantSettings = {},
					onOpenNotificationAccess = { actions += "grant" },
					onEnableNotificationCapture = { actions += "enable" },
					onManageNotificationCapture = { actions += "manage" },
					onAddQuickSettingsTile = {},
				)
			}
		}
		compose.onNodeWithText("Off; Android access not granted").assertIsDisplayed()
		compose.onNodeWithText("Grant access").performClick()
		compose.runOnIdle { assertEquals(listOf("grant"), actions) }
	}

	@Test
	fun notificationCaptureRequiresSeparateConsentAfterAndroidAccess() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				PhoneAccessPanel(
					state =
						AssistantAccessState(
							roleAvailable = false,
							roleHeld = false,
							microphoneGranted = true,
							notificationListenerGranted = true,
							notificationCapture = NotificationCapturePreferences(enabled = false),
						),
					onRequestAssistant = {},
					onRequestMicrophone = {},
					onOpenAssistantSettings = {},
					onEnableNotificationCapture = { actions += "enable" },
					onAddQuickSettingsTile = {},
				)
			}
		}
		compose.onNodeWithText("Access granted; capture remains off").assertIsDisplayed()
		compose.onNodeWithText("Turn on").performClick()
		compose.runOnIdle { assertEquals(listOf("enable"), actions) }
	}

	@Test
	fun deviceActionsExplainPerRequestConfirmationAndSpecialAccess() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				DeviceActionsPrimer(
					dndGranted = false,
					notificationListenerGranted = false,
					onOpenDndAccess = { actions += "dnd" },
					onDismiss = { actions += "done" },
				)
			}
		}

		compose.onNodeWithText("Every request shows its exact effect", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Media controls remain unavailable", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Do Not Disturb is optional", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Enable DND access").performClick()
		compose.runOnIdle { assertEquals(listOf("dnd"), actions) }
	}

	@Test
	fun phoneAccessReportsEffectiveDirectActionAccess() {
		compose.setContent {
			ClaraTheme {
				PhoneAccessPanel(
					state =
						AssistantAccessState(
							roleAvailable = false,
							roleHeld = false,
							microphoneGranted = true,
							notificationPolicyGranted = true,
						),
					onRequestAssistant = {},
					onRequestMicrophone = {},
					onOpenAssistantSettings = {},
					onAddQuickSettingsTile = {},
				)
			}
		}

		compose.onNodeWithText("Flashlight, volume, media, and Do Not Disturb available").assertIsDisplayed()
	}

	@Test
	fun calendarLinkageRequiresAPlainLanguagePrimerBeforeAndroidPermission() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				CalendarLinkagePrimer(
					onContinue = { actions += "continue" },
					onDismiss = { actions += "cancel" },
				)
			}
		}

		compose.onNodeWithText("Clara will read only the calendars you select", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Existing Clara events remain in Clara", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Continue").performClick()
		compose.runOnIdle { assertEquals(listOf("continue"), actions) }
	}

	@Test
	fun contactPrimerExplainsScopeAndOffersSelectedOrFullAccess() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				ContactAccessPrimer(
					onSelected = { actions += "selected" },
					onAll = { actions += "all" },
					onDismiss = { actions += "cancel" },
				)
			}
		}
		compose.onNodeWithText("Provider identifiers stay inside Clara's app-private storage", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Use all contacts").performClick()
		compose.runOnIdle { assertEquals(listOf("all"), actions) }
	}

	@Test
	fun contactManagerShowsExactScopeSelectionAndRecoveryActions() {
		val actions = mutableListOf<String>()
		var savedMode: PhoneContactCollectionMode? = null
		var savedFields: Set<PhoneContactField> = emptySet()
		compose.setContent {
			ClaraTheme {
				ContactAccessDialog(
					state =
						PhoneContactAccessState(
							readGranted = true,
							writeGranted = true,
							consented = true,
							enabled = true,
							mode = PhoneContactCollectionMode.SELECTED,
							fields = setOf(PhoneContactField.NAMES),
							retainedContacts = 1,
							pendingChanges = 2,
							failedChanges = 1,
							selectedContacts = listOf(PhoneContactSummary("contact-1", "Ada Lovelace")),
						),
					onSave = { mode, fields -> savedMode = mode; savedFields = fields },
					onAdd = { actions += "add" },
					onRemove = { actions += "remove:$it" },
					onRetry = { actions += "retry" },
					onDisable = { actions += "disable" },
					onDelete = { actions += "delete" },
					onDismiss = {},
				)
			}
		}
		compose.onNodeWithText("1 retained · 2 queued · 1 failed").assertIsDisplayed()
		val contactOptions = compose.onNode(hasScrollAction())
		contactOptions.performScrollToNode(hasText("Contact photos"))
		compose.onNodeWithText("Contact photos").assertIsDisplayed()
		contactOptions.performScrollToNode(hasText("Add contact"))
		compose.onNodeWithText("Add contact").performClick()
		contactOptions.performScrollToNode(hasText("Remove"))
		compose.onNodeWithText("Remove").performClick()
		contactOptions.performScrollToNode(hasText("All contacts"))
		compose.onNodeWithText("All contacts").performClick()
		compose.onNodeWithText("Save").performClick()
		compose.runOnIdle {
			assertEquals(listOf("add", "remove:contact-1"), actions)
			assertEquals(PhoneContactCollectionMode.ALL, savedMode)
			assertEquals(setOf(PhoneContactField.NAMES), savedFields)
		}
	}

	@Test
	fun contactManagerKeepsARejectedScopeChangeVisible() {
		compose.setContent {
			ClaraTheme {
				ContactAccessDialog(
					state = contactState(read = true, consented = true, enabled = true),
					actionError = "Contact change could not be completed. Try again.",
					onSave = { _, _ -> },
					onDismiss = {},
				)
			}
		}

		compose.onNodeWithText("Contact change could not be completed. Try again.").assertIsDisplayed()
	}

	@Test
	fun contactManagerDoesNotPresentAChangeThatCouldNotBeDrafted() {
		val original = PhoneContactDraft(PhoneContactCollectionMode.SELECTED, setOf(PhoneContactField.NAMES))
		val attempted = mutableListOf<PhoneContactDraft>()
		var savedMode: PhoneContactCollectionMode? = null
		compose.setContent {
			ClaraTheme {
				ContactAccessDialog(
					state = contactState(read = true, consented = true, enabled = true),
					initialDraft = original,
					onSave = { mode, _ -> savedMode = mode },
					onDraft = { attempted += it; false },
					onDismiss = {},
				)
			}
		}

		compose.onNodeWithText("All contacts").performClick()
		compose.onNodeWithText("Save").performClick()
		compose.runOnIdle {
			assertEquals(PhoneContactCollectionMode.ALL, attempted.single().mode)
			assertEquals(PhoneContactCollectionMode.SELECTED, savedMode)
		}
	}

	@Test
	fun contactManagerReopensAndCanDiscardAnEncryptedDraft() {
		val context = ApplicationProvider.getApplicationContext<Context>()
		SensitiveDraftStore.clear(context)
		val stored = PhoneContactDraft(PhoneContactCollectionMode.SELECTED, setOf(PhoneContactField.NAMES))
		assertTrue(PhoneContactDraftStore(context).save(stored))
		assertTrue(PhoneAccessDraftSessionStore(context).activate(PhoneAccessDraftEditor.CONTACTS))

		compose.setContent {
			ClaraTheme { PhoneAccessPanel() }
		}

		compose.waitUntil(timeoutMillis = 10_000) {
			compose.onAllNodesWithText("Contacts Clara can use").fetchSemanticsNodes().isNotEmpty()
		}
		compose.onNodeWithText("Cancel").performClick()
		compose.runOnIdle {
			assertEquals(null, PhoneContactDraftStore(context).load().getOrThrow())
		}
		SensitiveDraftStore.clear(context)
	}

	@Test
	fun contactStatusDistinguishesRevocationDisableAndSelectedScope() {
		assertEquals(
			"Paused; Android contact access was revoked",
			contactAccessStatus(contactState(read = false, consented = true, enabled = true, mode = PhoneContactCollectionMode.ALL)),
		)
		assertEquals(
			"Read only; Android contact changes are paused",
			contactAccessStatus(contactState(read = false, consented = true, enabled = true)),
		)
		assertEquals("Off; access disabled", contactAccessStatus(contactState(read = true, consented = true, enabled = false)))
		assertEquals(
			"1 selected",
			contactAccessStatus(
				contactState(
					read = true,
					consented = true,
					enabled = true,
					selected = listOf(PhoneContactSummary("contact-1", "Ada")),
				),
			),
		)
		assertEquals(
			"Read only; Android contact changes are paused",
			contactState(read = true, write = false, consented = true, enabled = true).let(::contactAccessStatus),
		)
	}

	@Test
	fun selectedContactPickerWorksWithoutBroadPermissionAndLimitsTheSavedScope() {
		var savedMode: PhoneContactCollectionMode? = null
		var savedFields: Set<PhoneContactField> = emptySet()
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				ContactAccessDialog(
					state = contactState(read = false, consented = false, enabled = false),
					onSave = { mode, fields -> savedMode = mode; savedFields = fields },
					onRequestReadPermission = { actions += "permission" },
					onDismiss = {},
				)
			}
		}
		compose.onNodeWithText("without broad address-book permission", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Allow contact changes").performClick()
		compose.onNodeWithText("Save").performClick()
		compose.runOnIdle {
			assertEquals(listOf("permission"), actions)
			assertEquals(PhoneContactCollectionMode.SELECTED, savedMode)
			assertEquals(setOf(PhoneContactField.NAMES), savedFields)
		}
	}

	@Test
	fun contactDeletionExplainsWhatSurvivesAndNeverTouchesAndroid() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				ContactDeleteConfirmation(
					retained = 3,
					error = "Contact change could not be completed. Try again.",
					onConfirm = { actions += "delete" },
					onDismiss = {},
				)
			}
		}
		compose.onNodeWithText("Clara person knowledge", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Nothing in Android Contacts is deleted", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Contact change could not be completed. Try again.").assertIsDisplayed()
		compose.onNodeWithText("Delete from Clara").performClick()
		compose.runOnIdle { assertEquals(listOf("delete"), actions) }
	}

	@Test
	fun calendarPickerSavesExactSelectionAndLabelsReadOnlyCalendars() {
		val saved = mutableListOf<Set<String>>()
		val writable = deviceCalendar("10", "Work", writable = true)
		val readOnly = deviceCalendar("20", "Shared", writable = false)
		compose.setContent {
			ClaraTheme {
				CalendarLinkageDialog(
					state =
						PhoneCalendarAccessState(
							readGranted = true,
							writeGranted = true,
							consented = true,
							calendars = listOf(writable, readOnly),
							selectedProviderIds = setOf("10"),
						),
					onSave = { saved += it },
					onDismiss = {},
				)
			}
		}

		compose.onNodeWithText("Read-only").assertIsDisplayed()
		compose.onNodeWithText("Work").performClick()
		compose.onNodeWithText("Shared").performClick()
		compose.onNodeWithText("Save").performClick()
		compose.runOnIdle { assertEquals(listOf(setOf("20")), saved) }
	}

	@Test
	fun calendarManagerKeepsARejectedSelectionVisible() {
		compose.setContent {
			ClaraTheme {
				CalendarLinkageDialog(
					state =
						PhoneCalendarAccessState(
							readGranted = true,
							writeGranted = true,
							consented = true,
							calendars = emptyList(),
							selectedProviderIds = emptySet(),
						),
					actionError = "Android's calendar provider is unavailable.",
					onSave = {},
					onDismiss = {},
				)
			}
		}

		compose.onNodeWithText("Android's calendar provider is unavailable.").assertIsDisplayed()
	}

	@Test
	fun calendarManagerDoesNotPresentASelectionThatCouldNotBeDrafted() {
		val attempted = mutableListOf<PhoneCalendarDraft>()
		val saved = mutableListOf<Set<String>>()
		compose.setContent {
			ClaraTheme {
				CalendarLinkageDialog(
					state =
						PhoneCalendarAccessState(
							readGranted = true,
							writeGranted = true,
							consented = true,
							calendars = listOf(deviceCalendar("10", "Work", true)),
							selectedProviderIds = setOf("10"),
						),
					initialDraft = PhoneCalendarDraft(setOf("10")),
					onSave = { saved += it },
					onDraft = { attempted += it; false },
					onDismiss = {},
				)
			}
		}

		compose.onNodeWithText("Work").performClick()
		compose.onNodeWithText("Save").performClick()
		compose.runOnIdle {
			assertEquals(emptySet<String>(), attempted.single().selectedProviderIds)
			assertEquals(listOf(setOf("10")), saved)
		}
	}

	@Test
	fun calendarManagerReopensAndCanDiscardAnEncryptedDraft() {
		val context = ApplicationProvider.getApplicationContext<Context>()
		SensitiveDraftStore.clear(context)
		assertTrue(PhoneCalendarDraftStore(context).save(PhoneCalendarDraft(setOf("10"))))
		assertTrue(PhoneAccessDraftSessionStore(context).activate(PhoneAccessDraftEditor.CALENDARS))

		compose.setContent {
			ClaraTheme { PhoneAccessPanel() }
		}

		compose.waitUntil(timeoutMillis = 10_000) {
			compose.onAllNodesWithText("Calendars Clara can use").fetchSemanticsNodes().isNotEmpty()
		}
		compose.onNodeWithText("Cancel").performClick()
		compose.runOnIdle {
			assertEquals(null, PhoneCalendarDraftStore(context).load().getOrThrow())
		}
		SensitiveDraftStore.clear(context)
	}

	@Test
	fun phoneAccessRestartRestoresOnlyTheEditorThatWasActuallyActive() {
		val context = ApplicationProvider.getApplicationContext<Context>()
		SensitiveDraftStore.clear(context)
		assertTrue(
			PhoneContactDraftStore(context).save(
				PhoneContactDraft(PhoneContactCollectionMode.SELECTED, setOf(PhoneContactField.NAMES)),
			),
		)
		assertTrue(PhoneCalendarDraftStore(context).save(PhoneCalendarDraft(setOf("10"))))
		assertTrue(PhoneAccessDraftSessionStore(context).activate(PhoneAccessDraftEditor.CALENDARS))

		compose.setContent {
			ClaraTheme { PhoneAccessPanel() }
		}

		compose.waitUntil(timeoutMillis = 10_000) {
			compose.onAllNodesWithText("Calendars Clara can use").fetchSemanticsNodes().isNotEmpty()
		}
		assertTrue(compose.onAllNodesWithText("Contacts Clara can use").fetchSemanticsNodes().isEmpty())
		compose.onNodeWithText("Cancel").performClick()
		compose.runOnIdle {
			assertEquals(null, PhoneCalendarDraftStore(context).load().getOrThrow())
			assertEquals(PhoneContactCollectionMode.SELECTED, PhoneContactDraftStore(context).load().getOrThrow()?.mode)
		}
		SensitiveDraftStore.clear(context)
	}

	@Test
	fun phoneAccessReportsCalendarSelectionWithoutInflatingTheSurface() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				PhoneAccessPanel(
					state =
						AssistantAccessState(
							roleAvailable = false,
							roleHeld = false,
							microphoneGranted = true,
							calendarAccess =
								PhoneCalendarAccessState(
									readGranted = true,
									writeGranted = true,
									consented = true,
									calendars = listOf(deviceCalendar("10", "Work", true), deviceCalendar("20", "Shared", false)),
									selectedProviderIds = setOf("10", "20"),
								),
						),
					onRequestAssistant = {},
					onRequestMicrophone = {},
					onOpenAssistantSettings = {},
					onManageCalendars = { actions += "manage" },
					onAddQuickSettingsTile = {},
				)
			}
		}

		compose.onNodeWithText("2 selected · 1 writable").assertIsDisplayed()
		compose.onNodeWithText("Manage").performClick()
		compose.runOnIdle { assertEquals(listOf("manage"), actions) }
	}

	@Test
	fun phoneFoldersHaveAContextualEntryWithoutBecomingAnotherPermission() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				PhoneAccessPanel(
					state =
						AssistantAccessState(
							roleAvailable = false,
							roleHeld = false,
							microphoneGranted = true,
						),
					onRequestAssistant = {},
					onRequestMicrophone = {},
					onOpenAssistantSettings = {},
					onManagePhoneFolders = { actions += "folders" },
					onAddQuickSettingsTile = {},
				)
			}
		}

		compose.onNodeWithText("Use only the folders you choose in Android").assertIsDisplayed()
		compose.onNodeWithText("Open").performClick()
		compose.runOnIdle { assertEquals(listOf("folders"), actions) }
	}

	@Test
	fun calendarManagerShowsEffectiveDataStatusAndRecoveryActions() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				CalendarLinkageDialog(
					state =
						PhoneCalendarAccessState(
							readGranted = true,
							writeGranted = true,
							consented = true,
							calendars = listOf(deviceCalendar("10", "Work", true)),
							selectedProviderIds = setOf("10"),
							lastCollectedAt = System.currentTimeMillis(),
							lastSyncedAt = System.currentTimeMillis(),
						),
					data =
						MirrorDb.PhoneCalendarDataSummary(
							calendars = 1,
							links = 3,
							importedEvents = 1,
							preservedEvents = 2,
							failedChanges = 1,
						),
					onSave = {},
					onDisable = { actions += "disable" },
					onDelete = { actions += "delete" },
					onRetry = { actions += "retry" },
					onDismiss = {},
				)
			}
		}

		compose.onNodeWithText("1 calendars · 3 links", substring = true).assertIsDisplayed()
		compose.onNodeWithText("1 Android-only imports", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Retry failed calendar changes").performScrollTo().performClick()
		compose.onNodeWithText("Turn off linkage").performScrollTo().performClick()
		compose.onNodeWithText("Delete Android calendar data from Clara").performScrollTo().performClick()
		compose.runOnIdle { assertEquals(listOf("retry", "disable", "delete"), actions) }
	}

	@Test
	fun calendarDisableExplainsItsRecoverableBoundary() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				CalendarLinkageDisableConfirmation(
					error = "Calendar change could not be queued. Try again.",
					onConfirm = { actions += "disable" },
					onDismiss = {},
				)
			}
		}
		compose.onNodeWithText("selection and stable links are retained", substring = true).assertIsDisplayed()
		compose.onNodeWithText("No events are deleted", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Calendar change could not be queued. Try again.").assertIsDisplayed()
		compose.onNodeWithText("Turn off").performClick()
		compose.runOnIdle { assertEquals(listOf("disable"), actions) }
	}

	@Test
	fun calendarDeletionExplainsItsOwnershipBoundary() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				CalendarDataDeleteConfirmation(
					data = MirrorDb.PhoneCalendarDataSummary(calendars = 2, links = 4, importedEvents = 1, preservedEvents = 3),
					error = "Calendar change could not be queued. Try again.",
					onConfirm = { actions += "delete" },
					onDismiss = {},
				)
			}
		}
		compose.onNodeWithText("Android-only imports and linkage records", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Nothing in Android Calendar is deleted", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Calendar change could not be queued. Try again.").assertIsDisplayed()
		compose.onNodeWithText("Delete from Clara").performClick()
		compose.runOnIdle { assertEquals(listOf("delete"), actions) }
	}

	@Test
	fun calendarStatusDistinguishesPermissionRevocationFromAnIntentionalDisable() {
		assertEquals(
			"Paused; Android calendar access was revoked",
			calendarAccessStatus(
				PhoneCalendarAccessState(false, false, true, emptyList(), setOf("10")),
			),
		)
		assertEquals(
			"Off; linkage disabled",
			calendarAccessStatus(
				PhoneCalendarAccessState(true, true, false, listOf(deviceCalendar("10", "Work", true)), setOf("10")),
			),
		)
	}

	@Test
	fun revokedCalendarPermissionOffersAnExplicitRecoveryRoute() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				CalendarLinkageDialog(
					state = PhoneCalendarAccessState(false, false, true, emptyList(), setOf("10")),
					onSave = {},
					onOpenAndroidSettings = { actions += "settings" },
					onDismiss = {},
				)
			}
		}

		compose.onNodeWithText("Collection and phone writes are paused", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Open Android permissions").performScrollTo().performClick()
		compose.runOnIdle { assertEquals(listOf("settings"), actions) }
	}

	@Test
	fun notificationPrimerExplainsScopeAndRequiresExplicitEnable() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				NotificationAwarenessPrimer(
					preview = listOf(PhoneNotificationPreview("Chat", "Alex", "Dinner at seven?")),
					retentionDays = 30,
					onEnable = { actions += "enable" },
					onDismiss = { actions += "cancel" },
				)
			}
		}

		compose.onNodeWithText("Notification awareness").assertIsDisplayed()
		compose.onNodeWithText("Dinner at seven?").assertIsDisplayed()
		compose.onNodeWithText("Sensitive messages and calls stay off", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Enable awareness").performClick()
		compose.runOnIdle { assertEquals(listOf("enable"), actions) }
	}

	@Test
	fun notificationManagerShowsEffectiveStatusRetentionAndRecovery() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				NotificationAwarenessDialog(
					preferences = NotificationCapturePreferences(enabled = true, retentionDays = 30),
					status = PhoneNotificationStatus(
						retained = 12,
						active = 3,
						pending = 2,
						failed = 1,
						lastCollectedAt = 100,
						lastSyncedAt = 200,
					),
					sources = emptyList(),
					rulesVersion = 0,
					appMode = { NotificationCaptureMode.DEFAULT },
					channelMode = { NotificationCaptureMode.DEFAULT },
					onEnabled = { true },
					onSensitive = { true },
					onOngoing = { true },
					onSystem = { true },
					onRetentionDays = { actions += "retention:$it"; true },
					onRetry = { actions += "retry" },
					onDelete = { actions += "delete"; true },
					onAppMode = { _, _ -> true },
					onChannelMode = { _, _ -> true },
					onDismiss = {},
				)
			}
		}

		compose.onNodeWithText("12 retained · 3 active").assertIsDisplayed()
		compose.onNodeWithText("2 queued · 1 failed").assertIsDisplayed()
		compose.onNodeWithText("30 days").performClick()
		compose.onNodeWithText("90 days").performClick()
		compose.onNodeWithText("Retry failed").performClick()
		compose.onNodeWithText("Delete history").performClick()
		compose.onNodeWithText("Delete on phone and Clara").performClick()
		compose.runOnIdle { assertEquals(listOf("retention:90", "retry", "delete"), actions) }
	}

	@Test
	fun rejectedNotificationRetentionAndDeletionStayVisibleAndRetryable() {
		var acceptDelete = false
		var deleteCalls = 0
		compose.setContent {
			ClaraTheme {
				NotificationAwarenessDialog(
					preferences = NotificationCapturePreferences(enabled = true, retentionDays = 30),
					status = PhoneNotificationStatus(retained = 2),
					sources = emptyList(),
					rulesVersion = 0,
					appMode = { NotificationCaptureMode.DEFAULT },
					channelMode = { NotificationCaptureMode.DEFAULT },
					onEnabled = { true },
					onSensitive = { true },
					onOngoing = { true },
					onSystem = { true },
					onRetentionDays = { false },
					onRetry = {},
					onDelete = { deleteCalls += 1; acceptDelete },
					onAppMode = { _, _ -> true },
					onChannelMode = { _, _ -> true },
					onDismiss = {},
				)
			}
		}

		compose.onNodeWithText("30 days").performClick()
		compose.onNodeWithText("90 days").performClick()
		compose.onNodeWithText("Could not save the retention change locally. Try again.").assertIsDisplayed()
		compose.onNodeWithText("Delete history").performClick()
		compose.onNodeWithText("Delete on phone and Clara").performClick()
		compose.onNodeWithText("Could not save the history deletion locally. Try again.").assertIsDisplayed()
		compose.onNodeWithText("Delete notification history?").assertIsDisplayed()
		compose.runOnIdle { acceptDelete = true }
		compose.onNodeWithText("Delete on phone and Clara").performClick()
		compose.runOnIdle { assertEquals(2, deleteCalls) }
		assertTrue(compose.onAllNodesWithText("Delete notification history?").fetchSemanticsNodes().isEmpty())
	}

	@Test
	fun notificationSourceManagerExposesIndependentAppAndChannelRules() {
		val actions = mutableListOf<String>()
		val source =
			MirrorDb.PhoneNotificationSource(
				packageName = "org.example.chat",
				channelId = "mentions",
				appName = "Example Chat",
				channelName = "Mentions",
				category = "msg",
				lastSeenAt = 100,
				observedCount = 2,
			)
		compose.setContent {
			ClaraTheme {
				NotificationAwarenessDialog(
					preferences = NotificationCapturePreferences(enabled = true),
					status = PhoneNotificationStatus(),
					sources = listOf(source),
					rulesVersion = 0,
					appMode = { NotificationCaptureMode.DEFAULT },
					channelMode = { NotificationCaptureMode.EXCLUDE },
					onEnabled = { true },
					onSensitive = { true },
					onOngoing = { true },
					onSystem = { true },
					onRetentionDays = { true },
					onRetry = {},
					onDelete = { true },
					onAppMode = { _, mode -> actions += "app:$mode"; true },
					onChannelMode = { _, mode -> actions += "channel:$mode"; true },
					onDismiss = { actions += "done" },
				)
			}
		}

		compose.onNode(hasScrollAction()).performScrollToNode(hasText("Excluded content is not retained", substring = true))
		compose.onNodeWithText("Excluded content is not retained", substring = true).assertIsDisplayed()
		compose.onNode(hasScrollAction()).performScrollToNode(hasText("Example Chat"))
		compose.onNodeWithText("Example Chat").assertIsDisplayed()
		compose.onNode(hasScrollAction()).performScrollToNode(hasText("Mentions"))
		compose.onNodeWithText("Mentions").assertIsDisplayed()
		compose.onNodeWithText("Default").performClick()
		compose.onNodeWithText("Exclude").performClick()
		compose.onNodeWithText("Done").performClick()
		compose.runOnIdle {
			assertEquals(listOf("app:INCLUDE", "channel:DEFAULT", "done"), actions)
		}
	}

	@Test
	fun rejectedNotificationCaptureAndSourceRulesStayVisible() {
		val source =
			MirrorDb.PhoneNotificationSource(
				packageName = "org.example.chat",
				channelId = "mentions",
				appName = "Example Chat",
				channelName = "Mentions",
				category = "msg",
				lastSeenAt = 100,
				observedCount = 2,
			)
		compose.setContent {
			ClaraTheme {
				NotificationAwarenessDialog(
					preferences = NotificationCapturePreferences(enabled = true),
					status = PhoneNotificationStatus(),
					sources = listOf(source),
					rulesVersion = 0,
					appMode = { NotificationCaptureMode.DEFAULT },
					channelMode = { NotificationCaptureMode.EXCLUDE },
					onEnabled = { false },
					onSensitive = { true },
					onOngoing = { true },
					onSystem = { true },
					onRetentionDays = { true },
					onRetry = {},
					onDelete = { true },
					onAppMode = { _, _ -> false },
					onChannelMode = { _, _ -> true },
					onDismiss = {},
				)
			}
		}

		compose.onNodeWithTag("notification-capture").performClick()
		compose.onNodeWithText("Could not save notification capture locally. Try again.").assertIsDisplayed()
		compose.onNode(hasScrollAction()).performScrollToNode(hasText("Example Chat"))
		compose.onNodeWithText("Default").performClick()
		compose.onNode(hasScrollAction()).performScrollToNode(hasText("Could not save the app rule locally. Try again."))
		compose.onNodeWithText("Could not save the app rule locally. Try again.").assertIsDisplayed()
	}

	@Test
	fun phoneContextPrimerExplainsScopePrivacyAndBatteryBoundary() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				PhoneContextPrimer(
					onContinue = { actions += "continue" },
					onDismiss = { actions += "cancel" },
				)
			}
		}

		compose.onNodeWithText("Every sensitive category starts off", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Approximate location is reduced before it reaches storage", substring = true).assertIsDisplayed()
		compose.onNodeWithText("infrequent work instead of a permanent connection", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Choose access").performClick()
		compose.runOnIdle { assertEquals(listOf("continue"), actions) }
	}

	@Test
	fun phoneContextManagerSavesTheExactSelectedAuthority() {
		val bluetooth = ApprovedBluetoothDevice("a".repeat(64), "Quiet headphones")
		var saved: PhoneContextConfiguration? = null
		compose.setContent {
			ClaraTheme {
				PhoneContextDialog(
					state = phoneContextState(),
					availableBluetoothDevices = listOf(bluetooth),
					previewCurrent = { null },
					onSave = { saved = it },
					onEditPlace = {},
					onAddPlace = {},
					onRemovePlace = {},
					onDisable = {},
					onDelete = {},
					onRetry = {},
					onDismiss = {},
				)
			}
		}

		compose.onNodeWithTag("phone-context-mode-background").performScrollTo().performClick()
		compose.onNodeWithText("Approximate").performClick()
		compose.onNodeWithTag("phone-context-activity").performScrollTo().performClick()
		compose.onNodeWithTag("phone-context-device-state").performScrollTo().performClick()
		compose.onNodeWithTag("phone-context-bluetooth").performScrollTo().performClick()
		compose.onNodeWithTag("phone-context-dialog").performScrollToNode(hasText("Quiet headphones"))
		compose.onNodeWithText("Quiet headphones").performClick()
		compose.onNodeWithText("30 min").performScrollTo().performClick()
		compose.onNodeWithText("1 hour").performClick()
		compose.onNodeWithText("30 days").performScrollTo().performClick()
		compose.onNodeWithText("90 days").performClick()
		compose.onNodeWithText("Save").performClick()

		compose.runOnIdle {
			assertEquals(
				PhoneContextConfiguration(
					locationMode = PhoneLocationMode.BACKGROUND,
					precision = PhoneLocationPrecision.PRECISE,
					activityEnabled = true,
					deviceStateEnabled = true,
					bluetoothEnabled = true,
					approvedBluetoothDevices = listOf(bluetooth),
					retentionDays = 90,
					sampleIntervalMinutes = 60,
				),
				saved,
			)
		}
	}

	@Test
	fun phoneContextManagerDoesNotPresentAChangeThatCouldNotBeDrafted() {
		var saved: PhoneContextConfiguration? = null
		val attempted = mutableListOf<PhoneContextConfiguration>()
		compose.setContent {
			ClaraTheme {
				PhoneContextDialog(
					state = phoneContextState(),
					availableBluetoothDevices = emptyList(),
					previewCurrent = { null },
					onSave = { saved = it },
					onDraft = { attempted += it; false },
					onEditPlace = {},
					onAddPlace = {},
					onRemovePlace = {},
					onDisable = {},
					onDelete = {},
					onRetry = {},
					onDismiss = {},
				)
			}
		}

		compose.onNodeWithTag("phone-context-mode-background").performScrollTo().performClick()
		compose.onNodeWithText("Save").performClick()

		compose.runOnIdle {
			assertEquals(PhoneLocationMode.BACKGROUND, attempted.single().locationMode)
			assertEquals(PhoneContextConfiguration(), saved)
		}
	}

	@Test
	fun phoneContextManagerRestoresAndCanDiscardAnEncryptedDraft() {
		val context = ApplicationProvider.getApplicationContext<Context>()
		SensitiveDraftStore.clear(context)
		val stored = PhoneContextConfiguration(activityEnabled = true)
		assertTrue(PhoneContextDraftStore(context).saveConfiguration(stored))
		assertTrue(PhoneAccessDraftSessionStore(context).activate(PhoneAccessDraftEditor.PHONE_CONTEXT))

		compose.setContent {
			ClaraTheme { PhoneContextAccessControl() }
		}

		compose.onNodeWithTag("phone-context-dialog").assertIsDisplayed()
		compose.onNodeWithTag("phone-context-activity").performScrollTo().assertIsOn()
		compose.onNodeWithText("Cancel").performClick()
		compose.runOnIdle {
			assertEquals(null, PhoneContextDraftStore(context).loadConfiguration().getOrThrow())
		}
		SensitiveDraftStore.clear(context)
	}

	@Test
	fun namedPlaceEditorRestoresRawInputAndExplicitCancelDiscardsOnlyItsDraft() {
		val context = ApplicationProvider.getApplicationContext<Context>()
		SensitiveDraftStore.clear(context)
		assertTrue(PhoneContextDraftStore(context).saveConfiguration(PhoneContextConfiguration()))
		val stored =
			PhonePlaceDraft(
				id = "11111111-1111-4111-8111-111111111111",
				isNew = true,
				nameInput = "Private home",
				latitudeInput = "37.",
				longitudeInput = "",
				radiusInput = "150",
				enabled = true,
			)
		assertTrue(PhonePlaceDraftStore(context).save(stored))
		assertTrue(PhoneAccessDraftSessionStore(context).activate(PhoneAccessDraftEditor.NAMED_PLACE))

		compose.setContent {
			ClaraTheme { PhoneContextAccessControl() }
		}

		compose.onNodeWithTag("phone-place-dialog").assertIsDisplayed()
		compose.onNodeWithTag("phone-place-name").assertTextContains("Private home")
		compose.onNodeWithTag("phone-place-latitude").assertTextContains("37.")
		compose.onNodeWithText("Cancel").performClick()
		compose.onNodeWithTag("phone-context-dialog").assertIsDisplayed()
		compose.runOnIdle {
			assertEquals(null, PhonePlaceDraftStore(context).load().getOrThrow())
			assertEquals(PhoneContextConfiguration(), PhoneContextDraftStore(context).loadConfiguration().getOrThrow())
			assertEquals(PhoneAccessDraftEditor.PHONE_CONTEXT, PhoneAccessDraftSessionStore(context).active().getOrThrow())
		}
		SensitiveDraftStore.clear(context)
	}

	@Test
	fun phoneContextManagerSurfacesARejectedConfiguration() {
		compose.setContent {
			ClaraTheme {
				PhoneContextDialog(
					state = phoneContextState(),
					actionError = "Phone context changes could not be saved. Try again.",
					availableBluetoothDevices = emptyList(),
					previewCurrent = { null },
					onSave = {},
					onEditPlace = {},
					onAddPlace = {},
					onRemovePlace = {},
					onDisable = {},
					onDelete = {},
					onRetry = {},
					onDismiss = {},
				)
			}
		}

		compose.onNodeWithText("Phone context changes could not be saved. Try again.").assertIsDisplayed()
	}

	@Test
	fun phoneContextPreviewIsClearlyNonPersisting() {
		compose.setContent {
			ClaraTheme {
				PhoneContextDialog(
					state =
						phoneContextState(
							configuration = PhoneContextConfiguration(locationMode = PhoneLocationMode.ON_DEMAND),
						),
					availableBluetoothDevices = emptyList(),
					previewCurrent = {
						PhoneLocationPreview(37.98, 23.72, 1_000.0, 100, PhoneLocationPrecision.APPROXIMATE)
					},
					onSave = {},
					onEditPlace = {},
					onAddPlace = {},
					onRemovePlace = {},
					onDisable = {},
					onDelete = {},
					onRetry = {},
					onDismiss = {},
				)
			}
		}

		compose.onNodeWithText("Preview current location").performScrollTo().performClick()
		compose.waitForIdle()
		compose.onNodeWithText("not saved", substring = true).performScrollTo().assertIsDisplayed()
	}

	@Test
	fun phoneContextManagerExposesPlacesFailuresDisableAndDeletion() {
		val actions = mutableListOf<String>()
		val place = PhonePlace("11111111-1111-4111-8111-111111111111", "Home", 37.98, 23.72, 150.0, true)
		compose.setContent {
			ClaraTheme {
				PhoneContextDialog(
					state =
						phoneContextState(
							configuration = PhoneContextConfiguration(locationMode = PhoneLocationMode.ON_DEMAND),
							places = listOf(place),
							retained = 4,
							pending = 2,
							failed = 1,
						),
					availableBluetoothDevices = emptyList(),
					previewCurrent = { null },
					onSave = {},
					onEditPlace = { actions += "edit:${it.id}" },
					onAddPlace = { actions += "add" },
					onRemovePlace = { actions += "remove:${it.id}" },
					onDisable = { actions += "disable" },
					onDelete = { actions += "delete" },
					onRetry = { actions += "retry" },
					onDismiss = {},
				)
			}
		}

		compose.onNodeWithTag("phone-context-dialog").performScrollToNode(hasText("Home"))
		compose.onNodeWithText("Home").assertIsDisplayed()
		compose.onNodeWithText("Edit").performClick()
		compose.onNodeWithText("Remove").performClick()
		compose.onNodeWithText("Add place").performScrollTo().performClick()
		compose.onNodeWithText("4 retained · 2 queued · 1 failed", substring = true).performScrollTo().assertIsDisplayed()
		compose.onNodeWithText("Retry failed changes").performScrollTo().performClick()
		compose.onNodeWithText("Turn off").performScrollTo().performClick()
		compose.onNodeWithText("Delete collected data").performScrollTo().performClick()
		compose.runOnIdle {
			assertEquals(
				listOf("edit:${place.id}", "remove:${place.id}", "add", "retry", "disable", "delete"),
				actions,
			)
		}
	}

	@Test
	fun phoneContextManagerShowsCollectionFailuresWithoutASeparateDashboard() {
		compose.setContent {
			ClaraTheme {
				PhoneContextDialog(
					state = phoneContextState(error = "Android could not determine the current location."),
					availableBluetoothDevices = emptyList(),
					previewCurrent = { null },
					onSave = {},
					onEditPlace = {},
					onAddPlace = {},
					onRemovePlace = {},
					onDisable = {},
					onDelete = {},
					onRetry = {},
					onDismiss = {},
				)
			}
		}

		compose.onNodeWithText("Android could not determine the current location.").assertIsDisplayed()
	}

	@Test
	fun backgroundPermissionPrimerStatesCadenceAndNoPermanentConnection() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				PhoneContextPermissionPrimer(
					step = PhoneContextPermissionStep.BACKGROUND_LOCATION,
					sampleIntervalMinutes = 60,
					onContinue = { actions += "continue" },
					onDismiss = {},
				)
			}
		}

		compose.onNodeWithText("samples no more often than every 60 minutes", substring = true).assertIsDisplayed()
		compose.onNodeWithText("it does not keep Clara connected", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Open Android settings").performClick()
		compose.runOnIdle { assertEquals(listOf("continue"), actions) }
	}

	@Test
	fun phoneContextDeletionRequiresAnExplicitScope() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				PhoneContextDeleteScopeDialog(
					onChoose = { actions += "scope:$it" },
					onDismiss = {},
				)
			}
		}

		compose.onNodeWithText("Location and place events").performClick()
		compose.runOnIdle { assertEquals(listOf("scope:location"), actions) }
	}

	@Test
	fun phoneContextDeletionExplainsTheExternalDataBoundary() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				PhoneContextDeleteConfirmation(
					scope = "location",
					error = "The phone context change could not be queued.",
					onConfirm = { actions += "delete" },
					onDismiss = {},
				)
			}
		}
		compose.onNodeWithText("does not change Android location history", substring = true).assertIsDisplayed()
		compose.onNodeWithText("The phone context change could not be queued.").assertIsDisplayed()
		compose.onNodeWithText("Delete").performClick()
		compose.runOnIdle { assertEquals(listOf("delete"), actions) }
	}

	@Test
	fun phonePlaceEditorKeepsARejectedPlaceVisible() {
		compose.setContent {
			ClaraTheme {
				PhonePlaceDialog(
					place = null,
					precision = PhoneLocationPrecision.APPROXIMATE,
					actionError = "The phone context change could not be queued.",
					previewCurrent = { null },
					onSave = {},
					onDismiss = {},
				)
			}
		}

		compose.onNodeWithText("Add named place").assertIsDisplayed()
		compose.onNodeWithText("The phone context change could not be queued.").assertIsDisplayed()
	}

	@Test
	fun phonePlaceEditorDoesNotPresentInputThatCouldNotBeDrafted() {
		var saved: PhonePlace? = null
		val original =
			PhonePlaceDraft(
				id = "11111111-1111-4111-8111-111111111111",
				isNew = true,
				nameInput = "Home",
				latitudeInput = "37.98",
				longitudeInput = "23.72",
				radiusInput = "150",
				enabled = true,
			)
		compose.setContent {
			ClaraTheme {
				PhonePlaceDialog(
					initialDraft = original,
					precision = PhoneLocationPrecision.APPROXIMATE,
					previewCurrent = { null },
					onDraft = { false },
					onSave = { saved = it },
					onDismiss = {},
				)
			}
		}

		compose.onNodeWithTag("phone-place-name").performTextReplacement("Office")
		compose.onNodeWithText("Save").performClick()
		compose.runOnIdle { assertEquals("Home", saved?.name) }
	}

	@Test
	fun deviceControlPrimerExplainsScopeVisibilityAndSecurityBoundaries() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				DeviceControlPrimer(
					error = "Device-control consent could not be saved locally. Try again.",
					onContinue = { actions += "continue" },
					onDismiss = {},
				)
			}
		}
		compose.onNodeWithText("You choose the apps", substring = true).assertIsDisplayed()
		compose.onNodeWithText("stays visibly active", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Password fields", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Allow restricted settings", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Device-control consent could not be saved locally. Try again.").assertIsDisplayed()
		compose.onNodeWithText("Continue to Android").performClick()
		compose.runOnIdle { assertEquals(listOf("continue"), actions) }
	}

	@Test
	fun deviceControlManagerSurfacesARejectedAllowlistChange() {
		compose.setContent {
			ClaraTheme {
				DeviceControlDialog(
					state = accessibilityState(service = true, consented = true),
					apps = emptyList(),
					auditEvents = 0,
					actionError = "The app allowlist could not be saved locally. Try again.",
					onSetAllowed = { _, _ -> },
					onOpenAndroidSettings = {},
					onOpenAppSettings = {},
					onDisable = {},
					onDelete = {},
					onDismiss = {},
				)
			}
		}

		compose.onNodeWithText("The app allowlist could not be saved locally. Try again.").assertIsDisplayed()
	}

	@Test
	fun deviceControlManagerFiltersAppsAndRequiresProtectedAppConfirmationUpstream() {
		val actions = mutableListOf<String>()
		val ordinary = AccessibilityAppPolicy("com.example.notes", "Notes", allowed = true)
		val protected = AccessibilityAppPolicy("com.example.wallet", "Wallet", allowed = false, protectedReason = "Financial app")
		compose.setContent {
			ClaraTheme {
				DeviceControlDialog(
					state = accessibilityState(service = true, apps = setOf(ordinary.packageName)),
					apps = listOf(ordinary, protected),
					auditEvents = 7,
					onSetAllowed = { app, allowed -> actions += "${app.label}:$allowed" },
					onOpenAndroidSettings = { actions += "settings" },
					onOpenAppSettings = { actions += "app-settings" },
					onDisable = { actions += "disable" },
					onDelete = { actions += "delete" },
					onDismiss = {},
				)
			}
		}

		compose.onNodeWithText("7 audit events retained", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Financial app · extra confirmation required").assertIsDisplayed()
		compose.onNodeWithText("Search apps").performTextInput("wall")
		compose.onAllNodesWithText("Notes").assertCountEquals(0)
		compose.onNodeWithText("Wallet").performClick()
		compose.onNodeWithText("Turn off Clara device control").performScrollTo().performClick()
		compose.onNodeWithText("Delete device-control history").performScrollTo().performClick()
		compose.runOnIdle {
			assertEquals(listOf("Wallet:true", "disable", "delete"), actions)
		}
	}

	@Test
	fun deviceControlManagerExposesBothAndroidRecoveryHandoffsWhenServiceIsOff() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				DeviceControlDialog(
					state = accessibilityState(service = false, consented = true),
					apps = emptyList(),
					auditEvents = 0,
					onSetAllowed = { _, _ -> },
					onOpenAndroidSettings = { actions += "accessibility-settings" },
					onOpenAppSettings = { actions += "app-info" },
					onDisable = {},
					onDelete = {},
					onDismiss = {},
				)
			}
		}

		compose.onNodeWithText("Android's accessibility service is off. Clara cannot run workflows until it is enabled.").assertIsDisplayed()
		compose.onNodeWithText("Allow restricted settings", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Open Android accessibility settings").performClick()
		compose.onNodeWithText("Open Clara app info").performClick()
		compose.runOnIdle { assertEquals(listOf("accessibility-settings", "app-info"), actions) }
	}

	@Test
	fun deviceControlDisableConfirmationPreservesAuditAndRequiresExplicitAction() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				DeviceControlDisableConfirmation(
					error = "Device-control authority could not be saved locally. Try again.",
					onConfirm = { actions += "disable" },
					onDismiss = { actions += "keep" },
				)
			}
		}

		compose.onNodeWithText("Existing audit history remains", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Device-control authority could not be saved locally. Try again.").assertIsDisplayed()
		compose.onNodeWithText("Turn off").performClick()
		compose.runOnIdle { assertEquals(listOf("disable"), actions) }
	}

	@Test
	fun deviceControlHistoryDeletionNamesBothCopiesAndRequiresExplicitAction() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				DeviceControlDeleteConfirmation(
					auditEvents = 3,
					error = "Device-control history could not be queued for deletion. Try again.",
					onConfirm = { actions += "delete" },
					onDismiss = { actions += "cancel" },
				)
			}
		}

		compose.onNodeWithText("3 local audit events", substring = true).assertIsDisplayed()
		compose.onNodeWithText("asks Clara Core to delete its copy", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Device-control history could not be queued for deletion. Try again.").assertIsDisplayed()
		compose.onNodeWithText("Delete on phone and Clara").performClick()
		compose.runOnIdle { assertEquals(listOf("delete"), actions) }
	}

	@Test
	fun protectedAppConfirmationNamesTheRiskAndDoesNotWeakenWorkflowReview() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				ProtectedDeviceControlConfirmation(
					app = AccessibilityAppPolicy("com.example.wallet", "Wallet", false, "Financial app"),
					error = "The app allowlist could not be saved locally. Try again.",
					onConfirm = { actions += "allow" },
					onDismiss = {},
				)
			}
		}
		compose.onNodeWithText("Financial app", substring = true).assertIsDisplayed()
		compose.onNodeWithText("review for every workflow", substring = true).assertIsDisplayed()
		compose.onNodeWithText("The app allowlist could not be saved locally. Try again.").assertIsDisplayed()
		compose.onNodeWithText("Allow deliberately").performClick()
		compose.runOnIdle { assertEquals(listOf("allow"), actions) }
	}

	@Test
	fun deviceControlStatusDistinguishesAndroidGrantLocalConsentAndScope() {
		assertEquals("Off", deviceControlStatus(accessibilityState(service = false)))
		assertEquals(
			"Android service enabled; Clara control remains off",
			deviceControlStatus(accessibilityState(service = true)),
		)
		assertEquals(
			"Paused; Android accessibility service is off",
			deviceControlStatus(accessibilityState(service = false, consented = true)),
		)
		assertEquals(
			"On for 1 app",
			deviceControlStatus(accessibilityState(service = true, consented = true, apps = setOf("com.example.notes"))),
		)
	}

	@Test
	fun phoneAccessSurfaceExposesTheEffectiveDeviceControlScope() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				PhoneAccessPanel(
					state =
						AssistantAccessState(
							roleAvailable = false,
							roleHeld = false,
							microphoneGranted = true,
							accessibilityAccess = accessibilityState(true, true, setOf("com.example.notes")),
						),
					onRequestAssistant = {},
					onRequestMicrophone = {},
					onOpenAssistantSettings = {},
					onManageDeviceControl = { actions += "manage" },
					onAddQuickSettingsTile = {},
				)
			}
		}
		compose.onNodeWithText("On for 1 app").assertIsDisplayed()
		compose.onNodeWithText("Manage").performClick()
		compose.runOnIdle { assertEquals(listOf("manage"), actions) }
	}

	@Test
	fun healthStatusDistinguishesUnavailablePausedPartialAndActiveAuthority() {
		assertEquals("Health Connect is unavailable", phoneHealthStatus(healthState(PhoneHealthAvailability.UNAVAILABLE)))
		assertEquals("Off · Never collected", phoneHealthStatus(healthState()))
		assertEquals(
			"Paused · Android permissions are off",
			phoneHealthStatus(
				healthState(
					desired = PhoneHealthConfiguration(enabled = true, readTypes = setOf("steps")),
				),
			),
		)
		assertEquals(
			"Partial · 1 read · 0 write · not synced yet",
			phoneHealthStatus(
				healthState(
					desired = PhoneHealthConfiguration(enabled = true, readTypes = setOf("steps", "weight")),
					effective = PhoneHealthConfiguration(enabled = true, readTypes = setOf("steps")),
				),
			),
		)
		assertEquals(
			"Partial · 1 read · 0 write · not synced yet",
			phoneHealthStatus(
				healthState(
					desired = PhoneHealthConfiguration(enabled = true, readTypes = setOf("steps"), backgroundRead = true),
					effective = PhoneHealthConfiguration(enabled = true, readTypes = setOf("steps")),
				),
			),
		)
		assertEquals(
			"2 health changes need attention",
			phoneHealthStatus(healthState(failed = 2)),
		)
	}

	@Test
	fun healthPrimerExplainsExactScopeTorPreviewAndMedicalBoundary() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				PhoneHealthPrimer(onContinue = { actions += "choose" }, onDismiss = { actions += "cancel" })
			}
		}
		compose.onNodeWithText("Nothing is selected by default", substring = true).assertIsDisplayed()
		compose.onNodeWithText("paired Clara", substring = true).assertIsDisplayed()
		compose.onNodeWithText("not medical diagnosis", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Choose access").performClick()
		compose.runOnIdle { assertEquals(listOf("choose"), actions) }
	}

	@Test
	fun healthManagerProvidesGranularAndCategoryScopesPreviewSaveAndRecoveryActions() {
		val actions = mutableListOf<String>()
		var saved: PhoneHealthConfiguration? = null
		var previewed: PhoneHealthConfiguration? = null
		compose.setContent {
			ClaraTheme {
				PhoneHealthAccessDialog(
					state = healthState(historySupported = true, backgroundSupported = true),
					working = false,
					onSave = { saved = it },
					onPreview = { previewed = it },
					onRetry = { actions += "retry" },
					onOpenAndroid = { actions += "android" },
					onDisable = { actions += "disable" },
					onDelete = { actions += "delete" },
					onDismiss = { actions += "close" },
				)
			}
		}

		val settings = compose.onNodeWithTag("health-settings-list")
		settings.performScrollToNode(hasTestTag("health-read-steps"))
		compose.onNodeWithTag("health-read-steps").performClick()
		settings.performScrollToNode(hasTestTag("health-write-weight"))
		compose.onNodeWithTag("health-write-weight").performClick()
		settings.performScrollToNode(hasTestTag("health-read-all-reproductive"))
		compose.onNodeWithTag("health-read-all-reproductive").performClick()
		settings.performScrollToNode(hasText("Preview data"))
		compose.onNodeWithText("Preview data").performClick()
		compose.onNodeWithText("Android Health Connect permissions").performScrollTo().performClick()
		compose.onNodeWithText("Delete Clara health data").performScrollTo().performClick()
		compose.onNodeWithText("Save").performClick()

		compose.runOnIdle {
			val reproductive = PhoneHealthCatalog.records.filter { it.category == PhoneHealthCategory.REPRODUCTIVE }.map { it.id }.toSet()
			assertEquals(setOf("steps") + reproductive, previewed?.readTypes)
			assertEquals(setOf("weight"), previewed?.writeTypes)
			assertEquals(previewed, saved)
			assertEquals(listOf("android", "delete"), actions)
		}
	}

	@Test
	fun healthManagerDoesNotPresentAChangeThatCouldNotBeDrafted() {
		val original = PhoneHealthConfiguration(enabled = true, readTypes = setOf("steps"))
		val attempted = mutableListOf<PhoneHealthDraft>()
		var saved: PhoneHealthConfiguration? = null
		compose.setContent {
			ClaraTheme {
				PhoneHealthAccessDialog(
					state = healthState(desired = original),
					initialDraft = PhoneHealthDraft(original),
					working = false,
					onSave = { saved = it },
					onDraft = { attempted += it; false },
					onPreview = {},
					onRetry = {},
					onOpenAndroid = {},
					onDisable = {},
					onDelete = {},
					onDismiss = {},
				)
			}
		}

		compose.onNodeWithTag("health-settings-list").performScrollToNode(hasTestTag("health-write-weight"))
		compose.onNodeWithTag("health-write-weight").performClick()
		compose.onNodeWithText("Save").performClick()
		compose.runOnIdle {
			assertEquals(setOf("weight"), attempted.single().configuration.writeTypes)
			assertEquals(original, saved)
		}
	}

	@Test
	fun healthManagerRestoresAndCanDiscardAnEncryptedDraft() {
		val context = ApplicationProvider.getApplicationContext<Context>()
		SensitiveDraftStore.clear(context)
		PhoneHealthAccess.clear(context)
		val stored =
			PhoneHealthDraft(
				PhoneHealthConfiguration(enabled = true, readTypes = setOf("steps")),
				retentionInput = "",
			)
		assertTrue(PhoneHealthDraftStore(context).save(stored))
		assertTrue(PhoneAccessDraftSessionStore(context).activate(PhoneAccessDraftEditor.HEALTH_CONNECT))

		compose.setContent {
			ClaraTheme { PhoneHealthAccessControl() }
		}

		compose.waitUntil(timeoutMillis = 10_000) {
			compose.onAllNodes(hasTestTag("health-settings-list")).fetchSemanticsNodes().isNotEmpty()
		}
		compose.onNodeWithTag("health-settings-list").performScrollToNode(hasTestTag("health-read-steps"))
		compose.onNodeWithTag("health-read-steps").assertIsOn()
		compose.onNodeWithText("Cancel").performClick()
		compose.runOnIdle {
			assertEquals(null, PhoneHealthDraftStore(context).load().getOrThrow())
		}
		SensitiveDraftStore.clear(context)
		PhoneHealthAccess.clear(context)
	}

	@Test
	fun healthManagerSurfacesARejectedConfiguration() {
		compose.setContent {
			ClaraTheme {
				PhoneHealthAccessDialog(
					state = healthState(),
					working = false,
					actionError = "Health access could not be changed.",
					onSave = {},
					onPreview = {},
					onRetry = {},
					onOpenAndroid = {},
					onDisable = {},
					onDelete = {},
					onDismiss = {},
				)
			}
		}

		compose.onNodeWithText("Health access could not be changed.").assertIsDisplayed()
	}

	@Test
	fun rejectedHealthDisableRemainsExplicitAndRetryable() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				PhoneHealthDisableConfirmation(
					error = "Health Connect is unavailable on this device.",
					onConfirm = { actions += "retry" },
					onDismiss = {},
				)
			}
		}

		compose.onNodeWithText("Health Connect is unavailable on this device.").assertIsDisplayed()
		compose.onNodeWithText("Turn off Health Connect?").assertIsDisplayed()
		compose.onNodeWithText("Turn off").performClick()
		compose.runOnIdle { assertEquals(listOf("retry"), actions) }
	}

	@Test
	fun rejectedHealthDeletionKeepsItsExactScopeAndRetryPath() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				PhoneHealthDeleteConfirmation(
					all = false,
					error = "Health access could not be changed.",
					onConfirm = { actions += "retry" },
					onDismiss = {},
				)
			}
		}

		compose.onNodeWithText("Delete selected health data?").assertIsDisplayed()
		compose.onNodeWithText("for the selected categories", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Health access could not be changed.").assertIsDisplayed()
		compose.onNodeWithText("Delete").performClick()
		compose.runOnIdle { assertEquals(listOf("retry"), actions) }
	}

	@Test
	fun healthPreviewShowsRepresentativeValuesOriginAndPermissionProblems() {
		compose.setContent {
			ClaraTheme {
				PhoneHealthPreviewDialog(
					report =
						PhoneHealthPreviewReport(
							items =
								listOf(
									PhoneHealthPreviewItem(
										recordType = "steps",
										label = "Steps",
										dataOriginPackage = "com.example.watch",
										occurredAt = 1_800_000_000_000,
										endedAt = 1_800_000_060_000,
										values = buildJsonObject { put("count", 1234) },
									),
								),
							unavailableTypes = setOf("weight"),
							errors = mapOf("heart_rate" to "Android permission is no longer granted."),
						),
					onDismiss = {},
				)
			}
		}
		compose.onNodeWithText("Read permission is off").assertIsDisplayed()
		compose.onNodeWithText("Weight").assertIsDisplayed()
		compose.onNodeWithText("Some data could not be read").assertIsDisplayed()
		compose.onNodeWithText("Heart rate · Android permission is no longer granted.").assertIsDisplayed()
		compose.onNodeWithText("Count 1234").assertIsDisplayed()
		compose.onNodeWithText("com.example.watch", substring = true).assertIsDisplayed()
	}

	@Test
	fun healthDeletionIsExplicitlyScopedAndKeepsAndroidOriginals() {
		var selected: Set<String>? = emptySet()
		compose.setContent {
			ClaraTheme { PhoneHealthDeleteScopeDialog(onConfirm = { selected = it }, onDismiss = {}) }
		}
		compose.onNodeWithText("Access and Health Connect originals stay unchanged", substring = true).assertIsDisplayed()
		compose.onNodeWithTag("health-delete-vitals").performClick()
		compose.onNodeWithText("Continue").performClick()
		compose.runOnIdle {
			val expected = PhoneHealthCatalog.records.filter { it.category == PhoneHealthCategory.VITALS }.map { it.id }.toSet()
			assertEquals(expected, selected)
		}
	}

	@Test
	fun healthPermissionUsageDisclosureLinksBothControlSurfaces() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				HealthPermissionUsageScreen(
					onManageClara = { actions += "clara" },
					onManageAndroid = { actions += "android" },
				)
			}
		}
		compose.onNodeWithText("only to your paired Clara", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Manage in Clara").performClick()
		compose.onNodeWithText("Manage in Health Connect").performScrollTo().performClick()
		compose.runOnIdle { assertEquals(listOf("clara", "android"), actions) }
	}

	private fun deviceCalendar(
		id: String,
		name: String,
		writable: Boolean,
	) = DeviceCalendar(
		providerCalendarId = id,
		accountName = "account@example.com",
		accountType = "com.google",
		ownerAccount = "account@example.com",
		displayName = name,
		color = null,
		accessLevel = if (writable) 700 else 200,
		isPrimary = id == "10",
		timeZone = "Europe/Athens",
		writable = writable,
	)

	private fun contactState(
		read: Boolean,
		write: Boolean = read,
		consented: Boolean,
		enabled: Boolean,
		selected: List<PhoneContactSummary> = emptyList(),
		mode: PhoneContactCollectionMode = PhoneContactCollectionMode.SELECTED,
	) = PhoneContactAccessState(
		readGranted = read,
		writeGranted = write,
		consented = consented,
		enabled = enabled,
		mode = mode,
		fields = setOf(PhoneContactField.NAMES),
		retainedContacts = selected.size,
		pendingChanges = 0,
		failedChanges = 0,
		selectedContacts = selected,
	)

	private fun phoneContextState(
		configuration: PhoneContextConfiguration = PhoneContextConfiguration(),
		places: List<PhonePlace> = emptyList(),
		retained: Int = 0,
		pending: Int = 0,
		failed: Int = 0,
		error: String? = null,
	) = PhoneContextAccessState(
		consented = true,
		desired = configuration,
		effective = configuration,
		permissions = PhoneContextPermissions(true, true, true, true, true),
		places = places,
		retainedObservations = retained,
		pendingChanges = pending,
		failedChanges = failed,
		lastCollectedAt = null,
		lastSyncedAt = null,
		pausedReasons = emptyList(),
		error = error,
	)

	private fun accessibilityState(
		service: Boolean,
		consented: Boolean = false,
		apps: Set<String> = emptySet(),
	) = AccessibilityPolicyState(consented, service, revision = 1, allowedPackages = apps)

	private fun healthState(
		availability: PhoneHealthAvailability = PhoneHealthAvailability.AVAILABLE,
		desired: PhoneHealthConfiguration = PhoneHealthConfiguration(),
		effective: PhoneHealthConfiguration = PhoneHealthConfiguration(),
		failed: Int = 0,
		historySupported: Boolean = false,
		backgroundSupported: Boolean = false,
	) = PhoneHealthAccessState(
		availability = availability,
		desired = desired,
		effective = effective,
		typeGrants = PhoneHealthCatalog.records.associate { it.id to PhoneHealthTypeGrant(false, false) },
		backgroundReadSupported = backgroundSupported,
		historyReadSupported = historySupported,
		backgroundReadGranted = false,
		historyReadGranted = false,
		pendingChanges = 0,
		failedChanges = failed,
		lastCollectedAt = null,
		lastSyncedAt = null,
		error = null,
	)
}
