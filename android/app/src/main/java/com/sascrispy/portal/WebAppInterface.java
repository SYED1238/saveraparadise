package com.sascrispy.portal;

import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.AudioManager;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.Vibrator;
import android.webkit.JavascriptInterface;

import androidx.core.app.ActivityCompat;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

public class WebAppInterface {

    private final Context context;
    public static final String CHANNEL_ID_ORDERS = "sas_orders_channel_v5";
    public static final String CHANNEL_NAME_ORDERS = "Savera Paradise Orders & Critical Alerts";

    public WebAppInterface(Context context) {
        this.context = context;
        OrderMonitorService.registerAppContext(context);
        createNotificationChannel();
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID_ORDERS,
                CHANNEL_NAME_ORDERS,
                NotificationManager.IMPORTANCE_HIGH // HIGH importance creates heads-up banner popup (like WhatsApp)
            );
            channel.setDescription("Critical kitchen order alarms and delivery partner dispatch alerts");
            channel.enableLights(true);
            channel.enableVibration(true);
            channel.setVibrationPattern(new long[]{0, 500, 250, 500, 250, 700});
            channel.setLockscreenVisibility(NotificationCompat.VISIBILITY_PUBLIC);
            channel.setShowBadge(true);
            channel.setBypassDnd(true);

            boolean isOwner = context.getPackageName().toLowerCase().contains("owner");
            if (!isOwner) {
                // Kitchen and Rider apps: sound is managed exclusively by startNativeAlarmLoop (Funk Criminal / Classic POS Chime)
                // Keep channel sound null to prevent phone's system alarm (night-time alarm) from firing
                channel.setSound(null, null);
            } else {
                Uri defaultSoundUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
                AudioAttributes audioAttributes = new AudioAttributes.Builder()
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                    .build();
                channel.setSound(defaultSoundUri, audioAttributes);
            }

