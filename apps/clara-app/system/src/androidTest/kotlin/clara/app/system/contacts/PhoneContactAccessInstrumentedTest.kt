package clara.app.system.contacts

import android.Manifest
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.provider.ContactsContract
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import clara.app.system.security.SensitivePayloadCodec
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.service.DataSyncService
import clara.app.system.sync.MirrorDb
import clara.app.system.sync.payloadObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class PhoneContactAccessInstrumentedTest {
	private lateinit var context: Context
	private var rawContactId: Long? = null

	@Before
	fun reset() {
		InstrumentationRegistry.getInstrumentation().uiAutomation.adoptShellPermissionIdentity(
			Manifest.permission.READ_CONTACTS,
			Manifest.permission.WRITE_CONTACTS,
		)
		context = ApplicationProvider.getApplicationContext()
		ClaraBackgroundSync.cancel(context)
		context.stopService(Intent(context, DataSyncService::class.java))
		val stopDeadline = System.currentTimeMillis() + 5_000
		while (DataSyncService.INSTANCE != null && System.currentTimeMillis() < stopDeadline) Thread.sleep(25)
		check(DataSyncService.INSTANCE == null) { "Live sync service did not stop before the contact fixture reset" }
		context.deleteDatabase(MirrorDb.NAME)
		SensitivePayloadCodec.clear(context)
		context.getSharedPreferences("phone_contact_access", Context.MODE_PRIVATE).edit().clear().commit()
	}

	@After
	fun clean() {
		rawContactId?.let { context.contentResolver.delete(ContentUris.withAppendedId(ContactsContract.RawContacts.CONTENT_URI, it), null, null) }
		ClaraBackgroundSync.cancel(context)
		context.deleteDatabase(MirrorDb.NAME)
		SensitivePayloadCodec.clear(context)
		context.getSharedPreferences("phone_contact_access", Context.MODE_PRIVATE).edit().clear().commit()
		InstrumentationRegistry.getInstrumentation().uiAutomation.dropShellPermissionIdentity()
	}

	@Test
	fun fullCollectionReadsOnlyApprovedMimesAndQueuesCoreSnapshot() {
		val raw =
			context.contentResolver.insert(
				ContactsContract.RawContacts.CONTENT_URI,
				ContentValues().apply {
					putNull(ContactsContract.RawContacts.ACCOUNT_NAME)
					putNull(ContactsContract.RawContacts.ACCOUNT_TYPE)
				},
			) ?: error("Could not create test contact")
		rawContactId = ContentUris.parseId(raw)
		insertData(ContactsContract.CommonDataKinds.StructuredName.CONTENT_ITEM_TYPE) {
			put(ContactsContract.CommonDataKinds.StructuredName.GIVEN_NAME, "Ada")
			put(ContactsContract.CommonDataKinds.StructuredName.FAMILY_NAME, "Lovelace")
		}
		insertData(ContactsContract.CommonDataKinds.Phone.CONTENT_ITEM_TYPE) {
			put(ContactsContract.CommonDataKinds.Phone.NUMBER, "+44 20 1234")
			put(ContactsContract.CommonDataKinds.Phone.NORMALIZED_NUMBER, "+44201234")
			put(ContactsContract.CommonDataKinds.Phone.TYPE, ContactsContract.CommonDataKinds.Phone.TYPE_MOBILE)
			put(ContactsContract.Data.IS_PRIMARY, 1)
		}
		insertData(ContactsContract.CommonDataKinds.Email.CONTENT_ITEM_TYPE) {
			put(ContactsContract.CommonDataKinds.Email.ADDRESS, "ada@example.com")
		}
		insertData(ContactsContract.CommonDataKinds.Event.CONTENT_ITEM_TYPE) {
			put(ContactsContract.CommonDataKinds.Event.START_DATE, "--12-10")
			put(ContactsContract.CommonDataKinds.Event.TYPE, ContactsContract.CommonDataKinds.Event.TYPE_BIRTHDAY)
		}

		val result =
			PhoneContactAccess(context).configure(
				PhoneContactCollectionMode.ALL,
				setOf(PhoneContactField.NAMES, PhoneContactField.PHONE_NUMBERS, PhoneContactField.BIRTHDAYS),
			)
		assertEquals(PhoneContactSyncResult.QUEUED, result)
		MirrorDb(context).use { db ->
			val writes = db.pendingOutbox(limit = 20)
			assertEquals("phone.contact.configure", writes.first().op)
			assertEquals("phone.contact.scan.begin", writes[1].op)
			assertEquals("phone.contact.scan.finish", writes.last().op)
			assertTrue(writes.subList(2, writes.lastIndex).all { it.op == "phone.contact.batch" })
			val contacts =
				writes.filter { it.op == "phone.contact.batch" }.flatMap { it.payloadObject()["contacts"]!!.jsonArray }
			val ada = contacts.first { it.jsonObject["displayName"]?.jsonPrimitive?.content == "Ada Lovelace" }.jsonObject
			assertEquals("+44201234", ada["phones"]?.jsonArray?.single()?.jsonObject?.get("normalizedNumber")?.jsonPrimitive?.content)
			assertEquals("--12-10", ada["birthdays"]?.jsonArray?.single()?.jsonObject?.get("date")?.jsonPrimitive?.content)
			assertFalse("emails" in ada)
			assertTrue(db.phoneContactCachedRecords().any { it.payload.contains("Ada Lovelace") })
		}
	}

	@Test
	fun selectedSnapshotsRemainEnabledAndNarrowTheirScopeAfterBroadPermissionIsRemoved() {
		val contactUri = createNamedContact("Delegated Ada")
		val access = PhoneContactAccess(context)
		assertEquals(
			PhoneContactSyncResult.QUEUED,
			access.configure(
				PhoneContactCollectionMode.SELECTED,
				setOf(PhoneContactField.NAMES, PhoneContactField.PHONE_NUMBERS),
			),
		)
		assertEquals(PhoneContactSyncResult.QUEUED, access.addSelectedContact(contactUri))

		InstrumentationRegistry.getInstrumentation().uiAutomation.dropShellPermissionIdentity()
		try {
			assertEquals(
				PhoneContactSyncResult.QUEUED,
				access.configure(
					PhoneContactCollectionMode.SELECTED,
					setOf(PhoneContactField.NAMES, PhoneContactField.PHONE_NUMBERS),
				),
			)
			val state = access.state()
			assertFalse(state.readGranted)
			assertTrue(state.enabled)
			assertEquals(PhoneContactCollectionMode.SELECTED, state.mode)
			assertEquals(setOf(PhoneContactField.NAMES), state.fields)
			assertEquals(PhoneContactSyncResult.UNCHANGED, access.reconcile())
			MirrorDb(context).use { db ->
				val writes = db.pendingOutbox(limit = 20)
				assertEquals("true", writes.first().payloadObject()["enabled"]?.jsonPrimitive?.content)
				val contacts = writes.filter { it.op == "phone.contact.batch" }.flatMap { it.payloadObject()["contacts"]!!.jsonArray }
				assertTrue(contacts.isNotEmpty())
				assertTrue(contacts.all { "phones" !in it.jsonObject })
			}
		} finally {
			InstrumentationRegistry.getInstrumentation().uiAutomation.adoptShellPermissionIdentity(
				Manifest.permission.READ_CONTACTS,
				Manifest.permission.WRITE_CONTACTS,
			)
		}
	}

	@Test
	fun switchingFromAllContactsToSelectedNeverCarriesTheAddressBookIntoTheSelection() {
		createNamedContact("All-only Ada")
		val access = PhoneContactAccess(context)
		assertEquals(
			PhoneContactSyncResult.QUEUED,
			access.configure(PhoneContactCollectionMode.ALL, setOf(PhoneContactField.NAMES)),
		)
		assertTrue(access.state().retainedContacts > 0)

		assertEquals(
			PhoneContactSyncResult.QUEUED,
			access.configure(PhoneContactCollectionMode.SELECTED, setOf(PhoneContactField.NAMES)),
		)
		assertEquals(0, access.state().retainedContacts)
		MirrorDb(context).use { db ->
			val writes = db.pendingOutbox(limit = 20)
			assertEquals(listOf("phone.contact.configure", "phone.contact.scan.begin", "phone.contact.scan.finish"), writes.map { it.op })
			assertEquals("0", writes.last().payloadObject()["contactCount"]?.jsonPrimitive?.content)
		}
	}

	@Test
	fun broadAddressBookRevocationQueuesCoreDisableAndRetainsEncryptedRecoveryData() {
		createNamedContact("Revoked Ada")
		val access = PhoneContactAccess(context)
		assertEquals(
			PhoneContactSyncResult.QUEUED,
			access.configure(PhoneContactCollectionMode.ALL, setOf(PhoneContactField.NAMES)),
		)
		val retainedBefore = access.state().retainedContacts
		assertTrue(retainedBefore > 0)

		InstrumentationRegistry.getInstrumentation().uiAutomation.dropShellPermissionIdentity()
		try {
			assertEquals(PhoneContactSyncResult.QUEUED, access.reconcile())
			val state = access.state()
			assertFalse(state.readGranted)
			assertTrue(state.enabled)
			assertEquals(retainedBefore, state.retainedContacts)
			assertEquals("Android contact access was revoked", state.error)
			MirrorDb(context).use { db ->
				val write = db.pendingOutbox().single()
				assertEquals("phone.contact.configure", write.op)
				assertEquals("false", write.payloadObject()["enabled"]?.jsonPrimitive?.content)
				assertEquals(retainedBefore, db.phoneContactCachedRecords().size)
			}
		} finally {
			InstrumentationRegistry.getInstrumentation().uiAutomation.adoptShellPermissionIdentity(
				Manifest.permission.READ_CONTACTS,
				Manifest.permission.WRITE_CONTACTS,
			)
		}
	}

	private fun createNamedContact(displayName: String): android.net.Uri {
		val raw =
			context.contentResolver.insert(
				ContactsContract.RawContacts.CONTENT_URI,
				ContentValues().apply {
					putNull(ContactsContract.RawContacts.ACCOUNT_NAME)
					putNull(ContactsContract.RawContacts.ACCOUNT_TYPE)
				},
			) ?: error("Could not create test contact")
		rawContactId = ContentUris.parseId(raw)
		insertData(ContactsContract.CommonDataKinds.StructuredName.CONTENT_ITEM_TYPE) {
			put(ContactsContract.CommonDataKinds.StructuredName.DISPLAY_NAME, displayName)
		}
		return ContactsContract.RawContacts.getContactLookupUri(context.contentResolver, raw)
			?: error("Could not resolve test contact lookup URI")
	}

	private fun insertData(
		mimeType: String,
		values: ContentValues.() -> Unit,
	) {
		context.contentResolver.insert(
			ContactsContract.Data.CONTENT_URI,
			ContentValues().apply {
				put(ContactsContract.Data.RAW_CONTACT_ID, rawContactId)
				put(ContactsContract.Data.MIMETYPE, mimeType)
				values()
			},
		) ?: error("Could not create test contact data")
	}
}
