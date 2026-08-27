package clara.app.ui.contacts

import android.Manifest
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.provider.ContactsContract
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.Until
import clara.app.system.contacts.PhoneContactAccess
import clara.app.system.contacts.PhoneContactSyncResult
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.service.DataSyncService
import clara.app.system.sync.MirrorDb
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.TimeUnit

@RunWith(AndroidJUnit4::class)
class DelegatedContactPickerInstrumentedTest {
	private val instrumentation = InstrumentationRegistry.getInstrumentation()
	private lateinit var context: Context
	private var rawContactId: Long? = null

	@Before
	fun reset() {
		context = ApplicationProvider.getApplicationContext()
		ClaraBackgroundSync.cancel(context)
		context.stopService(Intent(context, DataSyncService::class.java))
		val stopDeadline = System.currentTimeMillis() + 5_000
		while (DataSyncService.INSTANCE != null && System.currentTimeMillis() < stopDeadline) Thread.sleep(25)
		check(DataSyncService.INSTANCE == null) { "Live sync service did not stop before the contact fixture reset" }
		context.deleteDatabase(MirrorDb.NAME)
		context.getSharedPreferences("phone_contact_access", Context.MODE_PRIVATE).edit().clear().commit()
		ContactPickerFixtureActivity.results.clear()
	}

	@After
	fun clean() {
		instrumentation.runOnMainSync { ContactPickerFixtureActivity.current?.finish() }
		instrumentation.uiAutomation.adoptShellPermissionIdentity(Manifest.permission.WRITE_CONTACTS)
		try {
			rawContactId?.let {
				context.contentResolver.delete(ContentUris.withAppendedId(ContactsContract.RawContacts.CONTENT_URI, it), null, null)
			}
		} finally {
			instrumentation.uiAutomation.dropShellPermissionIdentity()
		}
		ClaraBackgroundSync.cancel(context)
		context.deleteDatabase(MirrorDb.NAME)
		context.getSharedPreferences("phone_contact_access", Context.MODE_PRIVATE).edit().clear().commit()
	}

	@Test
	fun pickerSharesExactlyOneContactWithoutBroadAddressBookPermission() {
		val displayName = "Clara delegated contact ${System.currentTimeMillis()}"
		instrumentation.uiAutomation.adoptShellPermissionIdentity(
			Manifest.permission.READ_CONTACTS,
			Manifest.permission.WRITE_CONTACTS,
		)
		try {
			val raw =
				context.contentResolver.insert(
					ContactsContract.RawContacts.CONTENT_URI,
					ContentValues().apply {
						putNull(ContactsContract.RawContacts.ACCOUNT_NAME)
						putNull(ContactsContract.RawContacts.ACCOUNT_TYPE)
					},
				) ?: error("Could not create delegated contact fixture")
			rawContactId = ContentUris.parseId(raw)
			context.contentResolver.insert(
				ContactsContract.Data.CONTENT_URI,
				ContentValues().apply {
					put(ContactsContract.Data.RAW_CONTACT_ID, rawContactId)
					put(ContactsContract.Data.MIMETYPE, ContactsContract.CommonDataKinds.StructuredName.CONTENT_ITEM_TYPE)
					put(ContactsContract.CommonDataKinds.StructuredName.DISPLAY_NAME, displayName)
				},
			) ?: error("Could not name delegated contact fixture")
		} finally {
			instrumentation.uiAutomation.dropShellPermissionIdentity()
		}

		assertEquals(PackageManager.PERMISSION_DENIED, context.checkSelfPermission(Manifest.permission.READ_CONTACTS))
		context.startActivity(
			Intent(context, ContactPickerFixtureActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
		)
		val device = UiDevice.getInstance(instrumentation)
		assertTrue("Android contact picker did not show the disposable contact", device.wait(Until.hasObject(By.text(displayName)), 10_000))
		device.findObject(By.text(displayName)).click()
		val selected = ContactPickerFixtureActivity.results.poll(10, TimeUnit.SECONDS)
		assertNotNull("Android contact picker did not return a delegated URI", selected)

		val access = PhoneContactAccess(context)
		val result = access.addSelectedContact(selected!!)
		assertEquals("Provider failure: ${access.state().error}", PhoneContactSyncResult.QUEUED, result)
		MirrorDb(context).use { db ->
			val retained = db.phoneContactCachedRecords().single()
			assertEquals(displayName, retained.payload.payloadObject()["displayName"]?.jsonPrimitive?.content)
			assertTrue("Only picker-readable basic identity may be retained without broad permission", "phones" !in retained.payload.payloadObject())
			val batches = db.pendingOutbox().filter { it.op == "phone.contact.batch" }
			assertEquals(1, batches.single().payload.payloadObject()["contacts"]?.jsonArray?.size)
			assertFalse(batches.single().payload.contains("content://"))
			val rawReference =
				db.readableDatabase.rawQuery("SELECT provider_reference FROM phone_contact_provider_map", null).use { cursor ->
					assertTrue(cursor.moveToFirst())
					cursor.getString(0)
				}
			assertFalse(rawReference.startsWith("content://"))
		}
	}

	private fun String.payloadObject() = kotlinx.serialization.json.Json.parseToJsonElement(this).jsonObject
}
