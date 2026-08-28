package clara.app.ui

import android.Manifest
import android.app.NotificationManager
import android.content.ContentValues
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioManager
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.provider.AlarmClock
import android.provider.ContactsContract
import android.provider.Settings
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import clara.app.system.device.PhoneDeviceCommands
import clara.app.system.device.PhoneCallExecutionResult
import clara.app.system.device.PhoneCallLauncher
import clara.app.system.device.destinationIntent
import clara.app.system.device.phoneDeviceCommandApprovalIntent
import clara.app.system.device.parsePhoneDeviceCommands
import clara.app.system.context.PhoneContextAccess
import clara.app.system.context.PhoneContextChangeResult
import clara.app.system.context.PhoneContextConfiguration
import clara.app.system.context.PhoneContextPermissions
import clara.app.system.context.PhoneLocationMode
import clara.app.system.notifications.ClaraNotifications
import clara.app.system.notifications.NotificationVisibility
import clara.app.system.sync.MirrorDb
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.math.roundToInt

@RunWith(AndroidJUnit4::class)
class PhoneDeviceCommandLifecycleInstrumentedTest {
	private val target: Context = ApplicationProvider.getApplicationContext()
	private val instrumentation = InstrumentationRegistry.getInstrumentation()

	@Before
	fun prepare() {
		shell("pm grant ${target.packageName} android.permission.POST_NOTIFICATIONS")
		shell("pm grant ${target.packageName} android.permission.CALL_PHONE")
		instrumentation.uiAutomation.adoptShellPermissionIdentity(Manifest.permission.READ_CONTACTS)
		ClaraNotifications.visibility = NotificationVisibility()
		clearState()
	}

	@After
	fun clean() {
		clearState()
		ClaraNotifications.visibility = NotificationVisibility()
		instrumentation.uiAutomation.dropShellPermissionIdentity()
	}

	@Test
	fun messageAndCallIntentsContainOnlyValidatedStandardHandoffs() {
		val message = parsePhoneDeviceCommands(listOf(messageRow(MESSAGE_ID).toString())).single()
		val messageIntent = destinationIntent(message)
		assertEquals(Intent.ACTION_SENDTO, messageIntent.action)
		assertEquals("smsto", messageIntent.data?.scheme)
		assertEquals("+306900000000", messageIntent.data?.schemeSpecificPart)
		assertEquals("Dinner at eight?", messageIntent.getStringExtra("sms_body"))
		assertEquals(null, messageIntent.component)

		val call = parsePhoneDeviceCommands(listOf(callRow(CALL_ID).toString())).single()
		val callIntent = destinationIntent(call)
		assertEquals(Intent.ACTION_DIAL, callIntent.action)
		assertEquals("tel", callIntent.data?.scheme)
		assertEquals("+306900000000", callIntent.data?.schemeSpecificPart)
		assertEquals(null, callIntent.component)

		val place = parsePhoneDeviceCommands(listOf(callRow(CALL_PLACE_ID, mode = "place").toString())).single()
		val placeIntent = destinationIntent(place)
		assertEquals(Intent.ACTION_CALL, placeIntent.action)
		assertEquals("tel", placeIntent.data?.scheme)
		assertEquals("+306900000000", placeIntent.data?.schemeSpecificPart)
		assertEquals(null, placeIntent.component)
		assertEquals(
			clara.app.system.device.DeviceCommandActivity::class.java.name,
			phoneDeviceCommandApprovalIntent(target, call).component?.className,
		)
		assertEquals(
			"clara.app.ui.calling.CallReviewActivity",
			phoneDeviceCommandApprovalIntent(target, place).component?.className,
		)
	}

	@Test
	fun directCallExecutesOnlyTheExactBiometricallyReviewedCommand() {
		MirrorDb(target).use { db ->
			db.replaceRows("deviceCommands", mapOf("deviceCommands:$CALL_PLACE_ID" to callRow(CALL_PLACE_ID, mode = "place").toString()))
			assertTrue(PhoneDeviceCommands.reconcile(target, db) >= 1)
		}
		val envelope = MirrorDb(target).use { checkNotNull(PhoneDeviceCommands.envelope(it, CALL_PLACE_ID)) }
		var launched: Intent? = null
		val deniedContext =
			object : ContextWrapper(target) {
				override fun getApplicationContext(): Context = this

				override fun checkPermission(
					permission: String,
					pid: Int,
					uid: Int,
				): Int = PackageManager.PERMISSION_DENIED
			}
		assertEquals(
			PhoneCallExecutionResult.PermissionRequired,
			PhoneDeviceCommands.executeReviewedCall(
				deniedContext,
				CALL_PLACE_ID,
				envelope.fingerprint,
				launcher = PhoneCallLauncher { launched = it },
			),
		)
		assertEquals(null, launched)
		assertFalse(resultExists(CALL_PLACE_ID))

		val stale =
			PhoneDeviceCommands.executeReviewedCall(
				target,
				CALL_PLACE_ID,
				"0".repeat(64),
				launcher = PhoneCallLauncher { launched = it },
			)
		assertTrue(stale is PhoneCallExecutionResult.Blocked)
		assertEquals(null, launched)
		assertFalse(resultExists(CALL_PLACE_ID))
		MirrorDb(target).use { assertEquals("awaiting", it.phoneDeviceCommandDeliveries().getValue(CALL_PLACE_ID).status) }

		val result =
			PhoneDeviceCommands.executeReviewedCall(
				target,
				CALL_PLACE_ID,
				envelope.fingerprint,
				launcher = PhoneCallLauncher { launched = it },
			)
		assertEquals(PhoneCallExecutionResult.Executed, result)
		assertEquals(Intent.ACTION_CALL, launched?.action)
		assertEquals("tel", launched?.data?.scheme)
		assertEquals("+306900000000", launched?.data?.schemeSpecificPart)
		waitForResult(CALL_PLACE_ID, "executed")
		assertEquals("Call placed through Android.", resultMessage(CALL_PLACE_ID))
	}

