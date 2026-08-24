# Tor is loaded as an Android service with JNI entry points and control classes
# reached by the embedded runtime. Keep that boundary stable under R8.
-keep class org.torproject.jni.** { *; }
-keep class net.freehaven.tor.control.** { *; }

# Preserve names used by native method lookup while still allowing the rest of
# the application and its dependencies to be optimized.
-keepclasseswithmembernames,includedescriptorclasses class * {
	native <methods>;
}
