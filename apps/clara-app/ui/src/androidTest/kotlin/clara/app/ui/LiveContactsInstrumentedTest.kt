package clara.app.ui

import android.Manifest
import android.app.NotificationManager
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.ContactsContract
import android.util.Base64
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import clara.app.system.contacts.PhoneContactAccess
import clara.app.system.contacts.PhoneContactCollectionMode
import clara.app.system.contacts.PhoneContactField
import clara.app.system.contacts.PhoneContactSyncResult
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.service.DataSyncService
import clara.app.system.sync.MirrorDb
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test

/** Production Contacts acceptance; scripts/test-live-contacts.sh owns pairing and Core verification. */
class LiveContactsInstrumentedTest {
	@get:Rule
	val compose = createEmptyComposeRule()

	private val context
		get() = ApplicationProvider.getApplicationContext<Context>()
	private val instrumentation
		get() = InstrumentationRegistry.getInstrumentation()

	@Test
	fun synchronizesScopedContactAndRequiresNativeReviewForCoreWrite() {
		val arguments = InstrumentationRegistry.getArguments()
		val encoded = arguments.getString(ARG_PAIRING_PAYLOAD)
		val sentinelEncoded = arguments.getString(ARG_SENTINEL)
		assumeTrue("Run through scripts/test-live-contacts.sh", !encoded.isNullOrBlank() && !sentinelEncoded.isNullOrBlank())
		val payload = String(Base64.decode(requireNotNull(encoded), Base64.DEFAULT), Charsets.UTF_8)
		val displayName = String(Base64.decode(requireNotNull(sentinelEncoded), Base64.DEFAULT), Charsets.UTF_8)
		val expectedRoute = arguments.getString(ARG_CONNECTION_ROUTE) ?: "CLOUDFLARE"
		instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.READ_CONTACTS)
		instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)
		assertEquals(PackageManager.PERMISSION_DENIED, context.checkSelfPermission(Manifest.permission.WRITE_CONTACTS))

		val rawContactId = createProviderContact(displayName)
		try {
			val intent = Intent(Intent.ACTION_VIEW, Uri.parse(payload), context, MainActivity::class.java)
			ActivityScenario.launch<MainActivity>(intent).use {
				compose.waitUntil(timeoutMillis = PAIRING_TIMEOUT_MS) {
					val state = DataSyncService.connectionState.value
					state.connected && state.route == expectedRoute
				}
				val access = PhoneContactAccess(context)
				assertEquals(
					PhoneContactSyncResult.QUEUED,
					access.configure(PhoneContactCollectionMode.ALL, PhoneContactField.entries.toSet()),
				)
				awaitContactWrites()
				assertTrue("Contact collection was not acknowledged by Core", access.state().lastSyncedAt != null)
				assertTrue("The disposable provider contact was not retained locally", access.state().retainedContacts >= 1)

				val beforeReview = contactCount()
				val notification = awaitContactCommandNotification()
				assertEquals("Create contact", notification.notification.extras.getString("android.title"))
				assertEquals("Android Contacts", notification.notification.extras.getString("android.subText"))
				assertEquals("Unlock to review a phone action", notification.notification.publicVersion.extras.getString("android.text"))
				notification.notification.actions.last().actionIntent.send()
				awaitContactCommandResult()
				assertEquals("Opening the native review editor silently wrote a contact", beforeReview, contactCount())
				instrumentation.uiAutomation.executeShellCommand("input keyevent KEYCODE_BACK").close()
			}
		} finally {
			DataSyncService.setKeepLiveInBackground(context, false)
			DataSyncService.stopLive(context)
			compose.waitUntil(timeoutMillis = 5_000) { DataSyncService.INSTANCE == null }
			ClaraBackgroundSync.cancel(context)
			deleteProviderContact(rawContactId)
		}
	}

	private fun awaitContactWrites() {
		compose.waitUntil(timeoutMillis = WRITE_TIMEOUT_MS) {
			val service = DataSyncService.INSTANCE ?: return@waitUntil false
			val pending = service.db.pendingOutbox(limit = 200, now = Long.MAX_VALUE)
			pending.none { it.op.startsWith("phone.contact.") } &&
				service.db.failedOutbox().none { it.op.startsWith("phone.contact.") }
		}
	}

	private fun awaitContactCommandNotification(): android.service.notification.StatusBarNotification {
		val manager = context.getSystemService(NotificationManager::class.java)
		var result: android.service.notification.StatusBarNotification? = null
		compose.waitUntil(timeoutMillis = COMMAND_TIMEOUT_MS) {
			result = manager.activeNotifications.firstOrNull { notification ->
				notification.tag?.startsWith("clara:device-command:") == true &&
					notification.notification.extras.getString("android.title") == "Create contact"
			}
			result != null
		}
		return checkNotNull(result)
	}

	private fun awaitContactCommandResult() {
		compose.waitUntil(timeoutMillis = WRITE_TIMEOUT_MS) {
			val service = DataSyncService.INSTANCE ?: return@waitUntil false
			service.db.pendingOutbox(limit = 200, now = Long.MAX_VALUE).any { item ->
				if (item.op != "phone.device.command.result") return@any false
				val body = Json.parseToJsonElement(item.payload).jsonObject
				body["status"]?.jsonPrimitive?.content == "executed" &&
					body["message"]?.jsonPrimitive?.content == "Android Contacts editor opened; saving remains under user control"
			}
		}
		DataSyncService.INSTANCE?.nudgeWrites()
		compose.waitUntil(timeoutMillis = WRITE_TIMEOUT_MS) {
			val service = DataSyncService.INSTANCE ?: return@waitUntil false
			service.db.pendingOutbox(limit = 200, now = Long.MAX_VALUE).none { it.op == "phone.device.command.result" }
		}
	}

	private fun createProviderContact(displayName: String): Long {
		instrumentation.uiAutomation.adoptShellPermissionIdentity(Manifest.permission.WRITE_CONTACTS)
		return try {
			val raw =
				checkNotNull(
					context.contentResolver.insert(
						ContactsContract.RawContacts.CONTENT_URI,
						ContentValues().apply {
							putNull(ContactsContract.RawContacts.ACCOUNT_NAME)
							putNull(ContactsContract.RawContacts.ACCOUNT_TYPE)
						},
					),
				) { "Could not create the disposable provider contact" }
			val rawId = ContentUris.parseId(raw)
			insertData(rawId, ContactsContract.CommonDataKinds.StructuredName.CONTENT_ITEM_TYPE) {
				put(ContactsContract.CommonDataKinds.StructuredName.DISPLAY_NAME, displayName)
			}
			insertData(rawId, ContactsContract.CommonDataKinds.Phone.CONTENT_ITEM_TYPE) {
				put(ContactsContract.CommonDataKinds.Phone.NUMBER, LIVE_PHONE)
				put(ContactsContract.CommonDataKinds.Phone.NORMALIZED_NUMBER, LIVE_PHONE)
				put(ContactsContract.CommonDataKinds.Phone.TYPE, ContactsContract.CommonDataKinds.Phone.TYPE_MOBILE)
				put(ContactsContract.Data.IS_PRIMARY, 1)
			}
			insertData(rawId, ContactsContract.CommonDataKinds.Email.CONTENT_ITEM_TYPE) {
				put(ContactsContract.CommonDataKinds.Email.ADDRESS, LIVE_EMAIL)
			}
			insertData(rawId, ContactsContract.CommonDataKinds.Organization.CONTENT_ITEM_TYPE) {
				put(ContactsContract.CommonDataKinds.Organization.COMPANY, LIVE_ORGANIZATION)
				put(ContactsContract.CommonDataKinds.Organization.TITLE, LIVE_JOB_TITLE)
			}
			insertData(rawId, ContactsContract.CommonDataKinds.Event.CONTENT_ITEM_TYPE) {
				put(ContactsContract.CommonDataKinds.Event.START_DATE, LIVE_BIRTHDAY)
				put(ContactsContract.CommonDataKinds.Event.TYPE, ContactsContract.CommonDataKinds.Event.TYPE_BIRTHDAY)
			}
			insertData(rawId, ContactsContract.CommonDataKinds.Relation.CONTENT_ITEM_TYPE) {
				put(ContactsContract.CommonDataKinds.Relation.NAME, LIVE_RELATIONSHIP)
				put(ContactsContract.CommonDataKinds.Relation.TYPE, ContactsContract.CommonDataKinds.Relation.TYPE_FRIEND)
			}
			rawId
		} finally {
			instrumentation.uiAutomation.dropShellPermissionIdentity()
		}
	}

	private fun insertData(
		rawContactId: Long,
		mimeType: String,
		values: ContentValues.() -> Unit,
	) {
		checkNotNull(
			context.contentResolver.insert(
				ContactsContract.Data.CONTENT_URI,
				ContentValues().apply {
					put(ContactsContract.Data.RAW_CONTACT_ID, rawContactId)
					put(ContactsContract.Data.MIMETYPE, mimeType)
					values()
				},
			),
		) { "Could not create disposable contact data" }
	}

	private fun deleteProviderContact(rawContactId: Long) {
		instrumentation.uiAutomation.adoptShellPermissionIdentity(Manifest.permission.WRITE_CONTACTS)
		try {
			context.contentResolver.delete(
				ContentUris.withAppendedId(ContactsContract.RawContacts.CONTENT_URI, rawContactId),
				null,
				null,
			)
		} finally {
			instrumentation.uiAutomation.dropShellPermissionIdentity()
		}
	}

	private fun contactCount(): Int =
		context.contentResolver
			.query(ContactsContract.Contacts.CONTENT_URI, arrayOf(ContactsContract.Contacts._ID), null, null, null)
			?.use { it.count }
			?: 0

	private companion object {
		const val ARG_PAIRING_PAYLOAD = "pairingPayloadBase64"
		const val ARG_SENTINEL = "contactSentinelBase64"
		const val ARG_CONNECTION_ROUTE = "expectedConnectionRoute"
		const val PAIRING_TIMEOUT_MS = 4 * 60_000L
		const val WRITE_TIMEOUT_MS = 90_000L
		const val COMMAND_TIMEOUT_MS = 120_000L
		const val LIVE_PHONE = "+15550190227"
		const val LIVE_EMAIL = "clara-live-contact@example.com"
		const val LIVE_ORGANIZATION = "Clara Live Acceptance"
		const val LIVE_JOB_TITLE = "Disposable contact"
		const val LIVE_BIRTHDAY = "--12-10"
		const val LIVE_RELATIONSHIP = "Clara"
	}
}