	@Test
	fun navigationIntentUsesAValidatedGenericGeoHandoff() {
		val navigation = parsePhoneDeviceCommands(listOf(navigationRow(NAVIGATION_ID).toString())).single()
		val intent = destinationIntent(navigation)

		assertEquals(Intent.ACTION_VIEW, intent.action)
		assertEquals("geo", intent.data?.scheme)
		assertEquals("37.9838,23.7275", intent.data?.schemeSpecificPart?.substringBefore('?'))
		assertEquals(
			"37.9838,23.7275(Athens centre)",
			Uri.decode(intent.data?.toString()?.substringAfter("?q=")),
		)
		assertTrue(Intent.CATEGORY_BROWSABLE in intent.categories.orEmpty())
		assertEquals(null, intent.component)
		assertEquals(null, intent.`package`)
	}

	@Test
	fun clockIntentsContainOnlyValidatedStandardAlarmClockExtras() {
		val alarm = parsePhoneDeviceCommands(listOf(alarmRow(ALARM_ID).toString())).single()
		val alarmIntent = destinationIntent(alarm)
		assertEquals(AlarmClock.ACTION_SET_ALARM, alarmIntent.action)
		assertEquals(7, alarmIntent.getIntExtra(AlarmClock.EXTRA_HOUR, -1))
		assertEquals(5, alarmIntent.getIntExtra(AlarmClock.EXTRA_MINUTES, -1))
		assertEquals("Morning medication", alarmIntent.getStringExtra(AlarmClock.EXTRA_MESSAGE))
		assertEquals(arrayListOf(2, 4, 6), alarmIntent.getIntegerArrayListExtra(AlarmClock.EXTRA_DAYS))
		assertTrue(alarmIntent.getBooleanExtra(AlarmClock.EXTRA_SKIP_UI, false))
		assertEquals(null, alarmIntent.component)
		assertEquals(null, alarmIntent.`package`)

		val timer = parsePhoneDeviceCommands(listOf(timerRow(TIMER_ID).toString())).single()
		val timerIntent = destinationIntent(timer)
		assertEquals(AlarmClock.ACTION_SET_TIMER, timerIntent.action)
		assertEquals(600, timerIntent.getIntExtra(AlarmClock.EXTRA_LENGTH, -1))
		assertEquals("Pasta", timerIntent.getStringExtra(AlarmClock.EXTRA_MESSAGE))
		assertTrue(timerIntent.getBooleanExtra(AlarmClock.EXTRA_SKIP_UI, false))
		assertEquals(null, timerIntent.component)
		assertEquals(null, timerIntent.`package`)
	}

	@Test
	fun publicDestinationIntentsUseOnlyValidatedStandardAndroidContracts() {
		val settings = destinationIntent(parsePhoneDeviceCommands(listOf(settingsRow(SETTINGS_ID).toString())).single())
		assertEquals(Settings.ACTION_APP_NOTIFICATION_SETTINGS, settings.action)
		assertEquals(target.packageName, settings.getStringExtra(Settings.EXTRA_APP_PACKAGE))
		assertEquals(null, settings.component)

		val link = parsePhoneDeviceCommands(listOf(linkRow(LINK_ID).toString())).single()
		val linkIntent = destinationIntent(link)
		assertEquals(Intent.ACTION_VIEW, linkIntent.action)
		assertEquals("https", linkIntent.data?.scheme)
		assertEquals("example.com", linkIntent.data?.host)
		assertTrue(Intent.CATEGORY_BROWSABLE in linkIntent.categories.orEmpty())
		assertEquals(null, linkIntent.component)

		val email = parsePhoneDeviceCommands(listOf(emailRow(EMAIL_ID).toString())).single()
		val draft = destinationIntent(email)
		assertEquals(Intent.ACTION_SENDTO, draft.action)
		assertEquals("mailto", draft.data?.scheme)
		assertEquals("ada@example.com", draft.data?.schemeSpecificPart)
		assertEquals(arrayOf("ada@example.com").toList(), draft.getStringArrayExtra(Intent.EXTRA_EMAIL)?.toList())
		assertEquals(arrayOf("charles@example.com").toList(), draft.getStringArrayExtra(Intent.EXTRA_CC)?.toList())
		assertEquals("Android notes", draft.getStringExtra(Intent.EXTRA_SUBJECT))
		assertEquals("Reviewed draft", draft.getStringExtra(Intent.EXTRA_TEXT))
		assertEquals(null, draft.component)

		val contact = parsePhoneDeviceCommands(listOf(contactOpenRow(CONTACT_OPEN_ID).toString())).single()
		val providerUri = Uri.parse("content://com.android.contacts/contacts/lookup/stable-key/42")
		val contactIntent = destinationIntent(contact, providerUri)
		assertEquals(Intent.ACTION_VIEW, contactIntent.action)
		assertEquals(providerUri, contactIntent.data)
		assertEquals(null, contactIntent.component)
	}

