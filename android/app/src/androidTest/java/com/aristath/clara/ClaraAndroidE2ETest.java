package com.aristath.clara;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.filters.LargeTest;
import androidx.test.platform.app.InstrumentationRegistry;
import org.junit.Test;
import org.junit.runner.RunWith;

@LargeTest
@RunWith(AndroidJUnit4.class)
public class ClaraAndroidE2ETest {

    @Test
    public void appContextUsesClaraPackage() {
        Context appContext = InstrumentationRegistry.getInstrumentation().getTargetContext();

        assertEquals("com.aristath.clara", appContext.getPackageName());
    }

    @Test
    public void launchesMainActivity() {
        Context appContext = InstrumentationRegistry.getInstrumentation().getTargetContext();
        Intent intent = new Intent(appContext, MainActivity.class);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);

        Activity activity = InstrumentationRegistry.getInstrumentation().startActivitySync(intent);
        try {
            assertEquals("com.aristath.clara", activity.getPackageName());
            assertFalse(activity.isFinishing());
        } finally {
            activity.finish();
        }
    }
}
