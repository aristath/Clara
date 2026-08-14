package com.aristath.clara;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

public class ClaraUnitTest {

    @Test
    public void testPackageMatchesClaraNamespace() {
        assertEquals("com.aristath.clara", ClaraUnitTest.class.getPackage().getName());
    }
}