	@Test
	fun publicDestinationsExposeExactLocalReviewAndRemainInertWhenDenied() {
		val manager = target.getSystemService(NotificationManager::class.java)
		MirrorDb(target).use { db ->
			db.replaceRows(
				"deviceCommands",
				mapOf(
					"deviceCommands:$APP_ID" to appRow(APP_ID).toString(),
					"deviceCommands:$SETTINGS_ID" to settingsRow(SETTINGS_ID).toString(),
					"deviceCommands:$LINK_ID" to linkRow(LINK_ID).toString(),
					"deviceCommands:$EMAIL_ID" to emailRow(EMAIL_ID).toString(),
					"deviceCommands:$CONTACT_OPEN_ID" to contactOpenRow(CONTACT_OPEN_ID).toString(),
				),
			)
			assertTrue(PhoneDeviceCommands.reconcile(target, db) >= 5)
		}
		val app = waitForNotification(manager, "clara:device-command:$APP_ID")
		val settings = waitForNotification(manager, "clara:device-command:$SETTINGS_ID")
		val link = waitForNotification(manager, "clara:device-command:$LINK_ID")
		val email = waitForNotification(manager, "clara:device-command:$EMAIL_ID")
		val contact = waitForNotification(manager, "clara:device-command:$CONTACT_OPEN_ID")
		assertEquals("Open application", app.notification.extras.getString("android.title"))
		assertEquals("clara.app", app.notification.extras.getString("android.text"))
		assertEquals("Open settings", settings.notification.extras.getString("android.title"))
		assertEquals("Application notifications", settings.notification.extras.getString("android.text"))
		assertEquals("Open link", link.notification.extras.getString("android.title"))
		assertEquals("https://example.com/notes", link.notification.extras.getString("android.text"))
		assertEquals("Compose email", email.notification.extras.getString("android.title"))
		assertEquals("Android notes", email.notification.extras.getString("android.text"))
		assertEquals("Open contact", contact.notification.extras.getString("android.title"))
		for (notification in listOf(app, settings, link, email, contact)) {
			notification.notification.actions.first().actionIntent.send()
		}
		for (id in listOf(APP_ID, SETTINGS_ID, LINK_ID, EMAIL_ID, CONTACT_OPEN_ID)) waitForResult(id, "denied")
	}

	@Test
	fun clipboardActionsUseDedicatedRedactedReviewNotificationsAndRemainInertWhenDenied() {
		val manager = target.getSystemService(NotificationManager::class.java)
		MirrorDb(target).use { db ->
			db.replaceRows(
				"deviceCommands",
				mapOf(
					"deviceCommands:$CLIPBOARD_READ_ID" to clipboardReadRow(CLIPBOARD_READ_ID).toString(),
					"deviceCommands:$CLIPBOARD_WRITE_ID" to clipboardWriteRow(CLIPBOARD_WRITE_ID).toString(),
				),
			)
			assertTrue(PhoneDeviceCommands.reconcile(target, db) >= 2)
		}
		val read = waitForNotification(manager, "clara:device-command:$CLIPBOARD_READ_ID")
		val write = waitForNotification(manager, "clara:device-command:$CLIPBOARD_WRITE_ID")
		assertEquals("Review clipboard", read.notification.extras.getString("android.title"))
		assertEquals("Current text clipboard", read.notification.extras.getString("android.text"))
		assertEquals("Copy to clipboard", write.notification.extras.getString("android.title"))
		assertEquals("Sensitive text · 22 characters", write.notification.extras.getString("android.text"))
		assertFalse(write.notification.extras.toString().contains("private clipboard text"))
		assertEquals("Clara needs confirmation", write.notification.publicVersion.extras.getString("android.title"))
		read.notification.actions.first().actionIntent.send()
		write.notification.actions.first().actionIntent.send()
		waitForResult(CLIPBOARD_READ_ID, "denied")
		waitForResult(CLIPBOARD_WRITE_ID, "denied")
	}

	@Test
	fun confirmedApplicationDestinationLaunchesOnlyTheExactInstalledPackage() {
		MirrorDb(target).use { db ->
			db.replaceRows("deviceCommands", mapOf("deviceCommands:$APP_ID" to appRow(APP_ID).toString()))
			PhoneDeviceCommands.reconcile(target, db)
		}
		val manager = target.getSystemService(NotificationManager::class.java)
		waitForNotification(manager, "clara:device-command:$APP_ID")
			.notification.actions.last().actionIntent.send()
		waitForResult(APP_ID, "executed")
		assertEquals("Application opened", resultMessage(APP_ID))
	}

	@Test
	fun clockActionsExposeExactLocalReviewAndRemainInertWhenDenied() {
		val manager = target.getSystemService(NotificationManager::class.java)
		MirrorDb(target).use { db ->
			db.replaceRows(
				"deviceCommands",
				mapOf(
					"deviceCommands:$ALARM_ID" to alarmRow(ALARM_ID).toString(),
					"deviceCommands:$TIMER_ID" to timerRow(TIMER_ID).toString(),
				),
			)
			assertTrue(PhoneDeviceCommands.reconcile(target, db) >= 2)
		}
		val alarm = waitForNotification(manager, "clara:device-command:$ALARM_ID")
		val timer = waitForNotification(manager, "clara:device-command:$TIMER_ID")
		assertEquals("Set alarm", alarm.notification.extras.getString("android.title"))
		assertEquals("07:05 · Mon, Wed, Fri", alarm.notification.extras.getString("android.text"))
		assertEquals("Start timer", timer.notification.extras.getString("android.title"))
		assertEquals("10 min", timer.notification.extras.getString("android.text"))
		alarm.notification.actions.first().actionIntent.send()
		timer.notification.actions.first().actionIntent.send()
		waitForResult(ALARM_ID, "denied")
		waitForResult(TIMER_ID, "denied")
	}

	@Test
	fun directDeviceActionsExposeExactLocalReviewAndRemainInertWhenDenied() {
		val manager = target.getSystemService(NotificationManager::class.java)
		MirrorDb(target).use { db ->
			db.replaceRows(
				"deviceCommands",
				mapOf(
					"deviceCommands:$FLASHLIGHT_ID" to flashlightRow(FLASHLIGHT_ID).toString(),
					"deviceCommands:$VOLUME_ID" to volumeRow(VOLUME_ID).toString(),
					"deviceCommands:$MEDIA_ID" to mediaRow(MEDIA_ID).toString(),
					"deviceCommands:$DND_ID" to dndRow(DND_ID).toString(),
				),
			)
			assertTrue(PhoneDeviceCommands.reconcile(target, db) >= 4)
		}
		val flashlight = waitForNotification(manager, "clara:device-command:$FLASHLIGHT_ID")
		val volume = waitForNotification(manager, "clara:device-command:$VOLUME_ID")
		val media = waitForNotification(manager, "clara:device-command:$MEDIA_ID")
		val dnd = waitForNotification(manager, "clara:device-command:$DND_ID")
		assertEquals("Change flashlight", flashlight.notification.extras.getString("android.title"))
		assertEquals("Turn on", flashlight.notification.extras.getString("android.text"))
		assertEquals("Change volume", volume.notification.extras.getString("android.title"))
		assertEquals("Media · 35%", volume.notification.extras.getString("android.text"))
		assertEquals("Control media", media.notification.extras.getString("android.title"))
		assertEquals("Pause · com.example.player", media.notification.extras.getString("android.text"))
		assertEquals("Change Do Not Disturb", dnd.notification.extras.getString("android.title"))
		assertEquals("Alarms only", dnd.notification.extras.getString("android.text"))
		for (notification in listOf(flashlight, volume, media, dnd)) notification.notification.actions.first().actionIntent.send()
		waitForResult(FLASHLIGHT_ID, "denied")
		waitForResult(VOLUME_ID, "denied")
		waitForResult(MEDIA_ID, "denied")
		waitForResult(DND_ID, "denied")
	}

