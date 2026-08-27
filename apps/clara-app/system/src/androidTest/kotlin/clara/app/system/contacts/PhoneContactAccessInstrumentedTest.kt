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
