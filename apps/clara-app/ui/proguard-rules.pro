# Tor is loaded as an Android service with JNI entry points and control classes
# reached by the embedded runtime. Keep that boundary stable under R8.
-keep class org.torproject.jni.** { *; }
-keep class net.freehaven.tor.control.** { *; }

# Tesseract's Java wrapper is called through JNI in both directions. Keep the
# wrapper API stable so an optimized release cannot rename native callbacks or
# result-iterator methods that libtesseract resolves at runtime.
-keep class com.googlecode.tesseract.android.** { *; }

# Preserve names used by native method lookup while still allowing the rest of
# the application and its dependencies to be optimized.
-keepclasseswithmembernames,includedescriptorclasses class * {
	native <methods>;
}