	@Test
	fun confirmedVolumeActionChangesOnlyTheRequestedAndroidStream() {
		val audio = target.getSystemService(AudioManager::class.java)
		val stream = AudioManager.STREAM_MUSIC
		val original = audio.getStreamVolume(stream)
		val minimum = audio.getStreamMinVolume(stream)
		val maximum = audio.getStreamMaxVolume(stream)
		val expected = minimum + ((maximum - minimum) * 0.35).roundToInt()
		try {
			MirrorDb(target).use { db ->
				db.replaceRows("deviceCommands", mapOf("deviceCommands:$VOLUME_ID" to volumeRow(VOLUME_ID).toString()))
				PhoneDeviceCommands.reconcile(target, db)
			}
			assertEquals(original, audio.getStreamVolume(stream))
			PhoneDeviceCommands.approve(target, VOLUME_ID)
			waitForResult(VOLUME_ID, "executed")
			assertEquals(expected, audio.getStreamVolume(stream))
		} finally {
			audio.setStreamVolume(stream, original, 0)
		}
	}

	@Test
	fun DoNotDisturbFailsClosedWithoutAndroidPolicyAccess() {
		val manager = target.getSystemService(NotificationManager::class.java)
		if (manager.isNotificationPolicyAccessGranted) {
			manager.setInterruptionFilter(NotificationManager.INTERRUPTION_FILTER_ALL)
		}
		setDoNotDisturbPolicyAccess(granted = false)
		MirrorDb(target).use { db ->
			db.replaceRows("deviceCommands", mapOf("deviceCommands:$DND_ID" to dndRow(DND_ID).toString()))
			PhoneDeviceCommands.reconcile(target, db)
		}
		PhoneDeviceCommands.approve(target, DND_ID)
		waitForResult(DND_ID, "failed")
		assertTrue(resultMessage(DND_ID)?.contains("Do Not Disturb access is off") == true)
	}

	@Test
	fun confirmedDoNotDisturbActionUsesAndroidsGrantedPolicyContract() {
		val manager = target.getSystemService(NotificationManager::class.java)
		setDoNotDisturbPolicyAccess(granted = true)
		try {
			manager.setInterruptionFilter(NotificationManager.INTERRUPTION_FILTER_ALL)
			MirrorDb(target).use { db ->
				db.replaceRows("deviceCommands", mapOf("deviceCommands:$DND_ID" to dndRow(DND_ID).toString()))
				PhoneDeviceCommands.reconcile(target, db)
			}
			PhoneDeviceCommands.approve(target, DND_ID)
			waitForResult(DND_ID, "executed")
			assertEquals(NotificationManager.INTERRUPTION_FILTER_ALARMS, manager.currentInterruptionFilter)
		} finally {
			if (manager.isNotificationPolicyAccessGranted) {
				manager.setInterruptionFilter(NotificationManager.INTERRUPTION_FILTER_ALL)
			}
			setDoNotDisturbPolicyAccess(granted = false)
		}
	}

	@Test
	fun confirmedMediaActionTargetsOnlyTheNamedActiveSession() {
		val listener = "${target.packageName}/clara.app.system.notifications.ClaraNotificationListenerService"
		val paused = CountDownLatch(1)
		val session = MediaSession(target, "Clara device-command acceptance")
		session.setCallback(
			object : MediaSession.Callback() {
				override fun onPause() {
					paused.countDown()
				}
			},
			Handler(Looper.getMainLooper()),
		)
		session.setPlaybackState(
			PlaybackState.Builder()
				.setState(PlaybackState.STATE_PLAYING, 0, 1f)
				.setActions(PlaybackState.ACTION_PAUSE)
				.build(),
		)
		session.isActive = true
		shell("cmd notification allow_listener $listener")
		try {
			MirrorDb(target).use { db ->
				db.replaceRows(
					"deviceCommands",
					mapOf("deviceCommands:$MEDIA_ID" to mediaRow(MEDIA_ID, target.packageName).toString()),
				)
				PhoneDeviceCommands.reconcile(target, db)
			}
			PhoneDeviceCommands.approve(target, MEDIA_ID)
			assertTrue("The exact active session did not receive pause", paused.await(3, TimeUnit.SECONDS))
			waitForResult(MEDIA_ID, "executed")
			assertTrue(resultMessage(MEDIA_ID)?.contains(target.packageName) == true)
		} finally {
			session.release()
			shell("cmd notification disallow_listener $listener")
		}
	}

