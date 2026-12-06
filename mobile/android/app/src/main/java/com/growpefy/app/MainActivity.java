package com.growpefy.app;

import android.app.Notification;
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
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        createChannels();
        // Sounds on the App settings page play without an extra tap
        if (getBridge() != null && getBridge().getWebView() != null) getBridge().getWebView().getSettings().setMediaPlaybackRequiresUserGesture(false);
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