            NotificationManager manager = context.getSystemService(NotificationManager.class);
            if (manager != null) {
                manager.createNotificationChannel(channel);
                try {
                    manager.deleteNotificationChannel("sas_orders_channel_v2");
                    manager.deleteNotificationChannel("sas_orders_channel_v3");
                    manager.deleteNotificationChannel("sas_orders_channel_v4");
                } catch (Exception ignored) {}
            }
        }
    }

    private boolean isCurrentOriginTrusted() {
        try {
            if (context instanceof MainActivity) {
                MainActivity act = (MainActivity) context;
                String currentUrl = act.getCurrentUrl();
                if (currentUrl != null && !currentUrl.isEmpty()) {
                    try {
                        Uri uri = Uri.parse(currentUrl);
                        String host = uri.getHost();
                        return MainActivity.isTrustedPortalHost(host);
                    } catch (Exception ignored) {}
                }
                // If URL is not yet established or blank, do not block native bridge calls
                return true;
            }
            return true;
        } catch (Throwable t) {
            return true;
        }
    }

    @JavascriptInterface
    public void showNotification(String title, String message, String tag, String soundType) {
        try {
            if (!isCurrentOriginTrusted()) return;

            NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager == null) return;

            // Urgent alarm alerts for Kitchen (new order) and Rider (parcel ready on counter)
            boolean isCustomAudio = "custom_r2".equals(soundType) || "silent_alarm".equals(soundType) || "kitchen_no_rider_reminder".equals(soundType);
            boolean isKitchenAlert = "kitchen_alarm".equals(soundType) ||
                                     "new_order".equals(soundType) ||
                                     "custom_r2".equals(soundType) ||
                                     (tag != null && (tag.startsWith("admin-order-") || tag.startsWith("corner-order-")));
            boolean isAlarmAlert = isKitchenAlert ||
                                   "rider_new_task".equals(soundType) ||
                                   "rider_alarm".equals(soundType) ||
                                   (tag != null && (tag.startsWith("rider-ready-") || 
                                                    tag.startsWith("rider-task-") ||
                                                    tag.startsWith("rider-")));

            boolean isRiderPkg = context.getPackageName() != null && context.getPackageName().toLowerCase().contains("rider");
            if (isRiderPkg && isAlarmAlert && !OrderMonitorService.isRiderOnDuty(context)) {
                return;
            }

            // Mark order notified in background service to prevent double alerting
            OrderMonitorService.markOrderNotified(tag);

            // Guard against re-firing native alarm notification if order alarm was already silenced while minimized
            if (isAlarmAlert && OrderMonitorService.isOrderAlarmAcknowledged(tag)) {
                return;
            }

            // Intent to bring MainActivity to the front on tap (and silence active alarm)
            Intent intent = new Intent(context, MainActivity.class);
            if (isAlarmAlert) {
                intent.setAction(OrderMonitorService.ACTION_STOP_ALARM);
                intent.putExtra("order_id", tag != null ? tag : "");
            }
            intent.setFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            
            int notifId = (tag != null && !tag.isEmpty())
                ? (tag.hashCode() & 0x7fffffff)
                : ((int) (System.currentTimeMillis() & 0x7fffffff));
            int reqSlot = notifId & 0x0FFFFFFF;

            int pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                pendingFlags |= PendingIntent.FLAG_IMMUTABLE;
            }
            PendingIntent pendingIntent = PendingIntent.getActivity(context, 0x10000000 | reqSlot, intent, pendingFlags);

            int priority;
            String category;
            Uri soundUri;

            if (isAlarmAlert) {
                priority = NotificationCompat.PRIORITY_MAX;
                category = NotificationCompat.CATEGORY_ALARM;
                if (isKitchenAlert) {
                    // Kitchen alarm audio is handled exclusively by startNativeAlarm loop (Funk Criminal / POS chime)
                    // Keep notification soundUri null to prevent phone's system alarm from firing simultaneously
                    soundUri = null;
                } else if (context.getPackageName().toLowerCase().contains("rider")) {
                    // Rider alarm audio is handled exclusively by startNativeAlarm loop (Procedural Classic Chime)
                    // Keep notification soundUri null to prevent phone's system alarm (night-time alarm) from firing
                    soundUri = null;
                } else {
                    soundUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM);
                    if (soundUri == null) {
                        soundUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE);
                    }
                    if (soundUri == null) {
                        soundUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
                    }
                }
            } else {
                priority = NotificationCompat.PRIORITY_HIGH;
                category = NotificationCompat.CATEGORY_EVENT;
                soundUri = isCustomAudio ? null : RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
            }

            NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_ID_ORDERS)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(title)
                .setContentText(message)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(message))
                .setPriority(priority)
                .setCategory(category)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setDefaults(NotificationCompat.DEFAULT_LIGHTS)
                .setAutoCancel(true)
                .setContentIntent(pendingIntent);

            if (isAlarmAlert) {
                if (soundUri != null) {
                    builder.setSound(soundUri, AudioManager.STREAM_ALARM);
                }
                builder.setVibrate(new long[]{0, 500, 250, 500, 250, 700});
                boolean isRider = context.getPackageName().toLowerCase().contains("rider");
                boolean isPlayStoreFlavor = context.getPackageName().toLowerCase().startsWith("com.foodbliz.");
                if (!isRider) {
                    if (!isPlayStoreFlavor) {
                        builder.setFullScreenIntent(pendingIntent, true);
                    }
                }

                Intent stopIntent = new Intent(context, OrderMonitorService.class);
                stopIntent.setAction(OrderMonitorService.ACTION_STOP_ALARM);
                stopIntent.putExtra("notif_id", notifId);
                stopIntent.putExtra("order_id", tag != null ? tag : "");
                PendingIntent stopPendingIntent = PendingIntent.getService(context, 0x20000000 | reqSlot, stopIntent, pendingFlags);
                if (isRider && tag != null && tag.startsWith("rider-ready-")) {
                    String acceptOrderId = tag.substring("rider-ready-".length()).trim();
                    if (!acceptOrderId.isEmpty()) {
                        Intent acceptIntent = new Intent(context, MainActivity.class);
                        acceptIntent.setAction(OrderMonitorService.ACTION_ACCEPT_ORDER);
                        acceptIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
                        acceptIntent.putExtra("order_id", acceptOrderId);
                        acceptIntent.putExtra("notif_id", notifId);
                        PendingIntent acceptPendingIntent = PendingIntent.getActivity(context, 0x30000000 | reqSlot, acceptIntent, pendingFlags);
                        builder.addAction(android.R.drawable.ic_input_add, "✅ Accept Order", acceptPendingIntent);
                    }
                }
                builder.addAction(android.R.drawable.ic_menu_close_clear_cancel, "🛑 Stop Alarm", stopPendingIntent);
                builder.setDeleteIntent(stopPendingIntent);
            } else {
                if (soundUri != null && !isCustomAudio) {
                    builder.setSound(soundUri);
                }
                builder.setVibrate(new long[]{0, 350, 200, 350, 200, 500});
            }

            Notification notif = builder.build();
            if (isAlarmAlert) {
                notif.flags |= Notification.FLAG_INSISTENT;
            }
            manager.notify(notifId, notif);

            if (isAlarmAlert) {
                OrderMonitorService.setLastAlertNotifId(notifId);
                OrderMonitorService.registerActiveAlertOrder(tag);
                // Start continuous looping MediaPlayer + repeating Vibrator waveform & acquire audio focus
                if (!OrderMonitorService.isAlarmRinging()) {
                    OrderMonitorService.registerAppContext(context);
                    OrderMonitorService.startNativeAlarm();
                }
            } else {
                // One-shot haptic vibration for non-alarm notifications (e.g. cash settled)
                Vibrator v = (Vibrator) context.getSystemService(Context.VIBRATOR_SERVICE);
                if (v != null && v.hasVibrator()) {
                    v.vibrate(new long[]{0, 350, 200, 350}, -1);
                }
            }
        } catch (Exception e) {
            e.printStackTrace();
        }
    }

    @JavascriptInterface
    public void startAlarm() {
        try {
            if (!isCurrentOriginTrusted()) return;
            OrderMonitorService.registerAppContext(context);
            if (context.getPackageName() != null &&
                context.getPackageName().toLowerCase().contains("rider") &&
                !OrderMonitorService.isRiderOnDuty(context)) {
                return;
            }
            OrderMonitorService.startNativeAlarm();
        } catch (Exception ignored) {}
    }

    @JavascriptInterface
    public void startTimedAlarm(int durationMs) {
        try {
            if (!isCurrentOriginTrusted()) return;
            OrderMonitorService.registerAppContext(context);
            if (context.getPackageName() != null &&
                context.getPackageName().toLowerCase().contains("rider") &&
                !OrderMonitorService.isRiderOnDuty(context)) {
                return;
            }
            long safeDurationMs = Math.max(1000L, Math.min(60000L, (long) durationMs));
            OrderMonitorService.startTimedNativeAlarm(safeDurationMs);
        } catch (Exception ignored) {}
    }

    @JavascriptInterface
    public boolean areNotificationsEnabled() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                if (ContextCompat.checkSelfPermission(context, android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                    return false;
                }
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
                return manager == null || manager.areNotificationsEnabled();
            }
            return true;
        } catch (Exception ignored) {
            return true;
        }
    }

    @JavascriptInterface
    public void openNotificationSettings() {
        try {
            if (!isCurrentOriginTrusted()) return;
            Intent intent = new Intent();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                intent.setAction(android.provider.Settings.ACTION_APP_NOTIFICATION_SETTINGS);
                intent.putExtra(android.provider.Settings.EXTRA_APP_PACKAGE, context.getPackageName());
            } else {
                intent.setAction(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
                intent.setData(Uri.parse("package:" + context.getPackageName()));
            }
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(intent);
        } catch (Exception ignored) {}
    }

    @JavascriptInterface
    public void requestNotificationPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && context instanceof Activity) {
            Activity activity = (Activity) context;
            if (ContextCompat.checkSelfPermission(activity, android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                ActivityCompat.requestPermissions(activity, new String[]{android.Manifest.permission.POST_NOTIFICATIONS}, 1002);
                return;
            }
        }
        if (!areNotificationsEnabled()) {
            openNotificationSettings();
        }
    }

    @JavascriptInterface
    public void triggerVibration() {
        try {
            if (OrderMonitorService.isAlarmActive()) {
                return; // Guard active continuous alarm waveform against premature cancellation
            }
            Vibrator v = (Vibrator) context.getSystemService(Context.VIBRATOR_SERVICE);
            if (v != null && v.hasVibrator()) {
                v.vibrate(new long[]{0, 300, 150, 300}, -1);
            }
        } catch (Exception ignored) {}
    }

    @JavascriptInterface
    public void stopAlarm() {
        try {
            if (!isCurrentOriginTrusted()) return;
            OrderMonitorService.stopNativeAlarm();
        } catch (Exception ignored) {}
    }

    @JavascriptInterface
    public void silenceAlarmWithoutAck() {
        try {
            if (!isCurrentOriginTrusted()) return;
            OrderMonitorService.stopNativeAlarm(false);
        } catch (Exception ignored) {}
    }

    @JavascriptInterface
    public boolean isBatteryOptimizationIgnored() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                android.os.PowerManager pm = (android.os.PowerManager) context.getSystemService(Context.POWER_SERVICE);
                return pm == null || pm.isIgnoringBatteryOptimizations(context.getPackageName());
            }
            return true;
        } catch (Exception ignored) {
            return true;
        }
    }

    @JavascriptInterface
    public void openBatteryOptimizationSettings() {
        try {
            if (!isCurrentOriginTrusted()) return;
            Intent intent = new Intent();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                intent.setAction(android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
            } else {
                intent.setAction(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
                intent.setData(Uri.parse("package:" + context.getPackageName()));
            }
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(intent);
        } catch (Exception e) {
            try {
                Intent fallback = new Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
                fallback.setData(Uri.parse("package:" + context.getPackageName()));
                fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(fallback);
            } catch (Exception ignored) {}
        }
    }

    @JavascriptInterface
    public boolean isAlarmRinging() {
        try {
            return OrderMonitorService.isAlarmRinging();
        } catch (Exception ignored) {
            return false;
        }
    }

    @JavascriptInterface
    public boolean isOrderAlarmAcknowledged(String orderId) {
        try {
            return OrderMonitorService.isOrderAlarmAcknowledged(orderId);
        } catch (Exception ignored) {
            return false;
        }
    }

    @JavascriptInterface
    public String getAcknowledgedAlarmIds() {
        try {
            return OrderMonitorService.getAcknowledgedAlarmIdsJson();
        } catch (Exception ignored) {
            return "[]";
        }
    }

    @JavascriptInterface
    public void acknowledgeOrderAlarm(String orderId) {
        try {
            if (!isCurrentOriginTrusted()) return;
            OrderMonitorService.markOrderAlarmAcknowledged(orderId);
        } catch (Exception ignored) {}
    }

    @JavascriptInterface
    public void clearAcknowledgedAlarms() {
        try {
            if (!isCurrentOriginTrusted()) return;
            OrderMonitorService.clearAcknowledgedAlarms();
        } catch (Exception ignored) {}
    }

    @JavascriptInterface
    public void clearOrderAlarmAck(String orderId) {
        try {
            if (!isCurrentOriginTrusted()) return;
            OrderMonitorService.clearOrderAlarmAcknowledged(context, orderId);
        } catch (Exception ignored) {}
    }

    @JavascriptInterface
    public boolean isNoRiderWaveAlerted(String orderId, long anchorMs, int wave) {
        try {
            if (!isCurrentOriginTrusted()) return false;
            return OrderMonitorService.isNoRiderWaveAlerted(context, orderId, anchorMs, wave);
        } catch (Exception ignored) {
            return false;
        }
    }

    @JavascriptInterface
    public void markNoRiderWaveAlerted(String orderId, long anchorMs, int wave) {
        try {
            if (!isCurrentOriginTrusted()) return;
            OrderMonitorService.markNoRiderWaveAlerted(context, orderId, anchorMs, wave);
        } catch (Exception ignored) {}
    }

    @JavascriptInterface
    public void setDutyStatus(boolean onDuty) {
        try {
            if (!isCurrentOriginTrusted()) return;
            OrderMonitorService.syncDutyServiceLifecycle(context, onDuty);
            MainActivity.onRiderDutyChanged(onDuty);
        } catch (Exception ignored) {}
    }

    @JavascriptInterface
    public void setKitchenAlarmMode(String mode) {
        try {
            if (!isCurrentOriginTrusted()) return;
            OrderMonitorService.setKitchenAlarmSoundMode(context, mode);
        } catch (Exception ignored) {}
    }

    @JavascriptInterface
    public String getKitchenAlarmMode() {
        try {
            return OrderMonitorService.getKitchenAlarmSoundMode(context);
        } catch (Exception ignored) {
            return "r2_custom";
        }
    }

    @JavascriptInterface
    public void setStaffAuthToken(String token) {
        try {
            if (!isCurrentOriginTrusted()) return;
            android.content.SharedPreferences prefs = context.getSharedPreferences("savera_kitchen_prefs", Context.MODE_PRIVATE);
            if (prefs != null) {
                if (token == null || token.trim().isEmpty()) {
                    prefs.edit().remove("active_staff_token").apply();
                } else {
                    prefs.edit().putString("active_staff_token", token.trim()).apply();
                }
            }
        } catch (Exception ignored) {}
    }

    @JavascriptInterface
    public void setCornerId(String cornerId) {
        try {
            if (!isCurrentOriginTrusted()) return;
            android.content.SharedPreferences prefs = context.getSharedPreferences("savera_kitchen_prefs", Context.MODE_PRIVATE);
            if (prefs != null) {
                if (cornerId == null || cornerId.trim().isEmpty()) {
                    prefs.edit().remove("active_corner_id").apply();
                    if (OrderMonitorService.isAlarmRinging()) {
                        OrderMonitorService.stopNativeAlarm(false);
                    }
                } else {
                    prefs.edit().putString("active_corner_id", cornerId.trim()).apply();
                    String pkg = context.getPackageName() != null ? context.getPackageName().toLowerCase() : "";
                    String savedBase = prefs.getString("saved_restaurant_base_url", null);
                    if (pkg.contains("corner") && savedBase != null && savedBase.startsWith("https://")) {
                        Intent serviceIntent = new Intent(context, OrderMonitorService.class);
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                            ContextCompat.startForegroundService(context, serviceIntent);
                        } else {
                            context.startService(serviceIntent);
                        }
                    }
                }
            }
        } catch (Exception ignored) {}
    }

    @JavascriptInterface
    public void setKitchenPollSecret(String secret) {
        try {
            if (!isCurrentOriginTrusted()) return;
            android.content.SharedPreferences prefs = context.getSharedPreferences("savera_kitchen_prefs", Context.MODE_PRIVATE);
            if (prefs != null) {
                if (secret == null || secret.trim().isEmpty()) {
                    prefs.edit().remove("kitchen_poll_secret").apply();
                } else {
                    prefs.edit().putString("kitchen_poll_secret", secret.trim()).apply();
                }
            }
        } catch (Exception ignored) {}
    }

    @JavascriptInterface
    public void setRestaurantBaseUrl(String baseUrl) {
        try {
            if (!isCurrentOriginTrusted()) return;
            if (baseUrl == null || baseUrl.trim().isEmpty()) return;
            String clean = baseUrl.trim().replaceAll("/+$", "");
            Uri parsed = Uri.parse(clean);
            if (!"https".equalsIgnoreCase(parsed.getScheme()) || !MainActivity.isTrustedPortalHost(parsed.getHost())) {
                return;
            }
            android.content.SharedPreferences prefs = context.getSharedPreferences("savera_kitchen_prefs", Context.MODE_PRIVATE);
            if (prefs != null) {
                prefs.edit().putString("saved_restaurant_base_url", clean).apply();
            }
            String pkg = context.getPackageName() != null ? context.getPackageName().toLowerCase() : "";
            if (pkg.contains("rider") && !OrderMonitorService.isRiderOnDuty(context)) {
                OrderMonitorService.cancelKeepAliveWatchdogs(context);
                return;
            }
            Intent serviceIntent = new Intent(context, OrderMonitorService.class);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ContextCompat.startForegroundService(context, serviceIntent);
            } else {
                context.startService(serviceIntent);
            }
        } catch (Exception ignored) {}
    }

    @JavascriptInterface
    public void clearRestaurantBaseUrl() {
        try {
            if (!isCurrentOriginTrusted()) return;
            android.content.SharedPreferences prefs = context.getSharedPreferences("savera_kitchen_prefs", Context.MODE_PRIVATE);
            if (prefs != null) {
                prefs.edit()
                    .remove("saved_restaurant_base_url")
                    .remove("active_staff_token")
                    .apply();
            }
            OrderMonitorService.clearRiderTripState(context);
            OrderMonitorService.cancelKeepAliveWatchdogs(context);
            OrderMonitorService.stopNativeAlarm();
            context.stopService(new Intent(context, OrderMonitorService.class));
        } catch (Exception ignored) {}
    }

    @JavascriptInterface
    public void updateRiderTripNotification(String tripJson) {
        try {
            if (!isCurrentOriginTrusted()) return;
            String pkg = context.getPackageName() != null ? context.getPackageName().toLowerCase() : "";
            if (!pkg.contains("rider")) return;
            OrderMonitorService.updateRiderTripState(context, tripJson);
        } catch (Exception ignored) {}
    }

    @JavascriptInterface
    public void clearRiderTripNotification() {
        try {
            if (!isCurrentOriginTrusted()) return;
            OrderMonitorService.clearRiderTripState(context);
        } catch (Exception ignored) {}
    }

    @JavascriptInterface
    public boolean isNativeApp() {
        return true;
    }

    @JavascriptInterface
    public boolean hasLocationPermission() {
        try {
            boolean fine = ContextCompat.checkSelfPermission(context, android.Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED;
            boolean coarse = ContextCompat.checkSelfPermission(context, android.Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
            return fine || coarse;
        } catch (Exception e) {
            return false;
        }
    }

    @JavascriptInterface
    public boolean isLocationEnabled() {
        try {
            android.location.LocationManager lm = (android.location.LocationManager) context.getSystemService(Context.LOCATION_SERVICE);
            if (lm == null) return false;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                return lm.isLocationEnabled();
            }
            return lm.isProviderEnabled(android.location.LocationManager.GPS_PROVIDER) ||
                   lm.isProviderEnabled(android.location.LocationManager.NETWORK_PROVIDER);
        } catch (Exception e) {
            return false;
        }
    }

    @JavascriptInterface
    public void requestEnableGps() {
        try {
            if (!isCurrentOriginTrusted()) return;
            MainActivity.triggerNativeGpsEnablePrompt();
        } catch (Exception ignored) {}
    }

    @JavascriptInterface
    public String getLastNativeLocationJson() {
        try {
            if (!isCurrentOriginTrusted()) return null;
            return MainActivity.getLastRiderNativeGpsJson();
        } catch (Exception ignored) {
            return null;
        }
    }

    @JavascriptInterface
    public void requestNativeLocationFix() {
        try {
            if (!isCurrentOriginTrusted()) return;
            MainActivity.triggerImmediateNativeLocationFix();
        } catch (Exception ignored) {}
    }

    @JavascriptInterface
    public int getAppVersionCode() {
        try {
            android.content.pm.PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                return (int) info.getLongVersionCode();
            }
            return info.versionCode;
        } catch (Exception ignored) {
            return 0;
        }
    }

    @JavascriptInterface
    public String getAppVersionName() {
        try {
            android.content.pm.PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            return info != null && info.versionName != null ? info.versionName : "";
        } catch (Exception ignored) {
            return "";
        }
    }

    @JavascriptInterface
    public void checkPlayStoreUpdate() {
        try {
            if (!isCurrentOriginTrusted()) return;
            MainActivity.triggerPlayStoreUpdateCheck();
        } catch (Exception ignored) {}
    }

    @JavascriptInterface
    public void reloadApp() {
        try {
            if (!isCurrentOriginTrusted()) return;
            if (context instanceof Activity) {
                ((Activity) context).runOnUiThread(() -> {
                    if (context instanceof MainActivity) {
                        ((MainActivity) context).reloadPortalWebView();
                    }
                });
            }
        } catch (Exception ignored) {}
    }

    @JavascriptInterface
    public void openExternalUrl(String url) {
        if (url == null) return;
        String trimmed = url.trim();
        if (!trimmed.startsWith("https://") && !trimmed.startsWith("http://")) return;
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(trimmed));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(intent);
        } catch (Exception e) {
            e.printStackTrace();
        }
    }
}