	@Test
	fun contactIntentsUseAndroidsNativeReviewEditorWithOnlyValidatedDraftRows() {
		val create = parsePhoneDeviceCommands(listOf(contactCreateRow(CONTACT_CREATE_ID).toString())).single()
		val createIntent = destinationIntent(create)
		assertEquals(Intent.ACTION_INSERT, createIntent.action)
		assertEquals(null, createIntent.data)
		assertEquals(ContactsContract.Contacts.CONTENT_TYPE, createIntent.type)
		assertEquals("Ada Lovelace", createIntent.getStringExtra(ContactsContract.Intents.Insert.NAME))
		assertEquals(true, createIntent.getBooleanExtra(ContactsContract.Intents.Insert.FULL_MODE, false))
		val rows =
			checkNotNull(
				createIntent.getParcelableArrayListExtra(
					ContactsContract.Intents.Insert.DATA,
					ContentValues::class.java,
				),
			)
		assertTrue(
			rows.any {
				it.getAsString(ContactsContract.Data.MIMETYPE) == ContactsContract.CommonDataKinds.Phone.CONTENT_ITEM_TYPE &&
					it.getAsString(ContactsContract.CommonDataKinds.Phone.NUMBER) == "+44201234"
			},
		)
		assertTrue(
			rows.any {
				it.getAsString(ContactsContract.Data.MIMETYPE) == ContactsContract.CommonDataKinds.Event.CONTENT_ITEM_TYPE &&
					it.getAsString(ContactsContract.CommonDataKinds.Event.START_DATE) == "--12-10"
			},
		)

		val edit = parsePhoneDeviceCommands(listOf(contactEditRow(CONTACT_EDIT_ID).toString())).single()
		val lookup = Uri.parse("content://com.android.contacts/contacts/lookup/stable-key/42")
		val editIntent = destinationIntent(edit, lookup)
		assertEquals(Intent.ACTION_EDIT, editIntent.action)
		assertEquals(lookup, editIntent.data)
		assertFalse(editIntent.extras?.containsKey("contact_id") == true)
	}

	@Test
	fun contactEditWithoutItsEncryptedLocalProviderLinkFailsWithoutOpeningAnything() {
		MirrorDb(target).use { db ->
			db.replaceRows(
				"deviceCommands",
				mapOf("deviceCommands:$CONTACT_EDIT_ID" to contactEditRow(CONTACT_EDIT_ID).toString()),
			)
			assertTrue(PhoneDeviceCommands.reconcile(target, db) >= 1)
		}
		val manager = target.getSystemService(NotificationManager::class.java)
		val confirmation = waitForNotification(manager, "clara:device-command:$CONTACT_EDIT_ID")
		assertEquals("Edit contact", confirmation.notification.extras.getString("android.title"))
		confirmation.notification.actions.last().actionIntent.send()
		waitForResult(CONTACT_EDIT_ID, "failed")
		assertTrue(manager.activeNotifications.none { it.tag == "clara:device-command:$CONTACT_EDIT_ID" })
	}

	@Test
	fun contactCreationRequiresConfirmationAndNativeEditorSave() {
		val before = contactCount()
		MirrorDb(target).use { db ->
			db.replaceRows(
				"deviceCommands",
				mapOf("deviceCommands:$CONTACT_CREATE_ID" to contactCreateRow(CONTACT_CREATE_ID).toString()),
			)
			assertTrue(PhoneDeviceCommands.reconcile(target, db) >= 1)
		}
		val manager = target.getSystemService(NotificationManager::class.java)
		val confirmation = waitForNotification(manager, "clara:device-command:$CONTACT_CREATE_ID")
		assertEquals("Create contact", confirmation.notification.extras.getString("android.title"))
		assertEquals("Unlock to review a phone action", confirmation.notification.publicVersion.extras.getString("android.text"))
		confirmation.notification.actions.last().actionIntent.send()
		waitForResult(CONTACT_CREATE_ID, "executed")
		assertEquals(before, contactCount())
		shell("input keyevent KEYCODE_BACK")
	}

	@Test
	fun messageDenyAndApproveAreDurableExplicitDecisions() {
		val manager = target.getSystemService(NotificationManager::class.java)
		MirrorDb(target).use { db ->
			db.replaceRows("deviceCommands", mapOf("deviceCommands:$MESSAGE_ID" to messageRow(MESSAGE_ID).toString()))
			assertTrue(PhoneDeviceCommands.reconcile(target, db) >= 1)
		}
		val messageConfirmation = waitForNotification(manager, "clara:device-command:$MESSAGE_ID")
		assertEquals("Compose message", messageConfirmation.notification.extras.getString("android.title"))
		assertEquals(2, messageConfirmation.notification.actions.size)
		messageConfirmation.notification.actions.first().actionIntent.send()
		waitForResult(MESSAGE_ID, "denied")
		assertTrue(manager.activeNotifications.none { it.tag == "clara:device-command:$MESSAGE_ID" })

		MirrorDb(target).use { db ->
			db.replaceRows(
				"deviceCommands",
				mapOf("deviceCommands:$MESSAGE_APPROVE_ID" to messageRow(MESSAGE_APPROVE_ID).toString()),
			)
			assertTrue(PhoneDeviceCommands.reconcile(target, db) >= 1)
		}
		val approvedMessage = waitForNotification(manager, "clara:device-command:$MESSAGE_APPROVE_ID")
		approvedMessage.notification.actions.last().actionIntent.send()
		waitForResult(MESSAGE_APPROVE_ID, "executed")
		assertTrue(manager.activeNotifications.none { it.tag == "clara:device-command:$MESSAGE_APPROVE_ID" })
	}

	@Test
	fun expiryInterruptionAndMissingNotificationNeverReplayAnAction() {
		val manager = target.getSystemService(NotificationManager::class.java)
		val expiredId = "82bd357a-4db0-4269-b30f-ab455cba32c1"
		val interruptedId = "a8f0098e-6e46-40c7-badc-d528c0d9176d"
		MirrorDb(target).use { db ->
			db.replaceRows(
				"deviceCommands",
				mapOf(
					"deviceCommands:$expiredId" to callRow(expiredId, System.currentTimeMillis() - 1).toString(),
					"deviceCommands:$interruptedId" to callRow(interruptedId).toString(),
				),
			)
			val stale = System.currentTimeMillis() - 5 * 60_000 - 1
			db.markPhoneDeviceCommandAwaiting(interruptedId, 99_001, stale)
			assertTrue(db.claimPhoneDeviceCommand(interruptedId, stale))
			PhoneDeviceCommands.reconcile(target, db)
		}
		waitForResult(expiredId, "expired")
		waitForResult(interruptedId, "failed")

		val restoreId = "0edb6db4-b2ba-4be5-85ec-e35167147210"
		MirrorDb(target).use { db ->
			db.replaceRows("deviceCommands", mapOf("deviceCommands:$restoreId" to callRow(restoreId).toString()))
			PhoneDeviceCommands.reconcile(target, db)
		}
		val original = waitForNotification(manager, "clara:device-command:$restoreId")
		manager.cancel("clara:device-command:$restoreId", original.id)
		MirrorDb(target).use { db -> PhoneDeviceCommands.reconcile(target, db) }
		waitForNotification(manager, "clara:device-command:$restoreId")
		assertFalse(resultExists(restoreId))
	}

