package com.growpefy.app;

import android.app.Notification;
import android.content.Intent;
import android.view.Gravity;
import android.view.View;
import android.webkit.CookieManager;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;
import androidx.biometric.BiometricPrompt;
import androidx.core.content.ContextCompat;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.media.AudioAttributes;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.webkit.WebView;
import androidx.activity.OnBackPressedCallback;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private long pausedAt = 0;
    private boolean locked = false;
    private View lockView;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(AppLockPlugin.class);
        super.onCreate(savedInstanceState);
        createChannels();
        WebView wv = getBridge() != null ? getBridge().getWebView() : null;
        if (wv != null) {
            // Sounds on the App settings page play without an extra tap
            wv.getSettings().setMediaPlaybackRequiresUserGesture(false);
            // The website reads the app version from here (to offer an update)
            wv.getSettings().setUserAgentString(wv.getSettings().getUserAgentString().replace("GrowpefyApp", "GrowpefyApp/" + BuildConfig.VERSION_CODE));
        }
        handleLogin(getIntent());
        if (AppLockPlugin.enabled(this) && AppLockPlugin.available(this)) lock();
        // The app sits below the status bar (time, battery, signal stay visible), green bar with white icons
        WindowCompat.setDecorFitsSystemWindows(getWindow(), true);
        getWindow().setStatusBarColor(0xFF0B5D4B);
        getWindow().getDecorView().setBackgroundColor(0xFF0B5D4B); // the strip behind the status bar
        getWindow().setNavigationBarColor(0xFFFFFFFF);
        WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        bars.setAppearanceLightStatusBars(false);
        bars.setAppearanceLightNavigationBars(true);

        // Back button: go back in the dashboard; leave the app only from the first page
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView web = getBridge() != null ? getBridge().getWebView() : null;
                if (web != null && web.canGoBack()) web.goBack();
                else moveTaskToBack(true);
            }
        });
    }

    @Override
    public void onPause() {
        super.onPause();
        pausedAt = System.currentTimeMillis();
        CookieManager.getInstance().flush(); // keep the login when the app is closed
    }

    @Override
    public void onResume() {
        super.onResume();
        // Back after more than a minute away: ask for the fingerprint again
        if (!locked && pausedAt > 0 && System.currentTimeMillis() - pausedAt > 60_000 && AppLockPlugin.enabled(this) && AppLockPlugin.available(this)) lock();
        else if (locked) prompt();
    }

    /** Covers the app until the fingerprint / face / screen lock is confirmed. */
    private void lock() {
        locked = true;
        if (lockView == null) {
            LinearLayout box = new LinearLayout(this);
            box.setOrientation(LinearLayout.VERTICAL);
            box.setGravity(Gravity.CENTER);
            box.setBackgroundColor(0xFF0B5D4B);
            box.setClickable(true);
            ImageView logo = new ImageView(this);
            logo.setImageResource(R.mipmap.ic_launcher_round);
            box.addView(logo, new LinearLayout.LayoutParams(dp(84), dp(84)));
            TextView t = new TextView(this);
            t.setText("Growpefy is locked");
            t.setTextColor(0xFFFFFFFF);
            t.setTextSize(20);
            t.setPadding(0, dp(18), 0, dp(6));
            box.addView(t);
            Button b = new Button(this);
            b.setText("Unlock");
            b.setOnClickListener(v -> prompt());
            box.addView(b);
            lockView = box;
            addContentView(lockView, new FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        }
        lockView.setVisibility(View.VISIBLE);
        lockView.bringToFront();
        prompt();
    }

    private void unlock() {
        locked = false;
        if (lockView != null) lockView.setVisibility(View.GONE);
    }

    private boolean prompting = false;
    private void prompt() {
        if (prompting) return;
        prompting = true;
        BiometricPrompt p = new BiometricPrompt(this, ContextCompat.getMainExecutor(this), new BiometricPrompt.AuthenticationCallback() {
            @Override public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult result) { prompting = false; unlock(); }
            @Override public void onAuthenticationError(int code, CharSequence msg) { prompting = false; }
            @Override public void onAuthenticationFailed() { }
        });
        p.authenticate(AppLockPlugin.info("Unlock Growpefy", "Use your fingerprint, face or screen lock"));
    }

    private int dp(int v) { return Math.round(v * getResources().getDisplayMetrics().density); }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        handleLogin(intent);
    }

    /** growpefy://login?code=... from the browser after Google login: finish the login inside the app. */
    private void handleLogin(Intent intent) {
        if (intent == null || intent.getData() == null) return;
        Uri d = intent.getData();
        if (!"growpefy".equals(d.getScheme()) || !"login".equals(d.getHost())) return;
        String code = d.getQueryParameter("code");
        WebView web = getBridge() != null ? getBridge().getWebView() : null;
        if (code == null || web == null) return;
        web.post(() -> web.loadUrl("https://growpefy.com/auth/app-login?code=" + Uri.encode(code)));
    }

    /** One channel per sound (Android fixes a channel's sound), plus "quiet" for quiet hours.
     *  The server picks the channel from this phone's App settings. Ids: o_ = new order, d_ = delivered, a_ = alert. */
    private void createChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm == null) return;
        for (String old : new String[] { "orders", "deliveries", "alerts" }) nm.deleteNotificationChannel(old);
        AudioAttributes audio = new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_NOTIFICATION_EVENT)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build();
        String[][] list = {
            { "o_sale", "New order · Sale", "order_sale" }, { "d_ding", "Delivered · Order ding", "delivered_ding" }, { "a_emergency", "Alert · Emergency", "alert_emergency" },
            { "o_chime", "New order · Chime", "order_chime" }, { "o_pop", "New order · Pop", "order_pop" }, { "o_bell", "New order · Desk bell", "order_bell" },
            { "d_coins", "Delivered · Coins", "delivered_coins" }, { "d_kaching", "Delivered · Ka-ching", "delivered_kaching" }, { "d_celebrate", "Delivered · Celebrate", "delivered_celebrate" },
            { "a_siren", "Alert · Siren", "alert_siren" }, { "a_alarm", "Alert · Alarm", "alert_alarm" }, { "a_horn", "Alert · Two-tone", "alert_horn" },
        };
        for (String[] c : list) {
            NotificationChannel ch = new NotificationChannel(c[0], c[1], NotificationManager.IMPORTANCE_HIGH);
            int raw = getResources().getIdentifier(c[2], "raw", getPackageName());
            ch.setSound(Uri.parse("android.resource://" + getPackageName() + "/" + raw), audio);
            ch.enableVibration(true);
            ch.setVibrationPattern(c[0].startsWith("a_") ? new long[] { 0, 400, 200, 400, 200, 400 } : new long[] { 0, 250, 120, 250 });
            ch.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            ch.setShowBadge(true);
            if (c[0].startsWith("a_")) ch.setBypassDnd(true);
            nm.createNotificationChannel(ch);
        }
        NotificationChannel quiet = new NotificationChannel("quiet", "Quiet hours (no sound)", NotificationManager.IMPORTANCE_LOW);
        quiet.setSound(null, null);
        nm.createNotificationChannel(quiet);
    }
}
