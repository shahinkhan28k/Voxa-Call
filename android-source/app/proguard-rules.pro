-keepclassmembers class com.claro.app.MainActivity$ClaroAndroidBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class com.claro.app.ClaroApplication { *; }
-keep class com.claro.app.notifications.ClaroFirebaseMessagingService { *; }
-keepattributes *Annotation*
