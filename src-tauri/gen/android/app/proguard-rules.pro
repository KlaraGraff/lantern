# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# If your project uses WebView with JS, uncomment the following
# and specify the fully qualified class name to the JavaScript interface
# class:
#-keepclassmembers class fqcn.of.javascript.interface.for.webview {
#   public *;
#}

# Uncomment this to preserve the line number information for
# debugging stack traces.
#-keepattributes SourceFile,LineNumberTable

# If you keep the line number information, uncomment this to
# hide the original source file name.
#-renamesourcefileattribute SourceFile
# JNI-only: src-tauri/src/platform/android/tls.rs calls into it, R8 cannot see that.
-keep, includedescriptorclasses class org.rustls.platformverifier.** { *; }
# The page calls MainActivity.Bridge through addJavascriptInterface; R8 cannot see that.
-keepclassmembers class com.klaragraff.lantern.MainActivity$Bridge {
  @android.webkit.JavascriptInterface <methods>;
}
