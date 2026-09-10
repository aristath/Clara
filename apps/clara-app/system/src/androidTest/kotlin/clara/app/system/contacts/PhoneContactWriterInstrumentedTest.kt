package clara.app.system.contacts

import android.Manifest
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.provider.ContactsContract
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import clara.app.system.device.PhoneContactDraft
import clara.app.system.device.PhoneContactLabeledValue
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class PhoneContactWriterInstrumentedTest {
	private lateinit var context: Context
	private var rawContactId: Long? = null

	@Before
	fun setUp() {
		InstrumentationRegistry.getInstrumentation().uiAutomation.adoptShellPermissionIdentity(
			Manifest.permission.READ_CONTACTS,
			Manifest.permission.WRITE_CONTACTS,
		)
		context = ApplicationProvider.getApplicationContext()
	}

	@After
	fun tearDown() {
		rawContactId?.let {
			context.contentResolver.delete(ContentUris.withAppendedId(ContactsContract.RawContacts.CONTENT_URI, it), null, null)
		}
		InstrumentationRegistry.getInstrumentation().uiAutomation.dropShellPermissionIdentity()
	}

	@Test
	fun scalarEditsPreserveUnrelatedStructuredAndEventData() {
		val raw = checkNotNull(context.contentResolver.insert(ContactsContract.RawContacts.CONTENT_URI, ContentValues()))
		rawContactId = ContentUris.parseId(raw)
		insert(ContactsContract.CommonDataKinds.StructuredName.CONTENT_ITEM_TYPE) {
			put(ContactsContract.CommonDataKinds.StructuredName.GIVEN_NAME, "Ada")
			put(ContactsContract.CommonDataKinds.StructuredName.FAMILY_NAME, "Lovelace")
		}
		insert(ContactsContract.CommonDataKinds.Organization.CONTENT_ITEM_TYPE) {
			put(ContactsContract.CommonDataKinds.Organization.COMPANY, "Analytical Engines")
			put(ContactsContract.CommonDataKinds.Organization.TITLE, "Programmer")
			put(ContactsContract.CommonDataKinds.Organization.DEPARTMENT, "Research")
		}
		insert(ContactsContract.CommonDataKinds.Event.CONTENT_ITEM_TYPE) {
			put(ContactsContract.CommonDataKinds.Event.START_DATE, "--12-10")
			put(ContactsContract.CommonDataKinds.Event.TYPE, ContactsContract.CommonDataKinds.Event.TYPE_BIRTHDAY)
		}
		insert(ContactsContract.CommonDataKinds.Event.CONTENT_ITEM_TYPE) {
			put(ContactsContract.CommonDataKinds.Event.START_DATE, "2020-06-01")
			put(ContactsContract.CommonDataKinds.Event.TYPE, ContactsContract.CommonDataKinds.Event.TYPE_ANNIVERSARY)
		}
		insert(ContactsContract.CommonDataKinds.Note.CONTENT_ITEM_TYPE) {
			put(ContactsContract.CommonDataKinds.Note.NOTE, "Remove me")
		}
		val contactUri = checkNotNull(ContactsContract.RawContacts.getContactLookupUri(context.contentResolver, raw))

		val writer = PhoneContactWriter(context)
		writer.edit(
			contactUri,
			PhoneContactDraft(
				displayName = "Augusta Ada Lovelace",
				phones = emptyList(),
				emails = emptyList(),
				organization = null,
				jobTitle = "Mathematician",
				notes = null,
				birthday = "--12-11",
				relationships = emptyList(),
				suppliedFields = setOf("display_name", "job_title", "birthday"),
			),
			writer.fingerprint(contactUri),
		)

		val name = rows(ContactsContract.CommonDataKinds.StructuredName.CONTENT_ITEM_TYPE).single()
		assertEquals("Augusta Ada Lovelace", name[ContactsContract.CommonDataKinds.StructuredName.DISPLAY_NAME])
		val organization = rows(ContactsContract.CommonDataKinds.Organization.CONTENT_ITEM_TYPE).single()
		assertEquals("Analytical Engines", organization[ContactsContract.CommonDataKinds.Organization.COMPANY])
		assertEquals("Mathematician", organization[ContactsContract.CommonDataKinds.Organization.TITLE])
		assertEquals("Research", organization[ContactsContract.CommonDataKinds.Organization.DEPARTMENT])
		val events = rows(ContactsContract.CommonDataKinds.Event.CONTENT_ITEM_TYPE)
		assertTrue(events.any { it[ContactsContract.CommonDataKinds.Event.START_DATE] == "--12-11" })
		assertTrue(events.any { it[ContactsContract.CommonDataKinds.Event.START_DATE] == "2020-06-01" })

		writer.edit(
			contactUri,
			PhoneContactDraft(
				displayName = null,
				phones = emptyList(),
				emails = emptyList(),
				organization = null,
				jobTitle = null,
				notes = null,
				birthday = null,
				relationships = emptyList(),
				suppliedFields = setOf("display_name", "organization", "notes", "birthday"),
			),
			writer.fingerprint(contactUri),
		)

		val clearedName = rows(ContactsContract.CommonDataKinds.StructuredName.CONTENT_ITEM_TYPE).single()
		assertEquals(null, clearedName[ContactsContract.CommonDataKinds.StructuredName.DISPLAY_NAME])
		assertEquals(null, clearedName[ContactsContract.CommonDataKinds.StructuredName.GIVEN_NAME])
		assertEquals(null, clearedName[ContactsContract.CommonDataKinds.StructuredName.FAMILY_NAME])
		val clearedOrganization = rows(ContactsContract.CommonDataKinds.Organization.CONTENT_ITEM_TYPE).single()
		assertEquals(null, clearedOrganization[ContactsContract.CommonDataKinds.Organization.COMPANY])
		assertEquals("Mathematician", clearedOrganization[ContactsContract.CommonDataKinds.Organization.TITLE])
		assertTrue(rows(ContactsContract.CommonDataKinds.Note.CONTENT_ITEM_TYPE).isEmpty())
		val clearedEvents = rows(ContactsContract.CommonDataKinds.Event.CONTENT_ITEM_TYPE)
		assertTrue(clearedEvents.none { it[ContactsContract.CommonDataKinds.Event.TYPE] == ContactsContract.CommonDataKinds.Event.TYPE_BIRTHDAY.toString() })
		assertTrue(clearedEvents.any { it[ContactsContract.CommonDataKinds.Event.START_DATE] == "2020-06-01" })
	}

	@Test
	fun staleFingerprintRejectsTheWholeEdit() {
		val raw = checkNotNull(context.contentResolver.insert(ContactsContract.RawContacts.CONTENT_URI, ContentValues()))
		rawContactId = ContentUris.parseId(raw)
		insert(ContactsContract.CommonDataKinds.Phone.CONTENT_ITEM_TYPE) {
			put(ContactsContract.CommonDataKinds.Phone.NUMBER, "+30 111")
		}
		val contactUri = checkNotNull(ContactsContract.RawContacts.getContactLookupUri(context.contentResolver, raw))
		val writer = PhoneContactWriter(context)
		val stale = writer.fingerprint(contactUri)
		insert(ContactsContract.CommonDataKinds.Email.CONTENT_ITEM_TYPE) {
			put(ContactsContract.CommonDataKinds.Email.ADDRESS, "new@example.com")
		}

		val result = runCatching {
			writer.edit(
				contactUri,
				PhoneContactDraft(
					displayName = null,
					phones = emptyList(),
					emails = emptyList(),
					organization = null,
					jobTitle = null,
					notes = null,
					birthday = null,
					relationships = emptyList(),
					suppliedFields = setOf("phones"),
				),
				stale,
			)
		}
		assertTrue(result.isFailure)
		assertEquals(listOf("+30 111"), rows(ContactsContract.CommonDataKinds.Phone.CONTENT_ITEM_TYPE).map { it[ContactsContract.CommonDataKinds.Phone.NUMBER] })
		assertEquals(listOf("new@example.com"), rows(ContactsContract.CommonDataKinds.Email.CONTENT_ITEM_TYPE).map { it[ContactsContract.CommonDataKinds.Email.ADDRESS] })
		assertTrue(runCatching { writer.delete(contactUri, stale) }.isFailure)
		assertTrue(ContactsContract.Contacts.lookupContact(context.contentResolver, contactUri) != null)
	}

	@Test
	fun exactFingerprintDeletesOnlyTheTestContact() {
		val raw = checkNotNull(context.contentResolver.insert(ContactsContract.RawContacts.CONTENT_URI, ContentValues()))
		rawContactId = ContentUris.parseId(raw)
		insert(ContactsContract.CommonDataKinds.StructuredName.CONTENT_ITEM_TYPE) {
			put(ContactsContract.CommonDataKinds.StructuredName.DISPLAY_NAME, "Delete fixture")
		}
		val contactUri = checkNotNull(ContactsContract.RawContacts.getContactLookupUri(context.contentResolver, raw))
		val writer = PhoneContactWriter(context)

		writer.delete(contactUri, writer.fingerprint(contactUri))

		rawContactId = null
		assertEquals(null, ContactsContract.Contacts.lookupContact(context.contentResolver, contactUri))
	}

	@Test
	fun listEditPreservesMatchingRowsAndUnrelatedFields() {
		val raw = checkNotNull(context.contentResolver.insert(ContactsContract.RawContacts.CONTENT_URI, ContentValues()))
		rawContactId = ContentUris.parseId(raw)
		insert(ContactsContract.CommonDataKinds.Phone.CONTENT_ITEM_TYPE) {
			put(ContactsContract.CommonDataKinds.Phone.NUMBER, "+30 111")
			put(ContactsContract.CommonDataKinds.Phone.TYPE, ContactsContract.CommonDataKinds.Phone.TYPE_CUSTOM)
			put(ContactsContract.CommonDataKinds.Phone.LABEL, "home")
		}
		insert(ContactsContract.CommonDataKinds.Phone.CONTENT_ITEM_TYPE) {
			put(ContactsContract.CommonDataKinds.Phone.NUMBER, "+30 222")
		}
		insert(ContactsContract.CommonDataKinds.Email.CONTENT_ITEM_TYPE) {
			put(ContactsContract.CommonDataKinds.Email.ADDRESS, "keep@example.com")
		}
		val contactUri = checkNotNull(ContactsContract.RawContacts.getContactLookupUri(context.contentResolver, raw))
		val keptPhoneId = rowIds(ContactsContract.CommonDataKinds.Phone.CONTENT_ITEM_TYPE).first()
		val emailId = rowIds(ContactsContract.CommonDataKinds.Email.CONTENT_ITEM_TYPE).single()
		val writer = PhoneContactWriter(context)

		writer.edit(
			contactUri,
			PhoneContactDraft(
				displayName = null,
				phones = listOf(
					PhoneContactLabeledValue("+30 111", "home"),
					PhoneContactLabeledValue("+30 333", null),
				),
				emails = emptyList(),
				organization = null,
				jobTitle = null,
				notes = null,
				birthday = null,
				relationships = emptyList(),
				suppliedFields = setOf("phones"),
			),
			writer.fingerprint(contactUri),
		)

		assertTrue(keptPhoneId in rowIds(ContactsContract.CommonDataKinds.Phone.CONTENT_ITEM_TYPE))
		assertEquals(listOf("+30 111", "+30 222", "+30 333"), rows(ContactsContract.CommonDataKinds.Phone.CONTENT_ITEM_TYPE).mapNotNull { it[ContactsContract.CommonDataKinds.Phone.NUMBER] }.sorted())
		assertEquals(listOf(emailId), rowIds(ContactsContract.CommonDataKinds.Email.CONTENT_ITEM_TYPE))
	}

	@Test
	fun explicitEmptyListClearsOnlyTheRequestedCollection() {
		val raw = checkNotNull(context.contentResolver.insert(ContactsContract.RawContacts.CONTENT_URI, ContentValues()))
		rawContactId = ContentUris.parseId(raw)
		insert(ContactsContract.CommonDataKinds.Phone.CONTENT_ITEM_TYPE) {
			put(ContactsContract.CommonDataKinds.Phone.NUMBER, "+30 111")
		}
		insert(ContactsContract.CommonDataKinds.Email.CONTENT_ITEM_TYPE) {
			put(ContactsContract.CommonDataKinds.Email.ADDRESS, "keep@example.com")
		}
		val contactUri = checkNotNull(ContactsContract.RawContacts.getContactLookupUri(context.contentResolver, raw))
		val writer = PhoneContactWriter(context)

		writer.edit(
			contactUri,
			PhoneContactDraft(
				displayName = null,
				phones = emptyList(),
				emails = emptyList(),
				organization = null,
				jobTitle = null,
				notes = null,
				birthday = null,
				relationships = emptyList(),
				suppliedFields = setOf("phones"),
			),
			writer.fingerprint(contactUri),
		)

		assertTrue(rows(ContactsContract.CommonDataKinds.Phone.CONTENT_ITEM_TYPE).isEmpty())
		assertEquals(listOf("keep@example.com"), rows(ContactsContract.CommonDataKinds.Email.CONTENT_ITEM_TYPE).map { it[ContactsContract.CommonDataKinds.Email.ADDRESS] })
	}

	@Test
	fun equivalentPhoneFormattingDoesNotCreateADuplicateRow() {
		val raw = checkNotNull(context.contentResolver.insert(ContactsContract.RawContacts.CONTENT_URI, ContentValues()))
		rawContactId = ContentUris.parseId(raw)
		insert(ContactsContract.CommonDataKinds.Phone.CONTENT_ITEM_TYPE) {
			put(ContactsContract.CommonDataKinds.Phone.NUMBER, "+30 111")
		}
		val contactUri = checkNotNull(ContactsContract.RawContacts.getContactLookupUri(context.contentResolver, raw))
		val writer = PhoneContactWriter(context)

		writer.edit(
			contactUri,
			PhoneContactDraft(
				displayName = null,
				phones = listOf(PhoneContactLabeledValue("+30111", null)),
				emails = emptyList(),
				organization = null,
				jobTitle = null,
				notes = null,
				birthday = null,
				relationships = emptyList(),
				suppliedFields = setOf("phones"),
			),
			writer.fingerprint(contactUri),
		)

		assertEquals(listOf("+30 111"), rows(ContactsContract.CommonDataKinds.Phone.CONTENT_ITEM_TYPE).map { it[ContactsContract.CommonDataKinds.Phone.NUMBER] })
	}

	private fun insert(mimeType: String, values: ContentValues.() -> Unit) {
		checkNotNull(
			context.contentResolver.insert(
				ContactsContract.Data.CONTENT_URI,
				ContentValues().apply {
					put(ContactsContract.Data.RAW_CONTACT_ID, rawContactId)
					put(ContactsContract.Data.MIMETYPE, mimeType)
					values()
				},
			),
		)
	}

	private fun rows(mimeType: String): List<Map<String, String?>> {
		val result = mutableListOf<Map<String, String?>>()
		context.contentResolver.query(
			ContactsContract.Data.CONTENT_URI,
			arrayOf(ContactsContract.Data.DATA1, ContactsContract.Data.DATA2, ContactsContract.Data.DATA3, ContactsContract.Data.DATA4, ContactsContract.Data.DATA5),
			"${ContactsContract.Data.RAW_CONTACT_ID} = ? AND ${ContactsContract.Data.MIMETYPE} = ?",
			arrayOf(rawContactId.toString(), mimeType),
			null,
		)?.use { cursor ->
			while (cursor.moveToNext()) {
				result += (1..5).associate { index -> "data$index" to cursor.getString(index - 1) }
			}
		}
		return result
	}

	private fun rowIds(mimeType: String): List<Long> =
		context.contentResolver.query(
			ContactsContract.Data.CONTENT_URI,
			arrayOf(ContactsContract.Data._ID),
			"${ContactsContract.Data.RAW_CONTACT_ID} = ? AND ${ContactsContract.Data.MIMETYPE} = ?",
			arrayOf(rawContactId.toString(), mimeType),
			ContactsContract.Data._ID,
		)?.use { cursor -> buildList { while (cursor.moveToNext()) add(cursor.getLong(0)) } }.orEmpty()
}
