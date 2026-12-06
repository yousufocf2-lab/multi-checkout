package com.growpefy.app;

import android.content.Context;
import android.content.SharedPreferences;
import androidx.biometric.BiometricManager;
import androidx.biometric.BiometricPrompt;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/** Fingerprint / face lock for the app: the website's App settings turns it on and off. */
@CapacitorPlugin(name = "AppLock")
public class AppLockPlugin extends Plugin {
    // Android 11+: fingerprint/face or the screen lock; older phones: fingerprint/face only
    static final int AUTH = android.os.Build.VERSION.SDK_INT >= 30
        ? BiometricManager.Authenticators.BIOMETRIC_WEAK | BiometricManager.Authenticators.DEVICE_CREDENTIAL
        : BiometricManager.Authenticators.BIOMETRIC_WEAK;

    static BiometricPrompt.PromptInfo info(String title, String subtitle) {
        BiometricPrompt.PromptInfo.Builder b = new BiometricPrompt.PromptInfo.Builder().setTitle(title).setSubtitle(subtitle).setAllowedAuthenticators(AUTH);
        if (android.os.Build.VERSION.SDK_INT < 30) b.setNegativeButtonText("Cancel");
        return b.build();
    }

    static SharedPreferences prefs(Context c) { return c.getSharedPreferences("applock", Context.MODE_PRIVATE); }
    static boolean enabled(Context c) { return prefs(c).getBoolean("on2", false); }
    static boolean available(Context c) { return BiometricManager.from(c).canAuthenticate(AUTH) == BiometricManager.BIOMETRIC_SUCCESS; }

    @PluginMethod
    public void status(PluginCall call) {
        JSObject r = new JSObject();
        r.put("available", available(getContext()));
        r.put("enabled", enabled(getContext()));
        call.resolve(r);
    }

    /** Turns the lock on after one successful fingerprint, or off. */
    @PluginMethod
    public void set(PluginCall call) {
        boolean on = Boolean.TRUE.equals(call.getBoolean("enabled", false));
        if (!on) {
            prefs(getContext()).edit().putBoolean("on2", false).apply();
            status(call);
            return;
        }
        if (!available(getContext())) { call.reject("Set up a fingerprint or screen lock on this phone first."); return; }
        getActivity().runOnUiThread(() -> {
            BiometricPrompt p = new BiometricPrompt(getActivity(), ContextCompat.getMainExecutor(getContext()), new BiometricPrompt.AuthenticationCallback() {
                @Override public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult result) {
                    prefs(getContext()).edit().putBoolean("on2", true).apply();
                    status(call);
                }
                @Override public void onAuthenticationError(int code, CharSequence msg) { call.reject(String.valueOf(msg)); }
            });
            p.authenticate(info("Turn on fingerprint lock", "Confirm it's you"));
        });
    }
}
