package com.growpefy.app;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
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

    /** "orders" (new orders) and "deliveries" channels: high importance so they pop up with sound. */
    private void createChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm == null) return;
        AudioAttributes audio = new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_NOTIFICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build();
        NotificationChannel orders = new NotificationChannel("orders", "New orders", NotificationManager.IMPORTANCE_HIGH);
        orders.setDescription("A new order comes in");
        orders.setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION), audio);
        orders.enableVibration(true);
        NotificationChannel delivered = new NotificationChannel("deliveries", "Deliveries", NotificationManager.IMPORTANCE_HIGH);
        delivered.setDescription("An order gets delivered");
        delivered.setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION), audio);
        delivered.enableVibration(true);
        NotificationChannel alerts = new NotificationChannel("alerts", "Alerts", NotificationManager.IMPORTANCE_HIGH);
        alerts.setDescription("Urgent alerts, like a customer who wants a cancelled order back");
        nm.createNotificationChannel(orders);
        nm.createNotificationChannel(delivered);
        nm.createNotificationChannel(alerts);
    }
}
