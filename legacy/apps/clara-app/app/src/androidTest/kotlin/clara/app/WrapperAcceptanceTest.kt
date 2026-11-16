package clara.app

import android.content.Intent
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.Until
import androidx.test.uiautomator.UiSelector
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Run only against the explicitly supplied loopback fixture on a disposable emulator. */
@RunWith(AndroidJUnit4::class)
class WrapperAcceptanceTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val device = UiDevice.getInstance(instrumentation)
    private val client = OkHttpClient()
    private val origin: String get() {
        val value = InstrumentationRegistry.getArguments().getString("fixtureOrigin")
        assumeTrue("A disposable local fixtureOrigin is required", value != null)
        require(value!!.matches(Regex("https://localhost:[0-9]+")))
        return value
    }
    private fun control(path: String): String = client.newCall(Request.Builder().url(origin + "/__fixture/" + path).build()).execute().use {
        check(it.isSuccessful) { "Local fixture control failed (${it.code})" }; requireNotNull(it.body).string()
    }
    private fun launch(): ActivityScenario<MainActivity> = ActivityScenario.launch(Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK))
    private fun waitText(value: String, timeout: Long = 30000) {
        val present=device.wait(Until.hasObject(By.textContains(value)),timeout)
        val visible=if(present) "" else device.findObjects(By.text(java.util.regex.Pattern.compile(".+"))).joinToString(" | ") { it.text }
        assertTrue("Missing UI text: $value. Visible: $visible",present)
    }
    private fun view(root: View): WebView? {
        if(root is WebView)return root
        if(root is ViewGroup)for(i in 0 until root.childCount)view(root.getChildAt(i))?.let{return it}
        return null
    }
    private fun navigate(scenario: ActivityScenario<MainActivity>, path: String) {
        val destination = origin + path
        val deadline=android.os.SystemClock.elapsedRealtime()+30000
        var navigated=false
        while(!navigated && android.os.SystemClock.elapsedRealtime()<deadline) {
            scenario.onActivity { activity ->
                view(activity.findViewById(android.R.id.content))?.let { it.loadUrl(destination);navigated=true }
            }
            if(!navigated)Thread.sleep(100)
        }
        assertTrue("No connected WebView for navigation",navigated)
    }
    private fun scan(scenario: ActivityScenario<MainActivity>, user: String) {
        val qr = JSONObject(control("qr?user=$user")).getString("payload")
        assertNotNull(Pairing.parse(qr))
        // The fixture writes these exact QR pixels into the emulator's imagefile camera.
        device.findObject(By.text("Scan pairing code")).click()
        val allow = device.wait(Until.findObject(By.res("com.android.permissioncontroller:id/permission_allow_foreground_only_button")),3000)
        allow?.click()
        waitText("Connect to Clara")
        requireNotNull(device.findObject(By.res("android:id/button1"))).click()
        waitText("Private fixture message for $user")
        scenario.onActivity { assertTrue(requireNotNull(view(it.findViewById(android.R.id.content))).url!!.startsWith(origin + "/chat")) }
    }
    private fun pairViaLink(scenario: ActivityScenario<MainActivity>, user: String) {
        val qr = JSONObject(control("qr?user=$user")).getString("payload")
        scenario.onActivity {
            val launchIntent=Intent(it.intent)
            instrumentation.callActivityOnNewIntent(it,Intent(it.intent).setAction(Intent.ACTION_VIEW).setData(android.net.Uri.parse(qr)))
            // ActivityScenario matches lifecycle events by the launch intent. The URI was already consumed.
            it.intent=launchIntent
        }
        waitText("Connect to Clara")
        requireNotNull(device.findObject(By.res("android:id/button1"))).click()
        waitText("Private fixture message for $user")
    }
    @Test fun a_scanPairingThroughCamera() {
        origin
        val vault=DeviceVault(context)
        vault.clear()
        launch().use { scenario ->
            waitText("Scan pairing code")
            scan(scenario,"user-1")
            assertEquals(Credentials(origin),DeviceVault(context).load())
            context.getSharedPreferences("fixture-proof",0).edit().putString("publicKey",vault.publicKey(origin,false)).commit()
            assertNull(device.findObject(By.textContains("Private fixture message for user-2")))
            scenario.recreate()
            waitText("Private fixture message for user-1")
        }
    }
    @Test fun b_processPersistenceExpiryAndConnectionRecovery() {
        origin
        assertEquals(context.getSharedPreferences("fixture-proof",0).getString("publicKey",null),DeviceVault(context).publicKey(origin,false))
        launch().use { scenario ->
            waitText("Private fixture message for user-1")
            Thread.sleep(1800)
            val before=JSONObject(control("auth-count")).getInt("count")
            control("advance")
            navigate(scenario,"/chat")
            val deadline=android.os.SystemClock.elapsedRealtime()+30000
            while(JSONObject(control("auth-count")).getInt("count")<=before && android.os.SystemClock.elapsedRealtime()<deadline)Thread.sleep(100)
            assertTrue("Expired session did not renew its device proof",JSONObject(control("auth-count")).getInt("count")>before)
            waitText("Private fixture message for user-1")
            device.waitForIdle()
            assertEquals(Credentials(origin),DeviceVault(context).load())
            control("availability?online=false")
            navigate(scenario,"/chat")
            waitText("Retry connection")
            control("availability?online=true")
            device.findObject(By.text("Retry connection")).click()
            waitText("Private fixture message for user-1")
        }
    }
    private fun downloadsRoot() {
        device.waitForIdle()
        val roots=device.findObject(UiSelector().description("Show roots"))
        if(roots.exists())roots.click()
        else {
            val drawer=device.findObject(UiSelector().description("Open navigation drawer"))
            if(drawer.exists())drawer.click()
        }
        val downloads=device.findObject(UiSelector().text("Downloads"))
        assertTrue(downloads.waitForExists(5000))
        downloads.click()
        device.waitForIdle()
    }
    private fun saveDialog(name: String) {
        assertTrue(device.wait(Until.hasObject(By.pkg("com.google.android.documentsui")),10000))
        downloadsRoot()
        val nameField=device.findObject(By.res("com.google.android.documentsui:id/title"))
        if(nameField?.className == "android.widget.EditText")nameField.text=name
        val save=device.findObject(By.res("com.google.android.documentsui:id/action_menu_select")) ?: device.findObject(By.text("SAVE")) ?: device.findObject(By.text("Save"))
        requireNotNull(save).click()
    }
    @Test fun c_selectedUploadsHttpAndBlobDownloadsThenLogout() {
        origin
        val upload=context.contentResolver.insert(android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI,android.content.ContentValues().apply {
            put(android.provider.MediaStore.MediaColumns.DISPLAY_NAME,"wrapper-upload.txt")
            put(android.provider.MediaStore.MediaColumns.MIME_TYPE,"text/plain")
            put(android.provider.MediaStore.MediaColumns.RELATIVE_PATH,"Download/")
        })!!
        context.contentResolver.openOutputStream(upload)!!.use { it.write("Explicitly-selected-fixture\n".toByteArray()) }
        launch().use { scenario ->
            waitText("Private fixture message for user-1")
            navigate(scenario,"/wrapper-file-test")
            waitText("Selected file handoffs")
            requireNotNull(device.wait(Until.findObject(By.text("Choose fixture file")),10000)).click()
            assertTrue(device.wait(Until.hasObject(By.pkg("com.google.android.documentsui")),10000))
            downloadsRoot()
            requireNotNull(device.wait(Until.findObject(By.text("wrapper-upload.txt")),10000)).click()
            waitText("Upload selected file")
            device.findObject(By.text("Upload selected file")).click()
            waitText("Uploaded wrapper-upload.txt")
            device.findObject(By.text("Save HTTP file")).click()
            saveDialog("wrapper-http.txt")
            waitText("Selected file handoffs")
            Thread.sleep(500)
            assertEquals("Exact fixture download",device.executeShellCommand("cat /sdcard/Download/wrapper-http.txt").trim())
            device.findObject(By.text("Save JSON export")).click()
            saveDialog("clara-download.json")
            waitText("Selected file handoffs")
            Thread.sleep(500)
            assertEquals("{\"fixture\":\"exact displayed JSON\"}",device.executeShellCommand("cat /sdcard/Download/clara-download.json").trim())
            device.findObject(By.text("Log out of Clara")).click()
            waitText("Scan pairing code")
            assertNull(DeviceVault(context).load())
            scenario.recreate()
            waitText("Scan pairing code")
        }
    }
    @Test fun d_serverRevocationAndExplicitNativeUnpair() {
        origin
        launch().use { scenario ->
            waitText("Scan pairing code")
            pairViaLink(scenario,"user-2")
            Thread.sleep(1800)
            control("revoke?user=user-2")
            navigate(scenario,"/chat")
            waitText("Scan pairing code")
            assertNull(DeviceVault(context).load())
            pairViaLink(scenario,"user-1")
            control("availability?online=false")
            navigate(scenario,"/chat")
            waitText("Unpair this device")
            control("availability?online=true")
            device.findObject(By.text("Unpair this device")).click()
            waitText("Scan pairing code")
            assertNull(DeviceVault(context).load())
        }
    }
    @Test fun e_nativeTlsHandoffWithoutCameraFixture() {
        origin
        DeviceVault(context).clear()
        launch().use { scenario ->
            waitText("Scan pairing code")
            pairViaLink(scenario,"user-1")
            assertEquals(Credentials(origin),DeviceVault(context).load())
        }
    }

    @Test fun f_webHistoryAndRotationKeepThePairedOrigin() {
        origin
        launch().use { scenario ->
            waitText("Private fixture message for user-1")
            navigate(scenario,"/wrapper-file-test")
            waitText("Selected file handoffs")
            device.pressBack()
            waitText("Private fixture message for user-1")
            navigate(scenario,"/files")
            waitText("Files")
            scenario.recreate()
            waitText("Files")
            scenario.onActivity {
                assertTrue(requireNotNull(view(it.findViewById(android.R.id.content))).url!!.startsWith(origin+"/files"))
            }
        }
    }

    @Test fun g_coldNotificationIntentOpensTheSavedNativeConversation() {
        origin
        ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java)
            .putExtra("clara.notification",true)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)).use { scenario ->
            val deadline=android.os.SystemClock.elapsedRealtime()+30000
            var destination: String?=null
            while(destination != origin+"/chat?session=system_notifications" && android.os.SystemClock.elapsedRealtime()<deadline) {
                scenario.onActivity { destination=view(it.findViewById(android.R.id.content))?.url }
                Thread.sleep(100)
            }
            assertEquals(origin+"/chat?session=system_notifications",destination)
        }
    }

    @Test fun h_oldRegistrationReplyCannotRestoreThePreviousPairingBinding() {
        origin
        val prefs=PushNotifications.preferences(context)
        device.executeShellCommand("pm grant clara.app android.permission.POST_NOTIFICATIONS")
        launch().use { scenario ->
            waitText("Private fixture message for user-1")
            // Use a controlled FID: this exercises real WorkManager/native HTTP
            // without asking Firebase to register or sending a notification.
            assertTrue(prefs.edit().putBoolean("enabled",true).putString("fid","wrapper_fixture_installation").remove("binding").commit())
            control("push?command=hold")
            fun bindings()=JSONObject(control("push?command=status")).getJSONArray("bindings")
            fun waitBindings(count: Int) {
                val deadline=android.os.SystemClock.elapsedRealtime()+30000
                while(bindings().length()<count && android.os.SystemClock.elapsedRealtime()<deadline) Thread.sleep(100)
                assertEquals(count,bindings().length())
            }
            try {
                PushNotifications.enqueue(context)
                waitBindings(1)
                pairViaLink(scenario,"user-2")
                assertFalse(prefs.contains("binding"))
                control("push?command=release&index=0")
                waitBindings(2)
                assertFalse("The old accepted response crossed the pairing boundary",prefs.contains("binding"))
                control("push?command=release&index=1")
                val expected=bindings().getString(1)
                val deadline=android.os.SystemClock.elapsedRealtime()+30000
                while(prefs.getString("binding",null)!=expected && android.os.SystemClock.elapsedRealtime()<deadline) Thread.sleep(100)
                assertEquals(expected,prefs.getString("binding",null))
            } finally {
                control("push?command=stop")
                assertTrue(prefs.edit().putBoolean("enabled",false).remove("binding").commit())
            }
        }
    }

}