	@Test
	fun interruptedHealthWriteReturnsToBiometricReviewWithoutReportingAFalseFailure() {
		val healthId = "00000000-0000-4000-8000-000000000031"
		val stale = System.currentTimeMillis() - 5 * 60_000 - 1
		MirrorDb(target).use { db ->
			db.replaceRows("deviceCommands", mapOf("deviceCommands:$healthId" to healthRow(healthId).toString()))
			db.markPhoneDeviceCommandAwaiting(healthId, 99_031, stale)
			assertTrue(db.claimPhoneDeviceCommand(healthId, stale))
			PhoneDeviceCommands.reconcile(target, db)
			assertEquals("awaiting", db.phoneDeviceCommandDeliveries().getValue(healthId).status)
		}
		val notification =
			waitForNotification(
				target.getSystemService(NotificationManager::class.java),
				"clara:device-command:$healthId",
			)
		assertEquals("Review health record", notification.notification.extras.getString("android.title"))
		assertEquals("Weight", notification.notification.extras.getString("android.text"))
		assertFalse(resultExists(healthId))
	}

	@Test
	fun removedCoreCommandMakesAnOldConfirmationInert() {
		val manager = target.getSystemService(NotificationManager::class.java)
		val removedId = "7d68f9fd-df9b-4f74-826d-5d2ab5358bf5"
		MirrorDb(target).use { db ->
			db.replaceRows("deviceCommands", mapOf("deviceCommands:$removedId" to callRow(removedId).toString()))
			PhoneDeviceCommands.reconcile(target, db)
		}
		waitForNotification(manager, "clara:device-command:$removedId")
		MirrorDb(target).use { it.replaceRows("deviceCommands", emptyMap()) }
		PhoneDeviceCommands.approve(target, removedId)

		val deadline = System.currentTimeMillis() + 2_000
		while (manager.activeNotifications.any { it.tag == "clara:device-command:$removedId" } && System.currentTimeMillis() < deadline) {
			Thread.sleep(25)
		}
		assertTrue(manager.activeNotifications.none { it.tag == "clara:device-command:$removedId" })
		assertFalse(resultExists(removedId))
		assertTrue(MirrorDb(target).use { removedId !in it.phoneDeviceCommandDeliveries() })
	}

	@Test
	fun onDemandLocationWaitsBehindAVisibleForegroundHandoff() {
		val locationId = "2744daf1-35f1-418f-9647-15833465f563"
		val access =
			PhoneContextAccess(
				target,
				permissionState = { PhoneContextPermissions(true, false, false, false, false) },
				workReconciler = {},
			)
		assertEquals(
			PhoneContextChangeResult.QUEUED,
			access.configure(PhoneContextConfiguration(locationMode = PhoneLocationMode.ON_DEMAND)),
		)
		MirrorDb(target).use { db ->
			db.replaceRows("deviceCommands", mapOf("deviceCommands:$locationId" to locationRow(locationId).toString()))
			assertTrue(PhoneDeviceCommands.reconcile(target, db) >= 1)
		}

		val manager = target.getSystemService(NotificationManager::class.java)
		val request = waitForNotification(manager, "clara:device-command:$locationId")
		assertEquals("Share current location", request.notification.extras.getString("android.title"))
		assertTrue(request.notification.extras.getString("android.text")!!.contains("bounded approximate reading"))
		assertNotNull(request.notification.contentIntent)
		assertEquals(1, request.notification.actions.size)
		assertTrue(request.notification.flags and android.app.Notification.FLAG_ONGOING_EVENT != 0)
		assertFalse(resultExists(locationId))
		assertEquals(0, runBlocking { PhoneDeviceCommands.fulfillForegroundLocationRequests(target) })
		waitForNotification(manager, "clara:device-command:$locationId")
		manager.cancel("clara:device-command:$locationId", request.id)
		MirrorDb(target).use { db -> PhoneDeviceCommands.reconcile(target, db) }
		waitForNotification(manager, "clara:device-command:$locationId")
	}

	@Test
	fun foregroundLocationConsumptionIsImpossibleWhileTheAppIsHidden() {
		val locationId = "33e8b52e-221d-4e14-9c73-11e669eb3f0c"
		MirrorDb(target).use { db ->
			db.replaceRows("deviceCommands", mapOf("deviceCommands:$locationId" to locationRow(locationId).toString()))
			db.markPhoneDeviceCommandAwaiting(locationId, 0)
		}

		assertEquals(0, runBlocking { PhoneDeviceCommands.fulfillForegroundLocationRequests(target) })
		assertFalse(resultExists(locationId))
		ClaraNotifications.visibility = NotificationVisibility(appVisible = true)
		assertEquals(1, runBlocking { PhoneDeviceCommands.fulfillForegroundLocationRequests(target) })
		assertTrue(resultExists(locationId, "failed"))
	}

	private fun messageRow(id: String) =
		buildJsonObject {
			put("id", id)
			put("kind", "message_compose")
			put("recipient", "+306900000000")
			put("body", "Dinner at eight?")
			put("created_at", System.currentTimeMillis())
			put("expires_at", System.currentTimeMillis() + 60_000)
		}

	private fun callRow(
		id: String,
		expiresAt: Long = System.currentTimeMillis() + 60_000,
		mode: String = "prepare",
	) = buildJsonObject {
		put("id", id)
		put("kind", if (mode == "place") "call_place" else "call_prepare")
		put("phone_number", "+306900000000")
		put("confirmation_policy", if (mode == "place") "biometric" else "always")
		put("created_at", System.currentTimeMillis())
		put("expires_at", expiresAt)
	}

