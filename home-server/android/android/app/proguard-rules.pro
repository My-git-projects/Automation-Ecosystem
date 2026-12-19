# ProGuard/R8 rules for the home-server app (release builds are minified).
# Capacitor loads plugins and bridge classes reflectively by name, so the
# framework and our plugins must survive shrinking untouched.

# Capacitor framework + plugins (registered by class name at runtime).
-keep class com.getcapacitor.** { *; }
-keep @com.getcapacitor.annotation.CapacitorPlugin class * { *; }
-keepclassmembers class * {
    @com.getcapacitor.PluginMethod public *;
}

# Our native plugins, receivers and bridge client (referenced from
# AndroidManifest.xml or registerPlugin(Class) / annotations).
-keep class com.family.homeserver.** { *; }

# Cordova compatibility layer shipped with Capacitor.
-keep class org.apache.cordova.** { *; }
-keep class org.apache.** { *; }

# WebView JavaScript interfaces (none today, but keep the attribute safe).
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}

# Keep annotations + generic signatures used by reflection.
-keepattributes *Annotation*, Signature, InnerClasses, EnclosingMethod

# Do not warn about optional dependencies pulled in by AndroidX.
-dontwarn javax.annotation.**
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**
# Compile-time-only annotations referenced by Tink (via security-crypto).
-dontwarn com.google.errorprone.annotations.**