	private fun contactCreateRow(id: String) =
		buildJsonObject {
			put("id", id)
			put("kind", "contact_create")
			put("display_name", "Ada Lovelace")
			put(
				"phones",
				buildJsonArray {
					add(
						buildJsonObject {
							put("value", "+44201234")
							put("label", "mobile")
						},
					)
				},
			)
			put("birthday", "--12-10")
			put("created_at", System.currentTimeMillis())
			put("expires_at", System.currentTimeMillis() + 60_000)
		}

	private fun contactEditRow(id: String) =
		buildJsonObject {
			put("id", id)
			put("kind", "contact_edit")
			put("contact_id", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
			put("emails", buildJsonArray { add(buildJsonObject { put("value", "ada@example.com") }) })
			put("created_at", System.currentTimeMillis())
			put("expires_at", System.currentTimeMillis() + 60_000)
		}

	private fun navigationRow(id: String) =
		buildJsonObject {
			put("id", id)
			put("kind", "navigation_prepare")
			put("latitude", 37.9838)
			put("longitude", 23.7275)
			put("label", "Athens centre")
			put("mode", "navigate")
			put("confirmation_policy", "always")
			put("created_at", System.currentTimeMillis())
			put("expires_at", System.currentTimeMillis() + 60_000)
		}

	private fun alarmRow(id: String) =
		buildJsonObject {
			put("id", id)
			put("kind", "alarm_set")
			put("hour", 7)
			put("minutes", 5)
			put("message", "Morning medication")
			put("days", buildJsonArray { listOf(2, 4, 6).forEach(::add) })
			put("confirmation_policy", "always")
			put("created_at", System.currentTimeMillis())
			put("expires_at", System.currentTimeMillis() + 60_000)
		}

	private fun timerRow(id: String) =
		buildJsonObject {
			put("id", id)
			put("kind", "timer_start")
			put("seconds", 600)
			put("message", "Pasta")
			put("confirmation_policy", "always")
			put("created_at", System.currentTimeMillis())
			put("expires_at", System.currentTimeMillis() + 60_000)
		}

	private fun flashlightRow(id: String) =
		buildJsonObject {
			put("id", id)
			put("kind", "flashlight_set")
			put("enabled", true)
			put("confirmation_policy", "always")
			put("created_at", System.currentTimeMillis())
			put("expires_at", System.currentTimeMillis() + 60_000)
		}

	private fun volumeRow(id: String) =
		buildJsonObject {
			put("id", id)
			put("kind", "volume_adjust")
			put("stream", "media")
			put("action", "set")
			put("level_percent", 35)
			put("confirmation_policy", "always")
			put("created_at", System.currentTimeMillis())
			put("expires_at", System.currentTimeMillis() + 60_000)
		}

	private fun mediaRow(
		id: String,
		packageName: String = "com.example.player",
	) =
		buildJsonObject {
			put("id", id)
			put("kind", "media_control")
			put("action", "pause")
			put("package_name", packageName)
			put("confirmation_policy", "always")
			put("created_at", System.currentTimeMillis())
			put("expires_at", System.currentTimeMillis() + 60_000)
		}

	private fun dndRow(id: String) =
		buildJsonObject {
			put("id", id)
			put("kind", "dnd_set")
			put("mode", "alarms_only")
			put("confirmation_policy", "always")
			put("created_at", System.currentTimeMillis())
			put("expires_at", System.currentTimeMillis() + 60_000)
		}

	private fun appRow(id: String) =
		buildJsonObject {
			put("id", id)
			put("kind", "app_open")
			put("package_name", target.packageName)
			put("confirmation_policy", "always")
			put("created_at", System.currentTimeMillis())
			put("expires_at", System.currentTimeMillis() + 60_000)
		}

	private fun settingsRow(id: String) =
		buildJsonObject {
			put("id", id)
			put("kind", "settings_open")
			put("page", "app_notifications")
			put("package_name", target.packageName)
			put("confirmation_policy", "always")
			put("created_at", System.currentTimeMillis())
			put("expires_at", System.currentTimeMillis() + 60_000)
		}

	private fun linkRow(id: String) =
		buildJsonObject {
			put("id", id)
			put("kind", "link_open")
			put("url", "https://example.com/notes")
			put("confirmation_policy", "always")
			put("created_at", System.currentTimeMillis())
			put("expires_at", System.currentTimeMillis() + 60_000)
		}

	private fun emailRow(id: String) =
		buildJsonObject {
			put("id", id)
			put("kind", "email_compose")
			put("to", buildJsonArray { add("ada@example.com") })
			put("cc", buildJsonArray { add("charles@example.com") })
			put("subject", "Android notes")
			put("body", "Reviewed draft")
			put("confirmation_policy", "always")
			put("created_at", System.currentTimeMillis())
			put("expires_at", System.currentTimeMillis() + 60_000)
		}

	private fun contactOpenRow(id: String) =
		buildJsonObject {
			put("id", id)
			put("kind", "contact_open")
			put("contact_id", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
			put("confirmation_policy", "always")
			put("created_at", System.currentTimeMillis())
			put("expires_at", System.currentTimeMillis() + 60_000)
		}

	private fun clipboardReadRow(id: String) =
		buildJsonObject {
			put("id", id)
			put("kind", "clipboard_read")
			put("confirmation_policy", "always")
			put("created_at", System.currentTimeMillis())
			put("expires_at", System.currentTimeMillis() + 60_000)
		}

	private fun clipboardWriteRow(id: String) =
		buildJsonObject {
			put("id", id)
			put("kind", "clipboard_write")
			put("text", "private clipboard text")
			put("sensitive", true)
			put("confirmation_policy", "always")
			put("created_at", System.currentTimeMillis())
			put("expires_at", System.currentTimeMillis() + 60_000)
		}

	private fun locationRow(id: String) =
		buildJsonObject {
			put("id", id)
			put("kind", "location_current")
			put("precision", "approximate")
			put("confirmation_policy", "preauthorized")
			put("created_at", System.currentTimeMillis())
			put("expires_at", System.currentTimeMillis() + 60_000)
		}

	private fun healthRow(id: String) =
		buildJsonObject {
			put("id", id)
			put("kind", "health_write")
			put("record_type", "weight")
			put("time", System.currentTimeMillis() - 1_000)
			put("values", buildJsonObject { put("kilograms", 74.3) })
			put("confirmation_policy", "biometric")
			put("created_at", System.currentTimeMillis())
			put("expires_at", System.currentTimeMillis() + 60_000)
		}

	private fun waitForResult(
		commandId: String,
		status: String,
	) {
		val deadline = System.currentTimeMillis() + 5_000
		do {
			if (resultExists(commandId, status)) return
			Thread.sleep(25)
		} while (System.currentTimeMillis() < deadline)
		throw AssertionError("No $status result for $commandId")
	}

	private fun setDoNotDisturbPolicyAccess(granted: Boolean) {
		val manager = target.getSystemService(NotificationManager::class.java)
		val operation = if (granted) "allow_dnd" else "disallow_dnd"
		shell("cmd notification $operation ${target.packageName}")
		val deadline = System.currentTimeMillis() + 2_000
		while (manager.isNotificationPolicyAccessGranted != granted && System.currentTimeMillis() < deadline) {
			Thread.sleep(25)
		}
		assertEquals("Do Not Disturb policy access did not become $granted", granted, manager.isNotificationPolicyAccessGranted)
	}

	private fun waitForNotification(
		manager: NotificationManager,
		tag: String,
	): android.service.notification.StatusBarNotification {
		val deadline = android.os.SystemClock.elapsedRealtime() + 5_000
		do {
			manager.activeNotifications.firstOrNull { it.tag == tag }?.let { return it }
			Thread.sleep(25)
		} while (android.os.SystemClock.elapsedRealtime() < deadline)
		throw AssertionError("Notification $tag was not posted")
	}

	private fun resultExists(
		commandId: String,
		status: String? = null,
	): Boolean =
		MirrorDb(target).use { db ->
			db.pendingOutbox(limit = 200).any { row ->
				if (row.op != "phone.device.command.result") return@any false
				val payload = row.payloadObject()
				payload["id"]?.jsonPrimitive?.content == commandId &&
					(status == null || payload["status"]?.jsonPrimitive?.content == status)
			}
		}

	private fun resultMessage(commandId: String): String? =
		MirrorDb(target).use { db ->
			db.pendingOutbox(limit = 200).firstNotNullOfOrNull { row ->
				if (row.op != "phone.device.command.result") return@firstNotNullOfOrNull null
				val payload = row.payloadObject()
				if (payload["id"]?.jsonPrimitive?.content == commandId) payload["message"]?.jsonPrimitive?.content else null
			}
		}

	private fun contactCount(): Int =
		target.contentResolver
			.query(ContactsContract.Contacts.CONTENT_URI, arrayOf(ContactsContract.Contacts._ID), null, null, null)
			?.use { it.count }
			?: 0

	private fun MirrorDb.OutboxItem.payloadObject() =
		kotlinx.serialization.json.Json.parseToJsonElement(payload).jsonObject

	private fun clearState() {
		target.getSystemService(NotificationManager::class.java).cancelAll()
		PhoneContextAccess.clear(target)
		MirrorDb(target).use { db ->
			db.writableDatabase.delete("mirror", "entity = ?", arrayOf("deviceCommands"))
			db.writableDatabase.delete("phone_device_command_delivery", null, null)
			db.writableDatabase.delete("outbox", "op = ?", arrayOf("phone.device.command.result"))
			db.writableDatabase.delete("outbox", "op LIKE ?", arrayOf("phone.context.%"))
		}
	}

	private fun shell(command: String): String =
		instrumentation.uiAutomation.executeShellCommand(command).use { descriptor ->
			java.io.FileInputStream(descriptor.fileDescriptor).bufferedReader().readText()
		}

	private companion object {
		const val MESSAGE_ID = "38a6bfa7-bd6c-4d44-9e96-94151e9b2e72"
		const val MESSAGE_APPROVE_ID = "40358011-c901-4a42-bdca-b9173f868415"
		const val CALL_ID = "41a43152-d07a-4e1b-b30f-4e378535a12e"
		const val CALL_PLACE_ID = "41a43152-d07a-4e1b-b30f-4e378535a12f"
		const val CONTACT_CREATE_ID = "82bd357a-4db0-4269-b30f-ab455cba32c1"
		const val CONTACT_EDIT_ID = "0edb6db4-b2ba-4be5-85ec-e35167147210"
		const val NAVIGATION_ID = "9fd2f986-0c4d-4fb5-82ea-40e4a6ae9674"
		const val ALARM_ID = "00000000-0000-4000-8000-000000000041"
		const val TIMER_ID = "00000000-0000-4000-8000-000000000042"
		const val FLASHLIGHT_ID = "00000000-0000-4000-8000-000000000051"
		const val VOLUME_ID = "00000000-0000-4000-8000-000000000052"
		const val MEDIA_ID = "00000000-0000-4000-8000-000000000053"
		const val DND_ID = "00000000-0000-4000-8000-000000000054"
		const val APP_ID = "00000000-0000-4000-8000-000000000061"
		const val SETTINGS_ID = "00000000-0000-4000-8000-000000000062"
		const val LINK_ID = "00000000-0000-4000-8000-000000000063"
		const val EMAIL_ID = "00000000-0000-4000-8000-000000000064"
		const val CONTACT_OPEN_ID = "00000000-0000-4000-8000-000000000065"
		const val CLIPBOARD_READ_ID = "00000000-0000-4000-8000-000000000083"
		const val CLIPBOARD_WRITE_ID = "00000000-0000-4000-8000-000000000084"
	}
}
