package com.sascrispy.portal;

import android.annotation.SuppressLint;
import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.content.res.AssetFileDescriptor;
import android.graphics.Color;
import android.graphics.drawable.Icon;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.AudioTrack;
import android.media.MediaPlayer;
import android.media.Ringtone;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.provider.Settings;
import android.util.Log;
import android.widget.RemoteViews;

import androidx.annotation.Nullable;
import androidx.annotation.RequiresApi;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * High-reliability native background Foreground Service.
 * Continuously polls Supabase REST API every 4 seconds independently of WebView.
 * Triggers instant heads-up popup notifications with sound & vibration even when:
 * 1. App is minimized / backgrounded
 * 2. Screen is locked
 * 3. App is swiped away / closed from recent tasks
 */
public class OrderMonitorService extends Service {

    private static final String TAG = "OrderMonitorService";
    public static final String CHANNEL_ID_SERVICE = "sas_service_channel";
    public static final String CHANNEL_ID_ALERTS = "sas_orders_channel_v5";
    public static final String ACTION_STOP_ALARM = "com.sascrispy.portal.ACTION_STOP_ALARM";
    public static final String ACTION_ACCEPT_ORDER = "com.sascrispy.portal.ACTION_ACCEPT_ORDER";
    public static final String ACTION_DISMISS_REMINDER = "com.sascrispy.portal.ACTION_DISMISS_REMINDER";
    private static final int SERVICE_NOTIFICATION_ID = 1001;
    private static final long ALARM_AUTO_STOP_MS = 3 * 60 * 1000L;
    private static final String PREF_RIDER_TRIP_JSON = "rider_trip_state_json";
    private static final String EXTRA_REQUEST_PROMOTED_ONGOING = "android.requestPromotedOngoing";

    private static final Object alarmLock = new Object();
    private static MediaPlayer alarmPlayer = null;
    private static Ringtone activeRingtone = null;
    private static Vibrator activeVibrator = null;
    private static Handler alarmTimeoutHandler = null;
    private static Runnable alarmTimeoutRunnable = null;
    private static volatile int lastAlertNotifId = -1;

    // Audio Focus & Alarm Volume Management (Ducks/pauses background media e.g. YouTube)
    private static AudioManager audioManager = null;
    private static AudioFocusRequest audioFocusRequest = null;
    private static int originalAlarmVolume = -1;
    private static android.os.PowerManager.WakeLock activeAlarmWakeLock = null;

    // Procedural AudioTrack Siren Synthesizer (Zero-dependency fallback if device ringtones fail)
    private static volatile boolean isSirenRunning = false;
    private static Thread sirenThread = null;
    private static volatile AudioTrack sirenAudioTrack = null;

    private static final String CLOUDFLARE_ENDPOINT = 
        "https://saveraparadise.foodbliz.in/api/order-action?action=kitchen_poll";

    private boolean isMultiTenantFoodBlizApp() {
        return getPackageName().toLowerCase().startsWith("com.foodbliz.");
    }

    private static final long NO_RIDER_REMINDER_INTERVAL_MS = 5 * 60 * 1000L;
    private static final int NO_RIDER_MAX_WAVES = 5;
    private static final long KITCHEN_NO_RIDER_ALARM_DURATION_MS = 10 * 1000L;

    private static final Set<String> knownOrderIds = Collections.synchronizedSet(new LinkedHashSet<>());
    private static final Set<String> notifiedReadyIds = Collections.synchronizedSet(new LinkedHashSet<>());
    private static final Set<String> acknowledgedAlarmIds = Collections.synchronizedSet(new LinkedHashSet<>());
    private static final Set<String> activeRingingOrderIds = Collections.synchronizedSet(new LinkedHashSet<>());
    private static final Set<String> alertedNoRiderWaves = Collections.synchronizedSet(new LinkedHashSet<>());
    private static final Set<String> activeNoRiderNotifOrders = Collections.synchronizedSet(new LinkedHashSet<>());
    private static volatile boolean noRiderWavesLoaded = false;
    private static final Set<Integer> activeAlertNotifIds = Collections.synchronizedSet(new LinkedHashSet<>());
    private static volatile String lastAlertOrderId = "";
    private static volatile boolean pendingWebAlarmStopSync = false;
    private static volatile OrderMonitorService activeInstance = null;
    private static volatile Context appContextRef = null;
    private static volatile boolean isAppInForeground = false;
    private static volatile long lastAlarmStartedElapsedMs = 0L;
    private static volatile String lastFailedRefreshToken = "";

    public static void registerAppContext(Context ctx) {
        if (ctx != null) {
            appContextRef = ctx.getApplicationContext();
        }
    }

    public static boolean isServiceRunning() {
        OrderMonitorService instance = activeInstance;
        return instance != null && instance.isRunning;
    }

    public static void setLastAlertNotifId(int notifId) {
        lastAlertNotifId = notifId;
        if (notifId != -1) {
            activeAlertNotifIds.add(notifId);
        }
    }

    private static String stripNotificationPrefix(String rawTag) {
        if (rawTag == null) return "";
        String normalized = rawTag.trim();
        String[] prefixes = new String[] {
            "admin-order-", "admin-dispatched-", "admin-delivered-", "admin-undelivered-", "admin-overdue-",
            "corner-order-",
            "rider-ready-", "rider-task-", "rider-", "customer-accepted-", "customer-cooking-", "customer-dispatched-",
            "customer-delivered-", "customer-cancelled-", "customer-undelivered-", "order-"
        };
        for (String p : prefixes) {
            if (normalized.startsWith(p)) {
                normalized = normalized.substring(p.length());
                break;
            }
        }
        return normalized.trim();
    }

    private static void addNormalizedOrderIdVariants(Set<String> targetSet, String rawOrderId) {
        if (targetSet == null || rawOrderId == null) return;
        String rawTag = rawOrderId.trim();
        if (rawTag.isEmpty()) return;
        targetSet.add(rawTag);
        String normalized = stripNotificationPrefix(rawTag);
        if (!normalized.isEmpty()) {
            String bareId = normalized.startsWith("#") ? normalized.substring(1).trim() : normalized;
            if (!bareId.isEmpty()) {
                String hashId = "#" + bareId;
                targetSet.add(normalized);
                targetSet.add(bareId);
                targetSet.add(hashId);
            }
        }
    }

    private static boolean removeNormalizedOrderIdVariants(Set<String> targetSet, String rawOrderId) {
        if (targetSet == null || rawOrderId == null) return false;
        String rawTag = rawOrderId.trim();
        if (rawTag.isEmpty()) return false;
        boolean changed = targetSet.remove(rawTag);
        String normalized = stripNotificationPrefix(rawTag);
        if (!normalized.isEmpty()) {
            String bareId = normalized.startsWith("#") ? normalized.substring(1).trim() : normalized;
            if (!bareId.isEmpty()) {
                String hashId = "#" + bareId;
                changed |= targetSet.remove(normalized);
                changed |= targetSet.remove(bareId);
                changed |= targetSet.remove(hashId);
            }
        }
        return changed;
    }

    public static void registerActiveAlertOrder(String orderId) {
        if (orderId == null || orderId.trim().isEmpty()) return;
        lastAlertOrderId = orderId.trim();
        addNormalizedOrderIdVariants(activeRingingOrderIds, orderId);
    }

    public static void markOrderAlarmAcknowledged(String orderId) {
        if (orderId == null || orderId.trim().isEmpty()) return;
        addNormalizedOrderIdVariants(acknowledgedAlarmIds, orderId);
        String normalized = stripNotificationPrefix(orderId);
        String bareId = normalized.startsWith("#") ? normalized.substring(1).trim() : normalized;
        synchronized (activeRingingOrderIds) {
            activeRingingOrderIds.remove(orderId.trim());
            if (!bareId.isEmpty()) {
                activeRingingOrderIds.remove(bareId);
                activeRingingOrderIds.remove("#" + bareId);
            }
        }
        if (activeInstance != null) {
            activeInstance.saveKnownOrdersToStorage();
        }
    }

    public static void acknowledgeAllActiveAlarms() {
        if (lastAlertOrderId != null && !lastAlertOrderId.isEmpty()) {
            addNormalizedOrderIdVariants(acknowledgedAlarmIds, lastAlertOrderId);
            lastAlertOrderId = "";
        }
        synchronized (activeRingingOrderIds) {
            for (String id : activeRingingOrderIds) {
                addNormalizedOrderIdVariants(acknowledgedAlarmIds, id);
            }
            activeRingingOrderIds.clear();
        }
        OrderMonitorService instance = activeInstance;
        if (instance != null && !instance.isRiderApp) {
            synchronized (knownOrderIds) {
                for (String id : knownOrderIds) {
                    addNormalizedOrderIdVariants(acknowledgedAlarmIds, id);
                }
            }
        }
        if (!isAppInForeground) {
            pendingWebAlarmStopSync = true;
        }
        if (instance != null) {
            instance.saveKnownOrdersToStorage();
        }
    }

    public static boolean isOrderAlarmAcknowledged(String orderId) {
        if (orderId == null || orderId.trim().isEmpty()) return false;
        String rawTag = orderId.trim();
        if (acknowledgedAlarmIds.contains(rawTag)) return true;
        String normalized = stripNotificationPrefix(rawTag);
        if (normalized.isEmpty()) return false;
        String bareId = normalized.startsWith("#") ? normalized.substring(1).trim() : normalized;
        String hashId = "#" + bareId;
        return acknowledgedAlarmIds.contains(normalized) ||
               acknowledgedAlarmIds.contains(bareId) ||
               acknowledgedAlarmIds.contains(hashId);
    }

    public static String getAcknowledgedAlarmIdsJson() {
        try {
            JSONArray arr = new JSONArray();
            synchronized (acknowledgedAlarmIds) {
                for (String id : acknowledgedAlarmIds) {
                    if (id != null && !id.isEmpty()) {
                        arr.put(id);
                    }
                }
            }
            return arr.toString();
        } catch (Exception ignored) {
            return "[]";
        }
    }

    public static void clearAcknowledgedAlarms() {
        acknowledgedAlarmIds.clear();
        activeRingingOrderIds.clear();
        knownOrderIds.clear();
        notifiedReadyIds.clear();
        alertedNoRiderWaves.clear();
        lastAlertOrderId = "";
        pendingWebAlarmStopSync = false;
        if (activeInstance != null) {
            activeInstance.saveKnownOrdersToStorage();
        }
    }

    public static void clearOrderAlarmAcknowledged(@Nullable Context ctx, @Nullable String orderId) {
        if (orderId == null || orderId.trim().isEmpty()) return;
        removeNormalizedOrderIdVariants(acknowledgedAlarmIds, orderId);
        removeNormalizedOrderIdVariants(notifiedReadyIds, orderId);
        if (activeInstance != null) {
            activeInstance.saveKnownOrdersToStorage();
        } else if (ctx != null) {
            try {
                SharedPreferences prefs = ctx.getApplicationContext().getSharedPreferences("sas_monitor_prefs", Context.MODE_PRIVATE);
                Set<String> boundedReady = new LinkedHashSet<>();
                synchronized (notifiedReadyIds) { boundedReady.addAll(notifiedReadyIds); }
                Set<String> boundedAck = new LinkedHashSet<>();
                synchronized (acknowledgedAlarmIds) { boundedAck.addAll(acknowledgedAlarmIds); }
                prefs.edit()
                    .putStringSet("ready_ids", boundedReady)
                    .putStringSet("acknowledged_alarm_ids", boundedAck)
                    .apply();
            } catch (Exception ignored) {}
        }
    }

    private static void ensureNoRiderWavesLoaded(@Nullable Context ctx) {
        if (noRiderWavesLoaded) return;
        Context effectiveCtx = ctx != null ? ctx.getApplicationContext() : appContextRef;
        if (effectiveCtx == null) return;
        try {
            SharedPreferences prefs = effectiveCtx.getSharedPreferences("sas_monitor_prefs", Context.MODE_PRIVATE);
            Set<String> savedWaves = prefs.getStringSet("no_rider_waves", null);
            if (savedWaves != null && !savedWaves.isEmpty()) {
                alertedNoRiderWaves.addAll(savedWaves);
            }
            noRiderWavesLoaded = true;
        } catch (Exception ignored) {}
    }

    private static String buildNoRiderWaveKey(@Nullable String orderId, long anchorMs, int wave) {
        if (orderId == null || orderId.trim().isEmpty() || anchorMs <= 0L || wave <= 0) return "";
        String normalized = stripNotificationPrefix(orderId);
        if (normalized.isEmpty()) return "";
        String bareId = normalized.startsWith("#") ? normalized.substring(1).trim() : normalized;
        if (bareId.isEmpty()) return "";
        return bareId + ":" + anchorMs + ":" + wave;
    }

    public static boolean isNoRiderWaveAlerted(@Nullable Context ctx, @Nullable String orderId, long anchorMs, int wave) {
        ensureNoRiderWavesLoaded(ctx);
        String key = buildNoRiderWaveKey(orderId, anchorMs, wave);
        return !key.isEmpty() && alertedNoRiderWaves.contains(key);
    }

    public static void markNoRiderWaveAlerted(@Nullable Context ctx, @Nullable String orderId, long anchorMs, int wave) {
        ensureNoRiderWavesLoaded(ctx);
        String key = buildNoRiderWaveKey(orderId, anchorMs, wave);
        if (key.isEmpty()) return;
        synchronized (alertedNoRiderWaves) {
            alertedNoRiderWaves.add(key);
            while (alertedNoRiderWaves.size() > 200) {
                String first = alertedNoRiderWaves.iterator().next();
                alertedNoRiderWaves.remove(first);
            }
        }
        if (activeInstance != null) {
            activeInstance.saveKnownOrdersToStorage();
        } else {
            Context effectiveCtx = ctx != null ? ctx.getApplicationContext() : appContextRef;
            if (effectiveCtx != null) {
                try {
                    SharedPreferences prefs = effectiveCtx.getSharedPreferences("sas_monitor_prefs", Context.MODE_PRIVATE);
                    Set<String> boundedWaves = new LinkedHashSet<>();
                    synchronized (alertedNoRiderWaves) {
                        boundedWaves.addAll(alertedNoRiderWaves);
                    }
                    prefs.edit().putStringSet("no_rider_waves", boundedWaves).apply();
                } catch (Exception ignored) {}
            }
        }
    }

    public static boolean consumePendingWebAlarmStopSync() {
        boolean pending = pendingWebAlarmStopSync;
        pendingWebAlarmStopSync = false;
        return pending;
    }

    public static void setRiderDutyStatus(Context ctx, boolean onDuty) {
        if (ctx == null) return;
        try {
            SharedPreferences prefs = ctx.getSharedPreferences("sas_monitor_prefs", Context.MODE_PRIVATE);
            prefs.edit().putBoolean("rider_on_duty", onDuty).apply();
        } catch (Exception ignored) {}
    }

    public static boolean isRiderOnDuty(Context ctx) {
        if (ctx == null) return true;
        try {
            SharedPreferences prefs = ctx.getSharedPreferences("sas_monitor_prefs", Context.MODE_PRIVATE);
            return prefs.getBoolean("rider_on_duty", true);
        } catch (Exception ignored) {
            return true;
        }
    }

    public static void cancelKeepAliveWatchdogs(Context ctx) {
        if (ctx == null) return;
        try {
            Context appCtx = ctx.getApplicationContext();
            AlarmManager am = (AlarmManager) appCtx.getSystemService(Context.ALARM_SERVICE);
            if (am == null) return;
            int pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                pendingFlags |= PendingIntent.FLAG_IMMUTABLE;
            }
            int[] requestCodes = new int[] { 1002, 1003 };
            for (int reqCode : requestCodes) {
                Intent intent = new Intent(appCtx, OrderMonitorReceiver.class);
                intent.setAction(OrderMonitorReceiver.ACTION_RESTART_MONITOR);
                PendingIntent pi = PendingIntent.getBroadcast(appCtx, reqCode, intent, pendingFlags);
                if (pi != null) {
                    am.cancel(pi);
                    pi.cancel();
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "cancelKeepAliveWatchdogs failed: " + e.getMessage());
        }
    }

    public static void syncDutyServiceLifecycle(Context ctx, boolean onDuty) {
        if (ctx == null) return;
        Context appCtx = ctx.getApplicationContext();
        setRiderDutyStatus(appCtx, onDuty);

        String pkg = appCtx.getPackageName() != null ? appCtx.getPackageName().toLowerCase() : "";
        if (!pkg.contains("rider")) {
            return;
        }

        MainActivity.updateRiderScreenWakeFlag(onDuty);

        if (!onDuty) {
            Log.i(TAG, "syncDutyServiceLifecycle: Rider On Break -> stopping OrderMonitorService & cancelling watchdogs");
            clearRiderTripStateStorageOnly(appCtx);
            cancelKeepAliveWatchdogs(appCtx);
            OrderMonitorService instance = activeInstance;
            if (instance != null) {
                instance.isRunning = false;
                try {
                    if (instance.pollingThread != null) {
                        instance.pollingThread.interrupt();
                    }
                } catch (Exception ignored) {}
                instance.stopServiceAndDismissForeground();
            } else {
                stopNativeAlarm(false);
                try {
                    NotificationManager nm = (NotificationManager) appCtx.getSystemService(Context.NOTIFICATION_SERVICE);
                    if (nm != null) {
                        nm.cancel(SERVICE_NOTIFICATION_ID);
                    }
                } catch (Exception ignored) {}
            }
            try {
                appCtx.stopService(new Intent(appCtx, OrderMonitorService.class));
            } catch (Exception e) {
                Log.w(TAG, "stopService failed when Rider went On Break: " + e.getMessage());
            }
            return;
        }

        if (pkg.startsWith("com.foodbliz.")) {
            try {
                SharedPreferences prefs = appCtx.getSharedPreferences("savera_kitchen_prefs", Context.MODE_PRIVATE);
                String savedBase = prefs != null ? prefs.getString("saved_restaurant_base_url", null) : null;
                if (savedBase == null || savedBase.trim().isEmpty() || !savedBase.startsWith("https://")) {
                    Log.i(TAG, "syncDutyServiceLifecycle: Rider On Duty but multi-tenant base URL missing; skipping service start");
                    return;
                }
            } catch (Exception ignored) {
                return;
            }
        }

        try {
            Log.i(TAG, "syncDutyServiceLifecycle: Rider On Duty -> starting OrderMonitorService");
            Intent serviceIntent = new Intent(appCtx, OrderMonitorService.class);
            ContextCompat.startForegroundService(appCtx, serviceIntent);
        } catch (Exception e) {
            Log.w(TAG, "startForegroundService failed when Rider resumed On Duty: " + e.getMessage());
        }
    }

    public static void setKitchenAlarmSoundMode(Context ctx, String mode) {
        if (ctx == null) return;
        try {
            SharedPreferences prefs = ctx.getSharedPreferences("sas_monitor_prefs", Context.MODE_PRIVATE);
            prefs.edit().putString("kitchen_alarm_mode", mode != null ? mode : "r2_custom").apply();
        } catch (Exception ignored) {}
    }

    public static String getKitchenAlarmSoundMode(Context ctx) {
        if (ctx == null) return "r2_custom";
        try {
            SharedPreferences prefs = ctx.getSharedPreferences("sas_monitor_prefs", Context.MODE_PRIVATE);
            return prefs.getString("kitchen_alarm_mode", "r2_custom");
        } catch (Exception ignored) {
            return "r2_custom";
        }
    }

    public static void setAppInForeground(boolean inForeground) {
        isAppInForeground = inForeground;
    }

    public static void startNativeAlarm(Context ctx) {
        registerAppContext(ctx);
        startNativeAlarm();
    }

    public static void startNativeAlarm() {
        OrderMonitorService instance = activeInstance;
        if (instance != null) {
            instance.startNativeAlarmLoop();
            return;
        }
        Context fallbackCtx = appContextRef;
        if (fallbackCtx != null) {
            String pkg = fallbackCtx.getPackageName() != null ? fallbackCtx.getPackageName().toLowerCase() : "";
            boolean rider = pkg.contains("rider");
            boolean owner = pkg.contains("owner");
            startNativeAlarmLoopForContext(fallbackCtx, rider, owner);
        }
    }

    public static void startTimedNativeAlarm(long durationMs) {
        // Never interrupt or shorten an active continuous new-order or rider alarm
        if (!activeRingingOrderIds.isEmpty() && isAlarmAudioActive()) {
            return;
        }
        long safeDurationMs = Math.max(1000L, Math.min(60000L, durationMs));
        OrderMonitorService instance = activeInstance;
        Context targetCtx = instance != null ? instance.getApplicationContext() : appContextRef;
        if (targetCtx == null) return;
        boolean rider = instance != null ? instance.isRiderApp : (targetCtx.getPackageName() != null && targetCtx.getPackageName().toLowerCase().contains("rider"));
        boolean owner = instance != null ? instance.isOwnerApp : (targetCtx.getPackageName() != null && targetCtx.getPackageName().toLowerCase().contains("owner"));
        startNativeAlarmLoopForContext(targetCtx, rider, owner, safeDurationMs);
    }

    private volatile boolean isRunning = false;
    private Thread pollingThread;
    private boolean isInitialCheck = true;
    private boolean isRiderApp = false;
    private boolean isOwnerApp = false;
    private boolean isCornerApp = false;

    public static void markOrderNotified(String orderId) {
        if (orderId == null || orderId.trim().isEmpty()) {
            return;
        }
        String rawTag = orderId.trim();
        knownOrderIds.add(rawTag);
        notifiedReadyIds.add(rawTag);

        // Strip known web notification prefixes to match raw Supabase order ID
        String normalized = stripNotificationPrefix(rawTag);
        if (!normalized.isEmpty()) {
            String bareId = normalized.startsWith("#") ? normalized.substring(1) : normalized;
            String hashId = "#" + bareId;

            knownOrderIds.add(normalized);
            knownOrderIds.add(bareId);
            knownOrderIds.add(hashId);

            notifiedReadyIds.add(normalized);
            notifiedReadyIds.add(bareId);
            notifiedReadyIds.add(hashId);
        }

        if (activeInstance != null) {
            activeInstance.saveKnownOrdersToStorage();
        }
    }

    private void stopServiceAndDismissForeground() {
        isRunning = false;
        stopNativeAlarm(false);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_REMOVE);
            } else {
                stopForeground(true);
            }
        } catch (Exception ignored) {}
        try {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                nm.cancel(SERVICE_NOTIFICATION_ID);
            }
        } catch (Exception ignored) {}
        try {
            stopSelf();
        } catch (Exception ignored) {}
    }

    @Override
    public void onCreate() {
        super.onCreate();
        activeInstance = this;
        registerAppContext(this);
        isRiderApp = getPackageName().toLowerCase().contains("rider");
        isOwnerApp = getPackageName().toLowerCase().contains("owner");
        isCornerApp = getPackageName().toLowerCase().contains("corner");

        createNotificationChannels();
        loadKnownOrdersFromStorage();

        startForegroundNotification();

        if (isRiderApp && !isRiderOnDuty(this)) {
            Log.i(TAG, "onCreate: Rider is Off Duty / On Break; cancelling watchdogs and stopping service");
            clearRiderTripStateStorageOnly(this);
            cancelKeepAliveWatchdogs(this);
            stopServiceAndDismissForeground();
            return;
        }

        if (isMultiTenantFoodBlizApp()) {
            android.content.SharedPreferences prefs = getSharedPreferences("savera_kitchen_prefs", Context.MODE_PRIVATE);
            String savedBase = prefs != null ? prefs.getString("saved_restaurant_base_url", null) : null;
            if (savedBase == null || savedBase.trim().isEmpty() || !savedBase.startsWith("https://")) {
                Log.i(TAG, "onCreate: Multi-tenant FoodBliz app without valid restaurant base URL; stopping service");
                stopServiceAndDismissForeground();
                return;
            }
        }

        startPolling();
        scheduleKeepAliveWatchdog();
    }

    private void createNotificationChannels() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager manager = getSystemService(NotificationManager.class);
            if (manager == null) return;

            // 1. Silent Low-Priority Channel for Foreground Service Status
            NotificationChannel serviceChannel = new NotificationChannel(
                CHANNEL_ID_SERVICE,
                isMultiTenantFoodBlizApp()
                    ? (isRiderApp ? "FoodBliz Rider Monitor" : (isCornerApp ? "FoodBliz Corner Monitor" : "FoodBliz Kitchen Monitor"))
                    : (isRiderApp ? "Savera Paradise Rider Monitor" : (isCornerApp ? "Savera Paradise Corner Monitor" : "Savera Paradise Kitchen Monitor")),
                NotificationManager.IMPORTANCE_LOW
            );
            serviceChannel.setDescription(isRiderApp
                ? "Receives parcel ready-for-pickup alerts during active operating hours"
                : (isCornerApp
                    ? "Receives partner corner order alerts during active operating hours"
                    : "Receives kitchen order alerts during active operating hours"));
            serviceChannel.setShowBadge(false);
            manager.createNotificationChannel(serviceChannel);

            // 2. High-Priority Channel for Heads-Up Order Popup Banner & Continuous Loud Siren
            NotificationChannel alertChannel = new NotificationChannel(
                CHANNEL_ID_ALERTS,
                isMultiTenantFoodBlizApp() ? "FoodBliz Orders & Critical Alerts" : "Savera Paradise Orders & Critical Alerts",
                NotificationManager.IMPORTANCE_HIGH
            );
            alertChannel.setDescription("Loud incoming order sirens and dispatch alerts");
            alertChannel.enableLights(true);
            alertChannel.enableVibration(true);
            alertChannel.setVibrationPattern(new long[]{0, 500, 250, 500, 250, 700});
            alertChannel.setLockscreenVisibility(NotificationCompat.VISIBILITY_PUBLIC);
            alertChannel.setShowBadge(true);
            alertChannel.setBypassDnd(true);

            if (!isOwnerApp) {
                // Kitchen and Rider Apps: silent channel sound prevents phone's native alarm (e.g. night-time wake-up alarm) from playing over procedural chimes.
                // Looping audio (Funk Criminal or Classic POS Chime) is handled exclusively by startNativeAlarmLoop.
                alertChannel.setSound(null, null);
            } else {
                Uri soundUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
                AudioAttributes audioAttributes = new AudioAttributes.Builder()
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                    .build();
                alertChannel.setSound(soundUri, audioAttributes);
            }
            manager.createNotificationChannel(alertChannel);

            // Clean up legacy channels v2, v3, and v4 so system doesn't retain old notification-level config
            try {
                manager.deleteNotificationChannel("sas_orders_channel_v2");
                manager.deleteNotificationChannel("sas_orders_channel_v3");
                manager.deleteNotificationChannel("sas_orders_channel_v4");
            } catch (Exception ignored) {}
        }
    }

    private volatile String lastNotificationMode = "";
    private static volatile RiderTripState activeRiderTripState = null;
    private static volatile String lastRiderTripJson = "";

    private static final class RiderTripState {
        final String orderId;
        final String stage;
        final int progress;
        final String pickupName;
        final String pickupCode;
        final String customerName;
        final String customerPhone;
        final String shortAddress;
        final double distanceKm;
        final double estimatedPayout;
        final String paymentMode;
        final double codAmount;
        final double navLat;
        final double navLng;
        final int extraActiveCount;

        RiderTripState(
                String orderId,
                String stage,
                int progress,
                String pickupName,
                String pickupCode,
                String customerName,
                String customerPhone,
                String shortAddress,
                double distanceKm,
                double estimatedPayout,
                String paymentMode,
                double codAmount,
                double navLat,
                double navLng,
                int extraActiveCount
        ) {
            this.orderId = orderId;
            this.stage = stage;
            this.progress = progress;
            this.pickupName = pickupName;
            this.pickupCode = pickupCode;
            this.customerName = customerName;
            this.customerPhone = customerPhone;
            this.shortAddress = shortAddress;
            this.distanceKm = distanceKm;
            this.estimatedPayout = estimatedPayout;
            this.paymentMode = paymentMode;
            this.codAmount = codAmount;
            this.navLat = navLat;
            this.navLng = navLng;
            this.extraActiveCount = extraActiveCount;
        }

        @Nullable
        static RiderTripState fromJson(@Nullable String rawJson) {
            if (rawJson == null || rawJson.trim().isEmpty()) return null;
            try {
                JSONObject obj = new JSONObject(rawJson);
                String orderId = obj.optString("orderId", "").trim();
                String stage = obj.optString("stage", "").trim().toLowerCase(Locale.US);
                if (orderId.isEmpty() && stage.isEmpty()) return null;
                int defaultProgress = "on_the_way".equals(stage) ? 75 : ("ready_for_pickup".equals(stage) ? 50 : ("delivered".equals(stage) ? 100 : 30));
                int rawProgress = obj.has("progress") && !obj.isNull("progress") ? obj.optInt("progress", defaultProgress) : defaultProgress;
                int progress = Math.max(0, Math.min(100, rawProgress));
                String pickupName = obj.optString("pickupName", "").trim();
                if (pickupName.isEmpty()) pickupName = "Pickup Point";
                String pickupCode = obj.optString("pickupCode", "").trim();
                String customerName = obj.optString("customerName", "").trim();
                if (customerName.isEmpty()) customerName = "Customer";
                String customerPhone = obj.optString("customerPhone", "").trim();
                String shortAddress = obj.optString("shortAddress", "").trim();
                double distanceKm = (!obj.isNull("distanceKm") && obj.has("distanceKm")) ? obj.optDouble("distanceKm", -1.0) : -1.0;
                double estimatedPayout = (!obj.isNull("estimatedPayout") && obj.has("estimatedPayout")) ? obj.optDouble("estimatedPayout", -1.0) : -1.0;
                String paymentMode = obj.optString("paymentMode", "cod").trim().toLowerCase(Locale.US);
                double codAmount = (!obj.isNull("codAmount") && obj.has("codAmount")) ? obj.optDouble("codAmount", 0.0) : 0.0;
                double navLat = (!obj.isNull("navLat") && obj.has("navLat")) ? obj.optDouble("navLat", Double.NaN) : Double.NaN;
                double navLng = (!obj.isNull("navLng") && obj.has("navLng")) ? obj.optDouble("navLng", Double.NaN) : Double.NaN;
                int extraActiveCount = Math.max(0, obj.optInt("extraActiveCount", 0));
                return new RiderTripState(
                    orderId,
                    stage.isEmpty() ? "heading_to_pickup" : stage,
                    progress,
                    pickupName,
                    pickupCode,
                    customerName,
                    customerPhone,
                    shortAddress,
                    distanceKm,
                    estimatedPayout,
                    paymentMode,
                    codAmount,
                    navLat,
                    navLng,
                    extraActiveCount
                );
            } catch (Exception e) {
                return null;
            }
        }

        boolean hasValidNavCoords() {
            return !Double.isNaN(navLat) && !Double.isNaN(navLng) &&
                   !Double.isInfinite(navLat) && !Double.isInfinite(navLng) &&
                   navLat >= -90.0 && navLat <= 90.0 &&
                   navLng >= -180.0 && navLng <= 180.0 &&
                   !(navLat == 0.0 && navLng == 0.0);
        }

        String sanitizedPhoneForDial() {
            if (customerPhone == null || customerPhone.trim().isEmpty()) return "";
            String cleaned = customerPhone.replaceAll("[^0-9+]", "");
            String digitsOnly = cleaned.replaceAll("[^0-9]", "");
            if (digitsOnly.length() < 7) return "";
            return cleaned;
        }
    }

    private static boolean isRiderPackage(@Nullable Context ctx) {
        if (ctx == null || ctx.getPackageName() == null) return false;
        return ctx.getPackageName().toLowerCase(Locale.US).contains("rider");
    }

    private static void clearRiderTripStateStorageOnly(@Nullable Context ctx) {
        activeRiderTripState = null;
        lastRiderTripJson = "";
        if (ctx == null) return;
        try {
            SharedPreferences prefs = ctx.getApplicationContext().getSharedPreferences("sas_monitor_prefs", Context.MODE_PRIVATE);
            if (prefs != null) {
                prefs.edit().remove(PREF_RIDER_TRIP_JSON).apply();
            }
        } catch (Exception ignored) {}
    }

    @Nullable
    private static RiderTripState getActiveRiderTripState(@Nullable Context ctx) {
        if (ctx == null || !isRiderPackage(ctx) || !isRiderOnDuty(ctx)) {
            return null;
        }
        RiderTripState current = activeRiderTripState;
        if (current != null) {
            return current;
        }
        try {
            SharedPreferences prefs = ctx.getApplicationContext().getSharedPreferences("sas_monitor_prefs", Context.MODE_PRIVATE);
            String savedJson = prefs != null ? prefs.getString(PREF_RIDER_TRIP_JSON, null) : null;
            if (savedJson != null && !savedJson.trim().isEmpty()) {
                RiderTripState restored = RiderTripState.fromJson(savedJson);
                if (restored != null) {
                    activeRiderTripState = restored;
                    lastRiderTripJson = savedJson;
                    return restored;
                }
            }
        } catch (Exception ignored) {}
        return null;
    }

    public static void updateRiderTripState(@Nullable Context ctx, @Nullable String tripJson) {
        if (ctx == null) return;
        Context appCtx = ctx.getApplicationContext();
        if (!isRiderPackage(appCtx)) return;
        if (!isRiderOnDuty(appCtx) || tripJson == null || tripJson.trim().isEmpty()) {
            clearRiderTripState(appCtx);
            return;
        }
        String trimmed = tripJson.trim();
        RiderTripState parsed = RiderTripState.fromJson(trimmed);
        if (parsed == null) {
            clearRiderTripState(appCtx);
            return;
        }
        if (trimmed.equals(lastRiderTripJson) && activeRiderTripState != null) {
            return;
        }
        activeRiderTripState = parsed;
        lastRiderTripJson = trimmed;
        try {
            SharedPreferences prefs = appCtx.getSharedPreferences("sas_monitor_prefs", Context.MODE_PRIVATE);
            if (prefs != null) {
                prefs.edit().putString(PREF_RIDER_TRIP_JSON, trimmed).apply();
            }
        } catch (Exception ignored) {}
        refreshServiceNotificationForContext(appCtx);
    }

    private static boolean hasPersistedRiderTripState(@Nullable Context ctx) {
        if (ctx == null) return false;
        try {
            SharedPreferences prefs = ctx.getApplicationContext().getSharedPreferences("sas_monitor_prefs", Context.MODE_PRIVATE);
            if (prefs == null) return false;
            String saved = prefs.getString(PREF_RIDER_TRIP_JSON, null);
            return saved != null && !saved.trim().isEmpty();
        } catch (Exception ignored) {
            return false;
        }
    }

    public static void clearRiderTripState(@Nullable Context ctx) {
        boolean hadState = activeRiderTripState != null ||
            (lastRiderTripJson != null && !lastRiderTripJson.isEmpty()) ||
            hasPersistedRiderTripState(ctx);
        clearRiderTripStateStorageOnly(ctx);
        if (ctx == null) return;
        Context appCtx = ctx.getApplicationContext();
        if (hadState && isRiderPackage(appCtx) && isRiderOnDuty(appCtx) && isServiceRunning()) {
            refreshServiceNotificationForContext(appCtx);
        }
    }

    private static void refreshServiceNotificationForContext(@Nullable Context appCtx) {
        if (appCtx == null || !isServiceRunning()) return;
        try {
            OrderMonitorService instance = activeInstance;
            String mode = instance != null ? instance.getCurrentMonitorMode() : (isAppInForeground ? "foreground" : "background");
            NotificationManager manager = (NotificationManager) appCtx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager == null) return;
            Notification notif = instance != null
                ? instance.buildServiceNotification(mode)
                : buildServiceNotificationForContext(
                    appCtx,
                    isRiderPackage(appCtx),
                    false,
                    false,
                    appCtx.getPackageName().toLowerCase(Locale.US).startsWith("com.foodbliz."),
                    mode
                );
            manager.notify(SERVICE_NOTIFICATION_ID, notif);
        } catch (Exception e) {
            Log.w(TAG, "Failed to refresh service notification: " + e.getMessage());
        }
    }

    private static String formatRupeeAmount(double amount) {
        long roundedCents = Math.round(amount * 100.0);
        if (roundedCents % 100 == 0) {
            return String.valueOf(roundedCents / 100);
        }
        return String.format(Locale.US, "%.2f", roundedCents / 100.0);
    }

    private static String resolveRiderTripStageLabel(RiderTripState trip) {
        if ("on_the_way".equals(trip.stage)) return "Out for Delivery";
        if ("ready_for_pickup".equals(trip.stage)) return "Ready for Pickup";
        if ("delivered".equals(trip.stage)) return "Delivered";
        return "Heading to Pickup";
    }

    private static String resolveRiderTripShortCriticalText(RiderTripState trip) {
        if ("on_the_way".equals(trip.stage)) return "Delivering";
        if ("ready_for_pickup".equals(trip.stage)) {
            return !trip.pickupCode.isEmpty() ? ("Code " + trip.pickupCode) : "Pickup";
        }
        if ("delivered".equals(trip.stage)) return "Done";
        return "Pickup";
    }

    private static String resolveRiderTripBadgeText(RiderTripState trip) {
        if ("on_the_way".equals(trip.stage)) {
            if ("cod".equals(trip.paymentMode) && trip.codAmount > 0) {
                return "COD ₹" + formatRupeeAmount(trip.codAmount);
            }
            if ("doorstep_upi".equals(trip.paymentMode)) {
                return "UPI";
            }
            return "PAID";
        }
        if (!trip.pickupCode.isEmpty()) {
            return "Code " + trip.pickupCode;
        }
        if ("cod".equals(trip.paymentMode) && trip.codAmount > 0) {
            return "COD ₹" + formatRupeeAmount(trip.codAmount);
        }
        return "PAID";
    }

    private static String resolveRiderTripSummaryText(RiderTripState trip) {
        StringBuilder sb = new StringBuilder();
        if ("on_the_way".equals(trip.stage)) {
            String target = !trip.customerName.isEmpty()
                ? trip.customerName
                : (!trip.shortAddress.isEmpty() ? trip.shortAddress : "Customer");
            sb.append("Drop: ").append(target);
        } else {
            String pickup = !trip.pickupName.isEmpty() ? trip.pickupName : "Pickup Point";
            sb.append("Pickup: ").append(pickup);
        }
        if (trip.distanceKm > 0.0 && !Double.isNaN(trip.distanceKm) && !Double.isInfinite(trip.distanceKm)) {
            sb.append(" • ").append(String.format(Locale.US, "%.1f", trip.distanceKm)).append(" km");
        }
        if (trip.estimatedPayout > 0.0 && !Double.isNaN(trip.estimatedPayout) && !Double.isInfinite(trip.estimatedPayout)) {
            sb.append(" • Earn ₹").append(formatRupeeAmount(trip.estimatedPayout));
        }
        if (trip.extraActiveCount > 0) {
            sb.append(" • +").append(trip.extraActiveCount).append(" more");
        }
        return sb.toString();
    }

    @Nullable
    private static PendingIntent createRiderTripNavPendingIntent(Context ctx, RiderTripState trip) {
        if (ctx == null || trip == null || !trip.hasValidNavCoords()) return null;
        try {
            String label = "on_the_way".equals(trip.stage) ? trip.customerName : trip.pickupName;
            if (label == null || label.trim().isEmpty()) {
                label = "on_the_way".equals(trip.stage) ? "Customer" : "Pickup Point";
            }
            Uri geoUri = Uri.parse("geo:0,0?q=" + trip.navLat + "," + trip.navLng + "(" + Uri.encode(label) + ")");
            Intent navIntent = new Intent(Intent.ACTION_VIEW, geoUri);
            navIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            int pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                pendingFlags |= PendingIntent.FLAG_IMMUTABLE;
            }
            int orderSlot = (trip.orderId != null && !trip.orderId.isEmpty())
                ? (trip.orderId.hashCode() & 0x0FFFFFFF)
                : 0x000003F3;
            return PendingIntent.getActivity(ctx, 0x40000000 | orderSlot, navIntent, pendingFlags);
        } catch (Exception ignored) {
            return null;
        }
    }

    @Nullable
    private static PendingIntent createRiderTripCallPendingIntent(Context ctx, RiderTripState trip) {
        if (ctx == null || trip == null || !"on_the_way".equals(trip.stage)) return null;
        String cleanPhone = trip.sanitizedPhoneForDial();
        if (cleanPhone.isEmpty()) return null;
        try {
            Intent callIntent = new Intent(Intent.ACTION_DIAL, Uri.parse("tel:" + cleanPhone));
            callIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            int pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                pendingFlags |= PendingIntent.FLAG_IMMUTABLE;
            }
            int orderSlot = (trip.orderId != null && !trip.orderId.isEmpty())
                ? (trip.orderId.hashCode() & 0x0FFFFFFF)
                : 0x000003F4;
            return PendingIntent.getActivity(ctx, 0x50000000 | orderSlot, callIntent, pendingFlags);
        } catch (Exception ignored) {
            return null;
        }
    }

    @RequiresApi(36)
    private static Notification buildAndroid16RiderTripNotification(
            Context ctx,
            RiderTripState trip,
            PendingIntent contentIntent
    ) {
        int clampedProgress = Math.max(0, Math.min(100, trip.progress));
        String stageLabel = resolveRiderTripStageLabel(trip);
        String badgeText = resolveRiderTripBadgeText(trip);
        String summaryText = resolveRiderTripSummaryText(trip);
        String title = badgeText.isEmpty() ? stageLabel : (stageLabel + " • " + badgeText);
        String shortCriticalText = resolveRiderTripShortCriticalText(trip);
        boolean isDelivering = "on_the_way".equals(trip.stage);
        int accentColor = Color.parseColor(isDelivering ? "#10B981" : "#E66B50");

        Notification.ProgressStyle progressStyle = new Notification.ProgressStyle()
            .setProgress(clampedProgress)
            .setStyledByProgress(true)
            .addProgressSegment(new Notification.ProgressStyle.Segment(34).setColor(Color.parseColor("#E66B50")))
            .addProgressSegment(new Notification.ProgressStyle.Segment(33).setColor(Color.parseColor("#F59E0B")))
            .addProgressSegment(new Notification.ProgressStyle.Segment(33).setColor(Color.parseColor("#10B981")));

        Notification.Builder builder = new Notification.Builder(ctx, CHANNEL_ID_SERVICE)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title)
            .setContentText(summaryText)
            .setStyle(progressStyle)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setCategory(Notification.CATEGORY_PROGRESS)
            .setColor(accentColor)
            .setShortCriticalText(shortCriticalText)
            .setContentIntent(contentIntent);

        Bundle promotedExtras = new Bundle();
        promotedExtras.putBoolean(EXTRA_REQUEST_PROMOTED_ONGOING, true);
        builder.addExtras(promotedExtras);

        PendingIntent navPending = createRiderTripNavPendingIntent(ctx, trip);
        if (navPending != null) {
            builder.addAction(new Notification.Action.Builder(
                Icon.createWithResource(ctx, android.R.drawable.ic_dialog_map),
                "🗺️ Navigate",
                navPending
            ).build());
        }
        PendingIntent callPending = createRiderTripCallPendingIntent(ctx, trip);
        if (callPending != null) {
            builder.addAction(new Notification.Action.Builder(
                Icon.createWithResource(ctx, android.R.drawable.ic_menu_call),
                "📞 Call",
                callPending
            ).build());
        }
        return builder.build();
    }

    private static Notification buildLegacyRiderTripNotification(
            Context ctx,
            RiderTripState trip,
            PendingIntent contentIntent
    ) {
        int clampedProgress = Math.max(0, Math.min(100, trip.progress));
        String stageLabel = resolveRiderTripStageLabel(trip);
        String badgeText = resolveRiderTripBadgeText(trip);
        String summaryText = resolveRiderTripSummaryText(trip);
        String title = badgeText.isEmpty() ? stageLabel : (stageLabel + " • " + badgeText);
        boolean isDelivering = "on_the_way".equals(trip.stage);
        int accentColor = Color.parseColor(isDelivering ? "#10B981" : "#E66B50");

        RemoteViews cardViews = new RemoteViews(ctx.getPackageName(), R.layout.notification_rider_trip);
        cardViews.setTextViewText(R.id.tv_trip_stage, stageLabel);
        if (badgeText.isEmpty()) {
            cardViews.setViewVisibility(R.id.tv_trip_badge, android.view.View.GONE);
        } else {
            cardViews.setViewVisibility(R.id.tv_trip_badge, android.view.View.VISIBLE);
            cardViews.setTextViewText(R.id.tv_trip_badge, badgeText);
            cardViews.setTextColor(R.id.tv_trip_badge, accentColor);
        }
        cardViews.setTextViewText(R.id.tv_trip_summary, summaryText);
        cardViews.setProgressBar(R.id.pb_trip_progress, 100, clampedProgress, false);

        NotificationCompat.Builder builder = new NotificationCompat.Builder(ctx, CHANNEL_ID_SERVICE)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title)
            .setContentText(summaryText)
            .setStyle(new NotificationCompat.DecoratedCustomViewStyle())
            .setCustomContentView(cardViews)
            .setCustomBigContentView(cardViews)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setColor(accentColor)
            .setContentIntent(contentIntent);

        PendingIntent navPending = createRiderTripNavPendingIntent(ctx, trip);
        if (navPending != null) {
            builder.addAction(android.R.drawable.ic_dialog_map, "🗺️ Navigate", navPending);
        }
        PendingIntent callPending = createRiderTripCallPendingIntent(ctx, trip);
        if (callPending != null) {
            builder.addAction(android.R.drawable.ic_menu_call, "📞 Call", callPending);
        }
        return builder.build();
    }

    private String getCurrentMonitorMode() {
        if (isNightQuietHoursIST()) return "quiet";
        if (isAppInForeground) return "foreground";
        return "background";
    }

    private Notification buildServiceNotification(String mode) {
        return buildServiceNotificationForContext(
            this,
            isRiderApp,
            isCornerApp,
            isOwnerApp,
            isMultiTenantFoodBlizApp(),
            mode
        );
    }

    private static Notification buildServiceNotificationForContext(
            Context ctx,
            boolean riderApp,
            boolean cornerApp,
            boolean ownerApp,
            boolean multiTenantFoodBliz,
            String mode
    ) {
        Intent openAppIntent = new Intent(ctx, MainActivity.class);
        openAppIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        int pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            pendingFlags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent pendingIntent = PendingIntent.getActivity(ctx, 0, openAppIntent, pendingFlags);

        if (riderApp && isRiderOnDuty(ctx)) {
            RiderTripState trip = getActiveRiderTripState(ctx);
            if (trip != null) {
                if (Build.VERSION.SDK_INT >= 36) {
                    try {
                        return buildAndroid16RiderTripNotification(ctx, trip, pendingIntent);
                    } catch (Throwable oemErr) {
                        Log.w(TAG, "Android 16 ProgressStyle failed on this ROM; falling back to RemoteViews rider trip card.", oemErr);
                    }
                }
                return buildLegacyRiderTripNotification(ctx, trip, pendingIntent);
            }
        }

        String portalLabel;
        if (multiTenantFoodBliz) {
            portalLabel = riderApp ? "FoodBliz Rider" : (cornerApp ? "FoodBliz Corner" : "FoodBliz Kitchen Monitor");
        } else if (riderApp) {
            portalLabel = "FoodBliz Rider";
        } else if (cornerApp) {
            portalLabel = "Savera Corner Monitor";
        } else if (ownerApp) {
            portalLabel = "Savera Owner Monitor";
        } else {
            portalLabel = "Savera Kitchen Monitor";
        }

        String title;
        String subtitle;
        if (riderApp && !isRiderOnDuty(ctx)) {
            title = "FoodBliz Rider";
            subtitle = "On Break • Order alerts paused";
        } else if (multiTenantFoodBliz || riderApp) {
            title = riderApp ? "FoodBliz Rider Live" : (cornerApp ? "FoodBliz Corner Live" : "FoodBliz Kitchen Monitor Live");
            subtitle = "quiet".equals(mode)
                ? "Night quiet hours (1 AM – 9 AM IST)"
                : ("foreground".equals(mode) ? "Screen active • Instant order alerts" : "Listening for new customer orders");
        } else {
            if ("quiet".equals(mode)) {
                title = "🌙 " + portalLabel + " Sleeping";
                subtitle = "Night quiet hours (1 AM – 9 AM IST)";
            } else if ("foreground".equals(mode)) {
                title = "⚡ " + portalLabel + " Live";
                subtitle = "Screen active • Instant order alerts";
            } else {
                title = "🟢 " + portalLabel + " Active";
                subtitle = "Listening for new customer orders";
            }
        }

        return new NotificationCompat.Builder(ctx, CHANNEL_ID_SERVICE)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title)
            .setContentText(subtitle)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setContentIntent(pendingIntent)
            .build();
    }

    private void updateForegroundNotificationIfNeeded(String mode) {
        if (mode == null || mode.equals(lastNotificationMode)) return;
        lastNotificationMode = mode;
        try {
            NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager != null) {
                manager.notify(SERVICE_NOTIFICATION_ID, buildServiceNotification(mode));
            }
        } catch (Exception e) {
            Log.w(TAG, "Failed to update notification mode: " + e.getMessage());
        }
    }

    private void startForegroundNotification() {
        String initialMode = getCurrentMonitorMode();
        lastNotificationMode = initialMode;
        Notification notification = buildServiceNotification(initialMode);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) { // API 34
            startForeground(SERVICE_NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) { // API 29
            startForeground(SERVICE_NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } else {
            startForeground(SERVICE_NOTIFICATION_ID, notification);
        }
    }

    private void loadKnownOrdersFromStorage() {
        try {
            SharedPreferences prefs = getSharedPreferences("sas_monitor_prefs", Context.MODE_PRIVATE);
            Set<String> savedKnown = prefs.getStringSet("known_ids", null);
            if (savedKnown != null && !savedKnown.isEmpty()) {
                knownOrderIds.addAll(savedKnown);
                isInitialCheck = false;
            }
            Set<String> savedReady = prefs.getStringSet("ready_ids", null);
            if (savedReady != null && !savedReady.isEmpty()) {
                notifiedReadyIds.addAll(savedReady);
            }
            Set<String> savedAck = prefs.getStringSet("acknowledged_alarm_ids", null);
            if (savedAck != null && !savedAck.isEmpty()) {
                acknowledgedAlarmIds.addAll(savedAck);
            }
            Set<String> savedWaves = prefs.getStringSet("no_rider_waves", null);
            if (savedWaves != null && !savedWaves.isEmpty()) {
                alertedNoRiderWaves.addAll(savedWaves);
            }
            noRiderWavesLoaded = true;
        } catch (Exception e) {
            Log.w(TAG, "Error loading known orders: " + e.getMessage());
        }
    }

    private void saveKnownOrdersToStorage() {
        try {
            SharedPreferences prefs = getSharedPreferences("sas_monitor_prefs", Context.MODE_PRIVATE);
            // Limit stored set size to latest 200
            Set<String> boundedKnown = new LinkedHashSet<>();
            synchronized (knownOrderIds) {
                while (knownOrderIds.size() > 200) {
                    String first = knownOrderIds.iterator().next();
                    knownOrderIds.remove(first);
                }
                boundedKnown.addAll(knownOrderIds);
            }
            Set<String> boundedReady = new LinkedHashSet<>();
            synchronized (notifiedReadyIds) {
                while (notifiedReadyIds.size() > 200) {
                    String first = notifiedReadyIds.iterator().next();
                    notifiedReadyIds.remove(first);
                }
                boundedReady.addAll(notifiedReadyIds);
            }
            Set<String> boundedAck = new LinkedHashSet<>();
            synchronized (acknowledgedAlarmIds) {
                while (acknowledgedAlarmIds.size() > 200) {
                    String first = acknowledgedAlarmIds.iterator().next();
                    acknowledgedAlarmIds.remove(first);
                }
                boundedAck.addAll(acknowledgedAlarmIds);
            }
            Set<String> boundedWaves = new LinkedHashSet<>();
            synchronized (alertedNoRiderWaves) {
                while (alertedNoRiderWaves.size() > 200) {
                    String first = alertedNoRiderWaves.iterator().next();
                    alertedNoRiderWaves.remove(first);
                }
                boundedWaves.addAll(alertedNoRiderWaves);
            }
            prefs.edit()
                .putStringSet("known_ids", boundedKnown)
                .putStringSet("ready_ids", boundedReady)
                .putStringSet("acknowledged_alarm_ids", boundedAck)
                .putStringSet("no_rider_waves", boundedWaves)
                .apply();
        } catch (Exception e) {
            Log.w(TAG, "Error saving known orders: " + e.getMessage());
        }
    }

    private boolean isNightQuietHoursIST() {
        try {
            java.util.Calendar cal = java.util.Calendar.getInstance(java.util.TimeZone.getTimeZone("Asia/Kolkata"));
            int hour = cal.get(java.util.Calendar.HOUR_OF_DAY);
            // Night quiet hours: 1:00 AM to 9:00 AM IST
            return hour >= 1 && hour < 9;
        } catch (Exception e) {
            return false;
        }
    }

    private void startPolling() {
        if (isRiderApp && !isRiderOnDuty(this)) {
            Log.i(TAG, "startPolling: Rider is Off Duty / On Break; cancelling polling and stopping service");
            cancelKeepAliveWatchdogs(this);
            stopServiceAndDismissForeground();
            return;
        }
        if (isMultiTenantFoodBlizApp()) {
            android.content.SharedPreferences prefs = getSharedPreferences("savera_kitchen_prefs", Context.MODE_PRIVATE);
            String savedBase = prefs != null ? prefs.getString("saved_restaurant_base_url", null) : null;
            if (savedBase == null || savedBase.trim().isEmpty() || !savedBase.startsWith("https://")) {
                Log.i(TAG, "startPolling: Multi-tenant FoodBliz app without valid restaurant base URL; stopping service");
                isRunning = false;
                stopNativeAlarm();
                stopSelf();
                return;
            }
        }
        if (isRunning) return;
        isRunning = true;

        pollingThread = new Thread(() -> {
            if (!isRunning || (isRiderApp && !isRiderOnDuty(this))) {
                return;
            }
            // Immediately seed known order IDs on service start (even if foreground)
            // so isInitialCheck is cleared before any real customer order arrives,
            // except during night quiet hours (1:00 AM - 9:00 AM IST).
            if (isInitialCheck && !isNightQuietHoursIST()) {
                try {
                    Log.i(TAG, "Running initial seed poll on service start to clear isInitialCheck");
                    pollKitchenOrders();
                } catch (Exception e) {
                    Log.w(TAG, "Initial seed poll exception: " + e.getMessage());
                }
            }

            while (isRunning) {
                if (isRiderApp && !isRiderOnDuty(this)) {
                    Log.i(TAG, "Polling loop: Rider switched Off Duty / On Break; stopping monitor service");
                    cancelKeepAliveWatchdogs(this);
                    stopServiceAndDismissForeground();
                    break;
                }
                // 1. If currently in night quiet hours (1:00 AM to 9:00 AM IST), sleep 60 seconds
                if (isNightQuietHoursIST()) {
                    updateForegroundNotificationIfNeeded("quiet");
                    try {
                        Thread.sleep(60000);
                    } catch (InterruptedException e) {
                        break;
                    }
                    continue;
                }

                // 2. If app is active on screen in foreground:
                // For Rider App, WebView handles orders live; sleep 15s to save battery while riding
                // For Kitchen App (!isRiderApp), run 20s backup polling even in foreground so counter tablet
                // never sits in a foreground dead zone if WebView WebSocket disconnects or portal is locked
                if (isAppInForeground && isRiderApp) {
                    updateForegroundNotificationIfNeeded("foreground");
                    try {
                        Thread.sleep(15000); // Sleep gently while user is active on screen
                    } catch (InterruptedException e) {
                        break;
                    }
                    continue;
                }

                // 3. Otherwise (minimized/backgrounded or Kitchen foreground backup during operating hours), poll Cloudflare
                updateForegroundNotificationIfNeeded(isAppInForeground ? "foreground" : "background");
                try {
                    pollKitchenOrders();
                } catch (Exception e) {
                    Log.w(TAG, "Polling exception: " + e.getMessage());
                }

                try {
                    Thread.sleep(20000); // Poll every 20 seconds when minimized (aligned with 25s edge cache)
                } catch (InterruptedException e) {
                    break;
                }
            }
        }, "Savera-OrderMonitorThread");
        pollingThread.start();
    }

    private String tryRefreshStaffToken(android.content.SharedPreferences prefs, URL pollUrl, String currentToken) {
        if (prefs == null || pollUrl == null || currentToken == null) return null;
        String cleanToken = currentToken.trim();
        if (cleanToken.isEmpty() || cleanToken.equals(lastFailedRefreshToken)) return null;

        HttpURLConnection refreshConn = null;
        try {
            String portPart = pollUrl.getPort() > 0 ? (":" + pollUrl.getPort()) : "";
            URL refreshUrl = new URL(pollUrl.getProtocol() + "://" + pollUrl.getHost() + portPart + "/api/admin-auth");
            refreshConn = (HttpURLConnection) refreshUrl.openConnection();
            refreshConn.setRequestMethod("POST");
            refreshConn.setRequestProperty("Content-Type", "application/json");
            refreshConn.setRequestProperty("Accept", "application/json");
            refreshConn.setRequestProperty("Authorization", "Bearer " + cleanToken);
            refreshConn.setConnectTimeout(5000);
            refreshConn.setReadTimeout(5000);
            refreshConn.setDoOutput(true);

            byte[] payloadBytes = new JSONObject()
                .put("action", "refresh")
                .put("token", cleanToken)
                .toString()
                .getBytes(StandardCharsets.UTF_8);
            try (OutputStream os = refreshConn.getOutputStream()) {
                os.write(payloadBytes);
                os.flush();
            }

            int code = refreshConn.getResponseCode();
            if (code == 200) {
                StringBuilder sb = new StringBuilder();
                try (BufferedReader reader = new BufferedReader(new InputStreamReader(refreshConn.getInputStream()))) {
                    String line;
                    while ((line = reader.readLine()) != null) {
                        sb.append(line);
                    }
                }
                JSONObject resp = new JSONObject(sb.toString());
                String nextToken = resp.optString("token", "").trim();
                if (!nextToken.isEmpty()) {
                    lastFailedRefreshToken = "";
                    prefs.edit().putString("active_staff_token", nextToken).apply();
                    Log.i(TAG, "Successfully refreshed staff session token for background polling");
                    return nextToken;
                }
            } else if (code == 401 || code == 403) {
                lastFailedRefreshToken = cleanToken;
                Log.w(TAG, "Background staff token refresh rejected with HTTP " + code);
            }
        } catch (Exception e) {
            Log.w(TAG, "Background staff token refresh failed: " + e.getMessage());
        } finally {
            if (refreshConn != null) {
                refreshConn.disconnect();
            }
        }
        return null;
    }

    private void pollKitchenOrders() {
        if (isRiderApp && !isRiderOnDuty(this)) {
            Log.i(TAG, "pollKitchenOrders: Rider is Off Duty / On Break; skipping poll");
            return;
        }
        HttpURLConnection conn = null;
        try {
            android.content.SharedPreferences prefs = getSharedPreferences("savera_kitchen_prefs", Context.MODE_PRIVATE);
            String endpointUrl = CLOUDFLARE_ENDPOINT;
            if (isMultiTenantFoodBlizApp()) {
                String savedBase = prefs != null ? prefs.getString("saved_restaurant_base_url", null) : null;
                if (savedBase == null || savedBase.trim().isEmpty() || !savedBase.startsWith("https://")) {
                    Log.i(TAG, "pollKitchenOrders: Multi-tenant FoodBliz app without valid restaurant base URL; stopping service and skipping poll");
                    isRunning = false;
                    stopNativeAlarm();
                    stopSelf();
                    return;
                }
                if (isCornerApp) {
                    String savedCornerId = prefs != null ? prefs.getString("active_corner_id", null) : null;
                    String staffTok = prefs != null ? prefs.getString("active_staff_token", null) : null;
                    if (savedCornerId == null || savedCornerId.trim().isEmpty() || staffTok == null || staffTok.trim().isEmpty()) {
                        Log.i(TAG, "pollKitchenOrders: Corner app without active_corner_id or session token; skipping poll");
                        if (isAlarmRinging()) {
                            stopNativeAlarm(false);
                        }
                        return;
                    }
                    endpointUrl = savedBase.trim().replaceAll("/+$", "")
                        + "/api/order-action?action=corner_poll&corner_id="
                        + java.net.URLEncoder.encode(savedCornerId.trim(), "UTF-8");
                } else {
                    endpointUrl = savedBase.trim().replaceAll("/+$", "") + "/api/order-action?action=kitchen_poll";
                }
            } else if (isRiderApp) {
                String savedBase = prefs != null ? prefs.getString("saved_restaurant_base_url", null) : null;
                if (savedBase == null || !savedBase.startsWith("https://")) {
                    // Rider has not selected a restaurant code yet; skip polling cleanly
                    return;
                }
                endpointUrl = savedBase.replaceAll("/+$", "") + "/api/order-action?action=kitchen_poll";
            }

            String pollSecret = prefs != null ? prefs.getString("kitchen_poll_secret", "savera-kitchen-poll-2026") : "savera-kitchen-poll-2026";
            String staffToken = prefs != null ? prefs.getString("active_staff_token", null) : null;
            URL url = new URL(endpointUrl);

            for (int attempt = 0; attempt < 2; attempt++) {
                // Priority 1: Cloudflare Edge-Cached endpoint (0 Supabase Log Ingestion)
                conn = (HttpURLConnection) url.openConnection();
                conn.setRequestMethod("GET");
                conn.setRequestProperty("Accept", "application/json");

                // Attach configured Kitchen Poll Secret or active staff token header
                if (pollSecret != null && !pollSecret.trim().isEmpty()) {
                    conn.setRequestProperty("X-Kitchen-Poll-Key", pollSecret.trim());
                }
                if (staffToken != null && !staffToken.trim().isEmpty()) {
                    conn.setRequestProperty("Authorization", "Bearer " + staffToken.trim());
                }

                conn.setConnectTimeout(6000);
                conn.setReadTimeout(6000);

                int responseCode = conn.getResponseCode();
                if (responseCode == 200) {
                    BufferedReader reader = new BufferedReader(new InputStreamReader(conn.getInputStream()));
                    StringBuilder sb = new StringBuilder();
                    String line;
                    while ((line = reader.readLine()) != null) {
                        sb.append(line);
                    }
                    reader.close();

                    String respStr = sb.toString().trim();
                    JSONArray orders = null;
                    if (respStr.startsWith("[")) {
                        orders = new JSONArray(respStr);
                    } else if (respStr.startsWith("{")) {
                        JSONObject obj = new JSONObject(respStr);
                        orders = obj.optJSONArray("orders");
                    }
                    if (orders != null) {
                        processIncomingOrders(orders);
                        return;
                    }
                    break;
                } else if (responseCode == 401 || responseCode == 403) {
                    conn.disconnect();
                    conn = null;
                    if (attempt == 0 && staffToken != null && !staffToken.trim().isEmpty()) {
                        String refreshed = tryRefreshStaffToken(prefs, url, staffToken);
                        if (refreshed != null && !refreshed.isEmpty()) {
                            staffToken = refreshed;
                            continue;
                        }
                    }
                    Log.w(TAG, "Cloudflare kitchen/corner poll rejected with HTTP " + responseCode);
                    if (isCornerApp && isAlarmRinging()) {
                        stopNativeAlarm(false);
                    }
                    break;
                } else {
                    break;
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "Cloudflare kitchen poll error: " + e.getMessage());
        } finally {
            if (conn != null) {
                conn.disconnect();
                conn = null;
            }
        }
    }

    private static String[] buildRiderReadyAlertCopy(JSONObject order) {
        double payout = (order != null && !order.isNull("estimated_rider_payout"))
            ? order.optDouble("estimated_rider_payout", -1.0)
            : -1.0;
        double distKm = (order != null && !order.isNull("delivery_distance_km"))
            ? order.optDouble("delivery_distance_km", -1.0)
            : -1.0;

        StringBuilder titleSb = new StringBuilder("🛵 New Delivery");
        boolean hasExtraMeta = false;
        if (payout > 0.0 && !Double.isNaN(payout) && !Double.isInfinite(payout)) {
            titleSb.append(" • Earn ₹").append(formatRupeeAmount(payout));
            hasExtraMeta = true;
        }
        if (distKm > 0.0 && !Double.isNaN(distKm) && !Double.isInfinite(distKm)) {
            titleSb.append(" • ").append(String.format(Locale.US, "%.1f", distKm)).append(" km");
            hasExtraMeta = true;
        }
        String title = hasExtraMeta ? titleSb.toString() : "🛵 New Delivery Ready for Pickup";

        String totalStr = order != null ? order.optString("total", "").trim() : "";
        String cleanTotal = "";
        if (!totalStr.isEmpty()) {
            String digits = totalStr.replaceAll("[^0-9.]", "");
            if (!digits.isEmpty()) {
                try {
                    double tVal = Double.parseDouble(digits);
                    cleanTotal = "₹" + formatRupeeAmount(tVal);
                } catch (Exception ignored) {
                    cleanTotal = totalStr.startsWith("₹") ? totalStr : ("₹" + totalStr);
                }
            }
        }

        boolean isPaidOnline = order != null && order.optBoolean("is_paid_online", false);
        boolean isDoorstepUpi = order != null && order.optBoolean("doorstep_upi", false);
        String payMethod = order != null ? order.optString("payment_method", "").trim().toLowerCase(Locale.US) : "";
        String payStatus = order != null ? order.optString("payment_status", "").trim().toLowerCase(Locale.US) : "";

        String paymentLabel;
        if (isDoorstepUpi || payMethod.contains("doorstep")) {
            paymentLabel = "Doorstep UPI";
        } else if (isPaidOnline || ("paid".equals(payStatus) && !payMethod.contains("cash") && !payMethod.contains("cod")) ||
                   payMethod.contains("online") || payMethod.contains("prepaid") || payMethod.contains("card") || payMethod.contains("upi")) {
            paymentLabel = "Paid Online";
        } else {
            paymentLabel = cleanTotal.isEmpty() ? "COD" : ("COD " + cleanTotal);
        }

        String body = "Pickup ready • " + paymentLabel + " — Tap Accept to take this order";
        return new String[] { title, body };
    }

    private void processIncomingOrders(JSONArray orders) {
        try {
            long now = System.currentTimeMillis();

            // First run on cold start: seed known IDs without alerting to prevent spamming old orders
            // EXCEPT orders created within the last 90 seconds — those are fresh and MUST notify
            if (isInitialCheck) {
                for (int i = 0; i < orders.length(); i++) {
                    JSONObject order = orders.getJSONObject(i);
                    String id = order.optString("id");
                    if (id.isEmpty()) continue;

                    long createdAt = parseCreatedAtMillis(order);
                    String rawStatus = order.optString("status");
                    String myCornerStatus = order.optString("my_corner_status", "").trim();
                    String status = (isCornerApp && !myCornerStatus.isEmpty()) ? myCornerStatus : rawStatus;
                    String assignedRider = order.optString("assigned_rider_pin", "").trim();
                    boolean isClaimed = !assignedRider.isEmpty();
                    boolean isFreshKitchenOrder = (createdAt > 0 && (now - createdAt <= 5 * 60 * 1000L));
                    boolean isActiveReadyOrder = (createdAt > 0 && (now - createdAt <= 2 * 60 * 60 * 1000L))
                        && "ready_for_pickup".equalsIgnoreCase(rawStatus) && !isClaimed;

                    if (!isRiderApp && isFreshKitchenOrder && !knownOrderIds.contains(id) && !isOrderAlarmAcknowledged(id)) {
                        addNormalizedOrderIdVariants(knownOrderIds, id);
                        if ("pending".equalsIgnoreCase(status) || "accepted".equalsIgnoreCase(status)) {
                            String custName = order.optString("customer_name", "Customer");
                            String total = order.optString("total", "");
                            String pickupCode = extractPickupCode(order, id);
                            fireHeadsUpNotification(
                                (isCornerApp ? "\uD83E\uDDC1 NEW CORNER ORDER " : "\uD83C\uDF57 NEW ORDER ") + id + "!",
                                custName + " • " + total + (pickupCode.isEmpty() ? "" : " • Code: " + pickupCode),
                                id
                            );
                        }
                    } else if (isRiderApp && isActiveReadyOrder && !notifiedReadyIds.contains(id) && !isOrderAlarmAcknowledged(id)) {
                        addNormalizedOrderIdVariants(knownOrderIds, id);
                        addNormalizedOrderIdVariants(notifiedReadyIds, id);
                        boolean onDuty = isRiderOnDuty(getApplicationContext());
                        if (onDuty) {
                            String[] riderCopy = buildRiderReadyAlertCopy(order);
                            fireHeadsUpNotification(
                                riderCopy[0],
                                riderCopy[1],
                                id
                            );
                        }
                    } else {
                        addNormalizedOrderIdVariants(knownOrderIds, id);
                        if ("ready_for_pickup".equalsIgnoreCase(status)) {
                            addNormalizedOrderIdVariants(notifiedReadyIds, id);
                        }
                    }
                }
                isInitialCheck = false;
                saveKnownOrdersToStorage();
                return;
            }

            Set<String> currentUnclaimedReadyIds = new HashSet<>();
            Set<String> currentActiveKitchenAlertIds = new HashSet<>();
            Set<String> claimedOrNonReadyIds = new HashSet<>();

            for (int i = 0; i < orders.length(); i++) {
                JSONObject order = orders.getJSONObject(i);
                String id = order.optString("id");
                String rawStatus = order.optString("status");
                String myCornerStatus = order.optString("my_corner_status", "").trim();
                String status = (isCornerApp && !myCornerStatus.isEmpty()) ? myCornerStatus : rawStatus;
                String custName = order.optString("customer_name", "Customer");
                String total = order.optString("total", "");
                String pickupCode = extractPickupCode(order, id);
                String address = order.optString("delivery_address", "");
                long createdAt = parseCreatedAtMillis(order);

                // Ignore orders older than 12 hours
                if (createdAt > 0 && (now - createdAt > 12 * 60 * 60 * 1000L)) {
                    knownOrderIds.add(id);
                    continue;
                }

                if (!isRiderApp) {
                    boolean isKitchenAlertStatus = "pending".equalsIgnoreCase(status) || "accepted".equalsIgnoreCase(status);
                    if (isKitchenAlertStatus) {
                        addNormalizedOrderIdVariants(currentActiveKitchenAlertIds, id);
                    }
                    // Kitchen Admin App: Alert for newly created orders
                    if (!knownOrderIds.contains(id)) {
                        addNormalizedOrderIdVariants(knownOrderIds, id);
                        if (isKitchenAlertStatus && !isOrderAlarmAcknowledged(id)) {
                            fireHeadsUpNotification(
                                (isCornerApp ? "🧁 NEW CORNER ORDER " : "🍗 NEW ORDER ") + id + "!",
                                custName + " • " + total + (pickupCode.isEmpty() ? "" : " • Code: " + pickupCode),
                                id
                            );
                            saveKnownOrdersToStorage();
                        }
                    }
                    // Kitchen 5-min x 5-wave 10-second reminder when ready parcel has no rider assigned
                    boolean isKitchenUnclaimedReady = !isOwnerApp && !isCornerApp
                        && "ready_for_pickup".equalsIgnoreCase(rawStatus)
                        && order.optString("assigned_rider_pin", "").trim().isEmpty();
                    if (isKitchenUnclaimedReady) {
                        long readyAtMs = parseTimestampFieldMillis(order, "ready_at");
                        long lastReleasedAtMs = parseTimestampFieldMillis(order, "last_released_at");
                        long noRiderAnchorMs = Math.max(readyAtMs, lastReleasedAtMs);
                        if (noRiderAnchorMs > 0L && now >= noRiderAnchorMs) {
                            long elapsedSinceReadyMs = now - noRiderAnchorMs;
                            if (elapsedSinceReadyMs >= NO_RIDER_REMINDER_INTERVAL_MS && elapsedSinceReadyMs <= 2 * 60 * 60 * 1000L) {
                                int wave = Math.min(NO_RIDER_MAX_WAVES, (int) (elapsedSinceReadyMs / NO_RIDER_REMINDER_INTERVAL_MS));
                                if (wave >= 1 && !isNoRiderWaveAlerted(getApplicationContext(), id, noRiderAnchorMs, wave)) {
                                    markNoRiderWaveAlerted(getApplicationContext(), id, noRiderAnchorMs, wave);
                                    long waitMins = Math.max(5L, elapsedSinceReadyMs / 60000L);
                                    fireKitchenNoRiderReminder(id, wave, waitMins, custName, total, pickupCode);
                                }
                            }
                        }
                    } else if (!isOwnerApp && !isCornerApp && id != null && !id.isEmpty()) {
                        String normReminderOrd = stripNotificationPrefix(id);
                        String bareReminderId = normReminderOrd.startsWith("#") ? normReminderOrd.substring(1).trim() : normReminderOrd;
                        if (!bareReminderId.isEmpty() && activeNoRiderNotifOrders.remove(bareReminderId)) {
                            try {
                                NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
                                if (nm != null) {
                                    for (int w = 1; w <= NO_RIDER_MAX_WAVES; w++) {
                                        int remId = ("no-rider-" + bareReminderId + "-w" + w).hashCode() & 0x7fffffff;
                                        nm.cancel(remId);
                                    }
                                }
                            } catch (Exception ignored) {}
                        }
                    }
                } else {
                    // Rider App: Alert when food is marked ready for pickup (blinded notification - bag number remains inside physical bag)
                    boolean onDuty = isRiderOnDuty(getApplicationContext());
                    boolean isClaimed = !order.optString("assigned_rider_pin", "").trim().isEmpty();
                    boolean isReady = "ready_for_pickup".equalsIgnoreCase(rawStatus) && !isClaimed;
                    if (isReady) {
                        addNormalizedOrderIdVariants(currentUnclaimedReadyIds, id);
                    } else if (id != null && !id.isEmpty()) {
                        claimedOrNonReadyIds.add(id);
                    }
                    boolean firedWaveReminder = false;
                    if (isReady) {
                        long readyAtMs = parseTimestampFieldMillis(order, "ready_at");
                        long lastReleasedAtMs = parseTimestampFieldMillis(order, "last_released_at");
                        long noRiderAnchorMs = Math.max(readyAtMs, lastReleasedAtMs);
                        if (noRiderAnchorMs > 0L && now >= noRiderAnchorMs) {
                            long elapsedSinceReadyMs = now - noRiderAnchorMs;
                            if (elapsedSinceReadyMs >= NO_RIDER_REMINDER_INTERVAL_MS && elapsedSinceReadyMs <= 2 * 60 * 60 * 1000L) {
                                int wave = Math.min(NO_RIDER_MAX_WAVES, (int) (elapsedSinceReadyMs / NO_RIDER_REMINDER_INTERVAL_MS));
                                if (wave >= 1 && !isNoRiderWaveAlerted(getApplicationContext(), id, noRiderAnchorMs, wave)) {
                                    markNoRiderWaveAlerted(getApplicationContext(), id, noRiderAnchorMs, wave);
                                    firedWaveReminder = true;
                                    if (onDuty) {
                                        removeNormalizedOrderIdVariants(acknowledgedAlarmIds, id);
                                        addNormalizedOrderIdVariants(notifiedReadyIds, id);
                                        addNormalizedOrderIdVariants(knownOrderIds, id);
                                        long waitMins = Math.max(5L, elapsedSinceReadyMs / 60000L);
                                        String[] riderCopy = buildRiderReadyAlertCopy(order);
                                        fireHeadsUpNotification(
                                            "🔔 Reminder (" + wave + "/" + NO_RIDER_MAX_WAVES + ") • " + riderCopy[0],
                                            "Waiting " + waitMins + "m • " + riderCopy[1],
                                            id
                                        );
                                    }
                                    saveKnownOrdersToStorage();
                                }
                            }
                        }
                    }
                    if (!firedWaveReminder && isReady && !notifiedReadyIds.contains(id)) {
                        addNormalizedOrderIdVariants(notifiedReadyIds, id);
                        addNormalizedOrderIdVariants(knownOrderIds, id);
                        if (onDuty && !isOrderAlarmAcknowledged(id)) {
                            String[] riderCopy = buildRiderReadyAlertCopy(order);
                            fireHeadsUpNotification(
                                riderCopy[0],
                                riderCopy[1],
                                id
                            );
                        }
                        saveKnownOrdersToStorage();
                    } else if (!knownOrderIds.contains(id)) {
                        addNormalizedOrderIdVariants(knownOrderIds, id);
                        saveKnownOrdersToStorage();
                    }
                }
            }

            // Auto-silence Kitchen background alarm if all ringing orders moved past pending/accepted (e.g. cooking or cancelled)
            if (!isRiderApp && !isOwnerApp && isAlarmRinging() && !activeRingingOrderIds.isEmpty()) {
                long alarmAgeMs = android.os.SystemClock.elapsedRealtime() - lastAlarmStartedElapsedMs;
                if (!isAppInForeground && alarmAgeMs > 35000L) {
                    synchronized (activeRingingOrderIds) {
                        activeRingingOrderIds.retainAll(currentActiveKitchenAlertIds);
                        if (activeRingingOrderIds.isEmpty()) {
                            Log.i(TAG, "All ringing kitchen orders moved to cooking or cancelled; auto-stopping Kitchen native alarm.");
                            stopNativeAlarm();
                            MainActivity.triggerWebAlarmStop();
                        }
                    }
                }
            }

            // Auto-silence Rider background alarm if all ringing orders were claimed by another rider or left ready_for_pickup
            if (isRiderApp && isAlarmActive() && !activeRingingOrderIds.isEmpty()) {
                synchronized (activeRingingOrderIds) {
                    activeRingingOrderIds.retainAll(currentUnclaimedReadyIds);
                    if (activeRingingOrderIds.isEmpty()) {
                        Log.i(TAG, "All ringing ready parcels were claimed or dispatched; auto-stopping Rider native alarm.");
                        stopNativeAlarm();
                        MainActivity.triggerWebAlarmStop();
                    }
                }
            }

            // If a previously notified parcel is claimed by another rider or moved out of ready_for_pickup,
            // clear its ready-alert tracking so if dropped/released back to ready_for_pickup later it re-alarms cleanly.
            if (isRiderApp && !claimedOrNonReadyIds.isEmpty()) {
                boolean trackingCleared = false;
                for (String nonReadyId : claimedOrNonReadyIds) {
                    trackingCleared |= removeNormalizedOrderIdVariants(notifiedReadyIds, nonReadyId);
                    trackingCleared |= removeNormalizedOrderIdVariants(acknowledgedAlarmIds, nonReadyId);
                }
                if (trackingCleared) {
                    saveKnownOrdersToStorage();
                }
            }
        } catch (Exception e) {
            Log.e(TAG, "Error processing incoming orders", e);
        }
    }

    private static void acquireAudioFocus(Context ctx) {
        acquireAudioFocus(ctx, resolveBestAlarmUsage(ctx));
    }

    private static void acquireAudioFocus(Context ctx, int usage) {
        try {
            if (ctx == null) return;
            audioManager = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
            if (audioManager != null) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    AudioAttributes playbackAttributes = new AudioAttributes.Builder()
                        .setUsage(usage)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .build();
                    audioFocusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE)
                        .setAudioAttributes(playbackAttributes)
                        .setAcceptsDelayedFocusGain(false)
                        .setOnAudioFocusChangeListener(focusChange -> Log.d(TAG, "Audio focus changed: " + focusChange))
                        .build();
                    audioManager.requestAudioFocus(audioFocusRequest);
                } else {
                    int legacyStream = (usage == AudioAttributes.USAGE_MEDIA) ? AudioManager.STREAM_MUSIC : AudioManager.STREAM_ALARM;
                    audioManager.requestAudioFocus(
                        null,
                        legacyStream,
                        AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE
                    );
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "Failed to acquire audio focus: " + e.getMessage());
        }
    }

    private static void releaseAudioFocus() {
        try {
            if (audioManager != null) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && audioFocusRequest != null) {
                    audioManager.abandonAudioFocusRequest(audioFocusRequest);
                    audioFocusRequest = null;
                } else {
                    audioManager.abandonAudioFocus(null);
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "Failed to release audio focus: " + e.getMessage());
        }
    }

    private static void elevateAlarmVolumeIfNeeded(Context ctx) {
        try {
            if (audioManager == null && ctx != null) {
                audioManager = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
            }
            if (audioManager != null) {
                int maxVol = audioManager.getStreamMaxVolume(AudioManager.STREAM_ALARM);
                int currentVol = audioManager.getStreamVolume(AudioManager.STREAM_ALARM);
                int targetVol = Math.max((int) (maxVol * 0.8), 1);
                if (currentVol < targetVol) {
                    originalAlarmVolume = currentVol;
                    audioManager.setStreamVolume(AudioManager.STREAM_ALARM, targetVol, 0);
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "Could not adjust alarm stream volume: " + e.getMessage());
        }
    }

    private static void restoreAlarmVolume() {
        try {
            if (originalAlarmVolume != -1 && audioManager != null) {
                audioManager.setStreamVolume(AudioManager.STREAM_ALARM, originalAlarmVolume, 0);
            }
        } catch (Exception ignored) {}
        originalAlarmVolume = -1;
    }

    private static int resolveBestAlarmUsage(Context ctx) {
        try {
            if (audioManager == null && ctx != null) {
                audioManager = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
            }
            if (audioManager != null) {
                int alarmVol = audioManager.getStreamVolume(AudioManager.STREAM_ALARM);
                if (alarmVol > 0) {
                    return AudioAttributes.USAGE_ALARM;
                }
                int mediaVol = audioManager.getStreamVolume(AudioManager.STREAM_MUSIC);
                if (mediaVol > 0) {
                    Log.w(TAG, "STREAM_ALARM volume is 0 (possibly DND-locked); falling back to USAGE_MEDIA so alarm remains audible.");
                    return AudioAttributes.USAGE_MEDIA;
                }
            }
        } catch (Exception ignored) {}
        return AudioAttributes.USAGE_ALARM;
    }

    private static void acquireAlarmWakeLock(Context ctx) {
        if (ctx == null) return;
        try {
            if (activeAlarmWakeLock != null && activeAlarmWakeLock.isHeld()) {
                return;
            }
            android.os.PowerManager pm = (android.os.PowerManager) ctx.getApplicationContext().getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                activeAlarmWakeLock = pm.newWakeLock(android.os.PowerManager.PARTIAL_WAKE_LOCK, "FoodBliz::OrderAlarmWakeLock");
                activeAlarmWakeLock.setReferenceCounted(false);
                activeAlarmWakeLock.acquire(ALARM_AUTO_STOP_MS + 10000L);
            }
        } catch (Exception e) {
            Log.w(TAG, "Could not acquire alarm WakeLock: " + e.getMessage());
        }
    }

    private static void releaseAlarmWakeLock() {
        try {
            if (activeAlarmWakeLock != null && activeAlarmWakeLock.isHeld()) {
                activeAlarmWakeLock.release();
            }
        } catch (Exception ignored) {}
        activeAlarmWakeLock = null;
    }

    private static List<Uri> getAlarmCandidateUris(Context rawCtx) {
        List<Uri> uris = new ArrayList<>();
        Context ctx = rawCtx != null ? rawCtx.getApplicationContext() : null;
        if (ctx == null) return uris;

        // 1. User's actual default Alarm sound
        try {
            Uri u = RingtoneManager.getActualDefaultRingtoneUri(ctx, RingtoneManager.TYPE_ALARM);
            if (u != null) uris.add(u);
        } catch (Exception ignored) {}

        // 2. Default Alarm URI constant
        try {
            Uri u = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM);
            if (u != null && !uris.contains(u)) uris.add(u);
        } catch (Exception ignored) {}

        // 3. System Alarm Alert Settings URI
        try {
            Uri u = Settings.System.DEFAULT_ALARM_ALERT_URI;
            if (u != null && !uris.contains(u)) uris.add(u);
        } catch (Exception ignored) {}

        // 4. User's actual default Ringtone sound
        try {
            Uri u = RingtoneManager.getActualDefaultRingtoneUri(ctx, RingtoneManager.TYPE_RINGTONE);
            if (u != null && !uris.contains(u)) uris.add(u);
        } catch (Exception ignored) {}

        // 5. Default Ringtone URI constant
        try {
            Uri u = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE);
            if (u != null && !uris.contains(u)) uris.add(u);
        } catch (Exception ignored) {}

        // 6. User's actual default Notification sound
        try {
            Uri u = RingtoneManager.getActualDefaultRingtoneUri(ctx, RingtoneManager.TYPE_NOTIFICATION);
            if (u != null && !uris.contains(u)) uris.add(u);
        } catch (Exception ignored) {}

        // 7. Default Notification URI constant
        try {
            Uri u = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
            if (u != null && !uris.contains(u)) uris.add(u);
        } catch (Exception ignored) {}

        return uris;
    }

    private static AudioTrack createAndStartSirenTrack(int sampleRate, int safeBufferSize, int usage) {
        AudioTrack track = null;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                track = new AudioTrack(
                    new AudioAttributes.Builder()
                        .setUsage(usage)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .build(),
                    new AudioFormat.Builder()
                        .setSampleRate(sampleRate)
                        .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .build(),
                    safeBufferSize,
                    AudioTrack.MODE_STREAM,
                    0
                );
            } else {
                int legacyStream = (usage == AudioAttributes.USAGE_MEDIA) ? AudioManager.STREAM_MUSIC : AudioManager.STREAM_ALARM;
                track = new AudioTrack(
                    legacyStream,
                    sampleRate,
                    AudioFormat.CHANNEL_OUT_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    safeBufferSize,
                    AudioTrack.MODE_STREAM
                );
            }
            if (track.getState() != AudioTrack.STATE_INITIALIZED) {
                try { track.release(); } catch (Exception ignored) {}
                return null;
            }
            track.play();
            if (track.getPlayState() != AudioTrack.PLAYSTATE_PLAYING) {
                try { track.stop(); } catch (Exception ignored) {}
                try { track.release(); } catch (Exception ignored) {}
                return null;
            }
            return track;
        } catch (Exception e) {
            Log.w(TAG, "AudioTrack init failed (usage=" + usage + "): " + e.getMessage());
            if (track != null) {
                try { track.release(); } catch (Exception ignored) {}
            }
            return null;
        }
    }

    private static boolean startProceduralSiren() {
        synchronized (alarmLock) {
            if (isSirenRunning && sirenAudioTrack != null && sirenAudioTrack.getPlayState() == AudioTrack.PLAYSTATE_PLAYING) {
                return true;
            }
            final int sampleRate = 44100;
            int minBuffer = AudioTrack.getMinBufferSize(
                sampleRate,
                AudioFormat.CHANNEL_OUT_MONO,
                AudioFormat.ENCODING_PCM_16BIT
            );
            if (minBuffer <= 0) minBuffer = sampleRate / 4;
            final int safeBufferSize = Math.max(minBuffer * 2, sampleRate / 5);

            int preferredUsage = resolveBestAlarmUsage(appContextRef);
            AudioTrack initializedTrack = createAndStartSirenTrack(sampleRate, safeBufferSize, preferredUsage);
            if (initializedTrack == null && preferredUsage != AudioAttributes.USAGE_MEDIA) {
                initializedTrack = createAndStartSirenTrack(sampleRate, safeBufferSize, AudioAttributes.USAGE_MEDIA);
            }
            if (initializedTrack == null) {
                isSirenRunning = false;
                sirenAudioTrack = null;
                return false;
            }

            final AudioTrack track = initializedTrack;
            sirenAudioTrack = track;
            isSirenRunning = true;

            sirenThread = new Thread(() -> {
                try {
                    double[] freqs = new double[]{ 880.0, 1174.66, 1760.0 };
                    int noteSamples = (int) (sampleRate * 0.25); // 250ms per tone
                    short[] buffer = new short[noteSamples];

                    while (isSirenRunning && sirenAudioTrack == track) {
                        for (double freq : freqs) {
                            if (!isSirenRunning || sirenAudioTrack != track) break;
                            for (int i = 0; i < noteSamples; i++) {
                                double angle = 2.0 * Math.PI * i * freq / sampleRate;
                                buffer[i] = (short) (Math.sin(angle) * 32767 * 0.85);
                            }
                            int written = track.write(buffer, 0, noteSamples);
                            if (written < 0) {
                                Log.w(TAG, "AudioTrack write error: " + written);
                                if (sirenAudioTrack == track) {
                                    isSirenRunning = false;
                                }
                                break;
                            }
                        }
                        if (isSirenRunning && sirenAudioTrack == track) {
                            int pauseSamples = (int) (sampleRate * 0.45);
                            short[] pauseBuffer = new short[pauseSamples];
                            track.write(pauseBuffer, 0, pauseSamples);
                        }
                    }
                } catch (Exception e) {
                    Log.w(TAG, "Procedural siren execution error: " + e.getMessage());
                } finally {
                    try {
                        track.stop();
                    } catch (Exception ignored) {}
                    try {
                        track.release();
                    } catch (Exception ignored) {}
                    if (sirenAudioTrack == track) {
                        synchronized (alarmLock) {
                            if (sirenAudioTrack == track) {
                                isSirenRunning = false;
                                sirenAudioTrack = null;
                            }
                        }
                    }
                }
            }, "Savera-ProceduralSirenThread");

            sirenThread.start();
            return true;
        }
    }

    private static boolean startBundledRawAlarmFallback(Context appCtx, int preferredUsage) {
        if (appCtx == null) return false;
        int[] usages = (preferredUsage != AudioAttributes.USAGE_MEDIA)
            ? new int[]{ preferredUsage, AudioAttributes.USAGE_MEDIA }
            : new int[]{ preferredUsage };
        for (int usage : usages) {
            MediaPlayer mp = null;
            try {
                int rawResId = appCtx.getResources().getIdentifier("kitchen_alarm", "raw", appCtx.getPackageName());
                if (rawResId == 0) return false;
                mp = new MediaPlayer();
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                    mp.setAudioAttributes(new AudioAttributes.Builder()
                        .setUsage(usage)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .build());
                } else {
                    mp.setAudioStreamType(usage == AudioAttributes.USAGE_MEDIA ? AudioManager.STREAM_MUSIC : AudioManager.STREAM_ALARM);
                }
                AssetFileDescriptor afd = null;
                try {
                    afd = appCtx.getResources().openRawResourceFd(rawResId);
                } catch (Exception ignored) {}
                if (afd != null) {
                    mp.setDataSource(afd.getFileDescriptor(), afd.getStartOffset(), afd.getLength());
                    try { afd.close(); } catch (Exception ignored) {}
                } else {
                    mp.setDataSource(appCtx, Uri.parse("android.resource://" + appCtx.getPackageName() + "/" + rawResId));
                }
                mp.setLooping(true);
                mp.setVolume(1.0f, 1.0f);
                mp.prepare();
                mp.start();
                if (mp.isPlaying()) {
                    alarmPlayer = mp;
                    Log.i(TAG, "Rider fallback MediaPlayer started with R.raw.kitchen_alarm (usage=" + usage + ")");
                    return true;
                }
                try { mp.release(); } catch (Exception ignored) {}
            } catch (Exception e) {
                if (mp != null) {
                    try { mp.release(); } catch (Exception ignored) {}
                }
                Log.w(TAG, "Bundled raw alarm fallback failed (usage=" + usage + "): " + e.getMessage());
            }
        }
        return false;
    }

    private static void stopProceduralSiren() {
        isSirenRunning = false;
        if (sirenThread != null) {
            try {
                sirenThread.interrupt();
            } catch (Exception ignored) {}
            sirenThread = null;
        }
        if (sirenAudioTrack != null) {
            try {
                sirenAudioTrack.stop();
            } catch (Exception ignored) {}
            try {
                sirenAudioTrack.release();
            } catch (Exception ignored) {}
            sirenAudioTrack = null;
        }
    }

    public static boolean isAlarmAudioActive() {
        synchronized (alarmLock) {
            boolean mpPlaying = false;
            try { mpPlaying = alarmPlayer != null && alarmPlayer.isPlaying(); } catch (Exception ignored) {}
            boolean rtPlaying = false;
            try { rtPlaying = activeRingtone != null && activeRingtone.isPlaying(); } catch (Exception ignored) {}
            boolean trackPlaying = false;
            try {
                trackPlaying = isSirenRunning && sirenAudioTrack != null &&
                    sirenAudioTrack.getState() == AudioTrack.STATE_INITIALIZED &&
                    sirenAudioTrack.getPlayState() == AudioTrack.PLAYSTATE_PLAYING;
            } catch (Exception ignored) {}
            return mpPlaying || rtPlaying || trackPlaying;
        }
    }

    public static boolean isAlarmActive() {
        synchronized (alarmLock) {
            return isAlarmAudioActive() || activeVibrator != null;
        }
    }

    public static boolean isAlarmRinging() {
        return isAlarmAudioActive();
    }

    public static void stopNativeAlarm() {
        stopNativeAlarm(true);
    }

    public static void stopNativeAlarm(boolean shouldAcknowledge) {
        synchronized (alarmLock) {
            if (alarmTimeoutHandler != null && alarmTimeoutRunnable != null) {
                try {
                    alarmTimeoutHandler.removeCallbacks(alarmTimeoutRunnable);
                } catch (Exception ignored) {}
                alarmTimeoutRunnable = null;
            }
            if (alarmPlayer != null) {
                try {
                    if (alarmPlayer.isPlaying()) {
                        alarmPlayer.stop();
                    }
                } catch (Exception ignored) {}
                try {
                    alarmPlayer.release();
                } catch (Exception ignored) {}
                alarmPlayer = null;
            }
            if (activeRingtone != null) {
                try {
                    if (activeRingtone.isPlaying()) {
                        activeRingtone.stop();
                    }
                } catch (Exception ignored) {}
                activeRingtone = null;
            }
            stopProceduralSiren();
            if (activeVibrator != null) {
                try {
                    activeVibrator.cancel();
                } catch (Exception ignored) {}
                activeVibrator = null;
            }
            restoreAlarmVolume();
            releaseAudioFocus();
            releaseAlarmWakeLock();
        }

        if (shouldAcknowledge && (!activeRingingOrderIds.isEmpty() || (lastAlertOrderId != null && !lastAlertOrderId.isEmpty()))) {
            acknowledgeAllActiveAlarms();
        }

        OrderMonitorService instance = activeInstance;
        Context notifCtx = instance != null ? instance : appContextRef;
        if (notifCtx != null) {
            try {
                Vibrator v = (Vibrator) notifCtx.getSystemService(Context.VIBRATOR_SERVICE);
                if (v != null) {
                    v.cancel();
                }
            } catch (Exception ignored) {}

            try {
                NotificationManager manager = (NotificationManager) notifCtx.getSystemService(Context.NOTIFICATION_SERVICE);
                if (manager != null) {
                    int notifToCancel = lastAlertNotifId;
                    if (notifToCancel != -1) {
                        lastAlertNotifId = -1;
                        manager.cancel(notifToCancel);
                    }
                    synchronized (activeAlertNotifIds) {
                        for (Integer id : activeAlertNotifIds) {
                            if (id != null && id != -1 && id != SERVICE_NOTIFICATION_ID) {
                                manager.cancel(id);
                            }
                        }
                        activeAlertNotifIds.clear();
                    }
                }
            } catch (Exception ignored) {}
        }
    }

    private void startNativeAlarmLoop() {
        lastAlarmStartedElapsedMs = android.os.SystemClock.elapsedRealtime();
        if (isOwnerApp) {
            return;
        }
        if (isRiderApp && !isRiderOnDuty(getApplicationContext())) {
            stopNativeAlarm(false);
            return;
        }
        startNativeAlarmLoopForContext(getApplicationContext(), isRiderApp, isOwnerApp);
    }

    private static void startNativeAlarmLoopForContext(Context rawCtx, boolean riderFlag, boolean ownerFlag) {
        startNativeAlarmLoopForContext(rawCtx, riderFlag, ownerFlag, ALARM_AUTO_STOP_MS);
    }

    private static void startNativeAlarmLoopForContext(Context rawCtx, boolean riderFlag, boolean ownerFlag, long customTimeoutMs) {
        if (rawCtx == null) return;
        Context appCtx = rawCtx.getApplicationContext();
        final boolean isRiderApp = riderFlag;
        final boolean isOwnerApp = ownerFlag;
        lastAlarmStartedElapsedMs = android.os.SystemClock.elapsedRealtime();
        if (isOwnerApp) {
            return;
        }
        if (isRiderApp && !isRiderOnDuty(appCtx)) {
            stopNativeAlarm(false);
            return;
        }
        synchronized (alarmLock) {
            if (alarmTimeoutHandler != null && alarmTimeoutRunnable != null) {
                try {
                    alarmTimeoutHandler.removeCallbacks(alarmTimeoutRunnable);
                } catch (Exception ignored) {}
                alarmTimeoutRunnable = null;
            }
            if (alarmPlayer != null) {
                try {
                    if (alarmPlayer.isPlaying()) alarmPlayer.stop();
                } catch (Exception ignored) {}
                try {
                    alarmPlayer.release();
                } catch (Exception ignored) {}
                alarmPlayer = null;
            }
            if (activeRingtone != null) {
                try {
                    if (activeRingtone.isPlaying()) activeRingtone.stop();
                } catch (Exception ignored) {}
                activeRingtone = null;
            }
            stopProceduralSiren();
            registerAppContext(appCtx);
            acquireAlarmWakeLock(appCtx);

            // 1. Safeguard stream volume so alarm is loudly audible
            elevateAlarmVolumeIfNeeded(appCtx);
            int preferredUsage = resolveBestAlarmUsage(appCtx);

            // 2. Duck/pause YouTube or background music and claim exclusive audio
            acquireAudioFocus(appCtx, preferredUsage);

            // 3. Multi-Tier Audio Playback
            boolean audioStarted = false;

            // Tier 0: Dedicated Kitchen Audio (Funk Criminal or POS Chime) for Kitchen App
            if (!isRiderApp && !isOwnerApp) {
                String soundMode = getKitchenAlarmSoundMode(appCtx);
                if (!"classic_chime".equalsIgnoreCase(soundMode)) {
                    try {
                        int rawResId = appCtx.getResources().getIdentifier("kitchen_alarm", "raw", appCtx.getPackageName());
                        if (rawResId != 0) {
                            MediaPlayer mp = new MediaPlayer();
                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                                mp.setAudioAttributes(new AudioAttributes.Builder()
                                    .setUsage(AudioAttributes.USAGE_ALARM)
                                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                                    .build());
                            } else {
                                mp.setAudioStreamType(AudioManager.STREAM_ALARM);
                            }
                            android.content.res.AssetFileDescriptor afd = null;
                            try {
                                afd = appCtx.getResources().openRawResourceFd(rawResId);
                            } catch (Exception ignored) {}
                            if (afd != null) {
                                mp.setDataSource(afd.getFileDescriptor(), afd.getStartOffset(), afd.getLength());
                                try { afd.close(); } catch (Exception ignored) {}
                            } else {
                                mp.setDataSource(appCtx, Uri.parse("android.resource://" + appCtx.getPackageName() + "/" + rawResId));
                            }
                            mp.setLooping(true);
                            mp.setVolume(1.0f, 1.0f);
                            mp.prepare();
                            mp.start();
                            alarmPlayer = mp;
                            audioStarted = true;
                            Log.i(TAG, "Native kitchen alarm MediaPlayer started with R.raw.kitchen_alarm (USAGE_ALARM stream routing)");
                        }
                    } catch (Exception e) {
                        Log.w(TAG, "Could not play R.raw.kitchen_alarm: " + e.getMessage());
                    }
                }
                // If classic_chime mode is chosen OR if R.raw.kitchen_alarm failed to initialize:
                // Start procedural POS chime melody so Kitchen never falls through to the phone's system alarm
                if (!audioStarted) {
                    Log.i(TAG, "Starting procedural POS kitchen chime AudioTrack (bypasses device system alarm)");
                    boolean kitchenSirenOk = startProceduralSiren();
                    if (!kitchenSirenOk) {
                        startBundledRawAlarmFallback(appCtx, preferredUsage);
                    }
                    audioStarted = true;
                }
            }

            // Tier 0B: Dedicated Rider Audio: Fixed Permanent Classic Chime (Procedural POS Chime)
            if (isRiderApp && !audioStarted) {
                Log.i(TAG, "Starting Rider procedural POS classic chime AudioTrack (fixed permanent alarm, zero device alarm bleed)");
                boolean riderSirenOk = startProceduralSiren();
                if (!riderSirenOk) {
                    startBundledRawAlarmFallback(appCtx, preferredUsage);
                }
                audioStarted = true;
            }

            List<Uri> candidates = getAlarmCandidateUris(appCtx);

            // Tier 1: MediaPlayer with DataSource resolution
            if (!audioStarted) {
                for (Uri uri : candidates) {
                if (uri == null) continue;
                MediaPlayer mp = new MediaPlayer();
                try {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                        mp.setAudioAttributes(new AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_ALARM)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                            .build());
                    } else {
                        mp.setAudioStreamType(AudioManager.STREAM_ALARM);
                    }

                    try {
                        AssetFileDescriptor afd = appCtx.getContentResolver().openAssetFileDescriptor(uri, "r");
                        if (afd != null) {
                            mp.setDataSource(afd.getFileDescriptor(), afd.getStartOffset(), afd.getLength());
                            afd.close();
                        } else {
                            mp.setDataSource(appCtx, uri);
                        }
                    } catch (Exception e) {
                        mp.setDataSource(appCtx, uri);
                    }

                    mp.setLooping(true);
                    mp.prepare();
                    mp.start();
                    alarmPlayer = mp;
                    audioStarted = true;
                    Log.i(TAG, "Native alarm MediaPlayer successfully started with URI: " + uri);
                    break;
                } catch (Exception e) {
                    try {
                        mp.release();
                    } catch (Exception ignored) {}
                    Log.w(TAG, "MediaPlayer candidate failed for " + uri + ": " + e.getMessage());
                }
            }
            }

            // Tier 2: System Ringtone object (Bypasses Samsung One UI file sandbox restrictions)
            if (!audioStarted) {
                for (Uri uri : candidates) {
                    if (uri == null) continue;
                    try {
                        Ringtone ringtone = RingtoneManager.getRingtone(appCtx, uri);
                        if (ringtone != null) {
                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                                ringtone.setAudioAttributes(new AudioAttributes.Builder()
                                    .setUsage(AudioAttributes.USAGE_ALARM)
                                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                                    .build());
                            } else {
                                ringtone.setStreamType(AudioManager.STREAM_ALARM);
                            }
                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                                ringtone.setLooping(true);
                            }
                            ringtone.play();
                            activeRingtone = ringtone;
                            audioStarted = true;
                            Log.i(TAG, "Native alarm Ringtone successfully started with URI: " + uri);
                            break;
                        }
                    } catch (Exception e) {
                        Log.w(TAG, "Ringtone candidate failed for " + uri + ": " + e.getMessage());
                    }
                }
            }

            // Tier 3: Zero-dependency Procedural Kitchen Siren via AudioTrack
            if (!audioStarted) {
                Log.i(TAG, "All system ringtones failed. Starting procedural kitchen siren AudioTrack...");
                startProceduralSiren();
                audioStarted = true;
            }

            // Continuous hardware vibration pattern
            try {
                Vibrator v = (Vibrator) appCtx.getSystemService(Context.VIBRATOR_SERVICE);
                if (v != null && v.hasVibrator()) {
                    activeVibrator = v;
                    long[] pattern = new long[]{0, 500, 250, 500, 250, 700};
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        AudioAttributes vibeAttrs = new AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_ALARM)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                            .build();
                        v.vibrate(VibrationEffect.createWaveform(pattern, 0), vibeAttrs);
                    } else {
                        v.vibrate(pattern, 0);
                    }
                }
            } catch (Exception e) {
                Log.w(TAG, "Repeating vibrator start failed: " + e.getMessage());
            }

            // Auto-stop safety timeout (default 3 minutes, or bounded timed reminder e.g. 10 seconds)
            try {
                if (alarmTimeoutHandler == null) {
                    alarmTimeoutHandler = new Handler(Looper.getMainLooper());
                }
                final long effectiveTimeoutMs = customTimeoutMs > 0L ? customTimeoutMs : ALARM_AUTO_STOP_MS;
                final boolean isTimedReminder = effectiveTimeoutMs < ALARM_AUTO_STOP_MS;
                if (isTimedReminder) {
                    alarmTimeoutRunnable = () -> stopNativeAlarm(false);
                } else {
                    alarmTimeoutRunnable = OrderMonitorService::stopNativeAlarm;
                }
                alarmTimeoutHandler.postDelayed(alarmTimeoutRunnable, effectiveTimeoutMs);
            } catch (Exception e) {
                Log.w(TAG, "Alarm safety timeout scheduling failed: " + e.getMessage());
            }
        }
    }

    private void fireKitchenNoRiderReminder(String orderId, int wave, long waitMins, String custName, String total, String pickupCode) {
        try {
            if (isRiderApp || isOwnerApp || isCornerApp) return;
            NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager == null) return;

            String normalized = stripNotificationPrefix(orderId);
            String bareId = normalized.startsWith("#") ? normalized.substring(1).trim() : normalized;
            String reminderTag = "no-rider-" + bareId + "-w" + wave;
            int notifId = reminderTag.hashCode() & 0x7fffffff;
            int reqSlot = notifId & 0x0FFFFFFF;

            int pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                pendingFlags |= PendingIntent.FLAG_IMMUTABLE;
            }

            Intent intent = new Intent(this, MainActivity.class);
            intent.setAction(Intent.ACTION_MAIN);
            intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            PendingIntent pendingIntent = PendingIntent.getActivity(this, 0x10000000 | reqSlot, intent, pendingFlags);

            Intent stopIntent = new Intent(this, OrderMonitorService.class);
            stopIntent.setAction(ACTION_DISMISS_REMINDER);
            stopIntent.putExtra("notif_id", notifId);
            PendingIntent stopPendingIntent = PendingIntent.getService(this, 0x20000000 | reqSlot, stopIntent, pendingFlags);

            String title = "⏰ No Rider Assigned (" + wave + "/" + NO_RIDER_MAX_WAVES + ") • Order " + orderId;
            String msg = "Ready " + waitMins + "m ago • " + custName + (total.isEmpty() ? "" : " • " + total) +
                (pickupCode.isEmpty() ? "" : " • Code: " + pickupCode);

            NotificationCompat.Builder builder = new NotificationCompat.Builder(this, CHANNEL_ID_ALERTS)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(title)
                .setContentText(msg)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(msg))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_REMINDER)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setDefaults(NotificationCompat.DEFAULT_LIGHTS)
                .setVibrate(new long[]{0, 400, 200, 400})
                .setAutoCancel(true)
                .setDeleteIntent(stopPendingIntent)
                .setContentIntent(pendingIntent)
                .addAction(android.R.drawable.ic_menu_close_clear_cancel, "🛑 Stop Alarm", stopPendingIntent);

            if (!bareId.isEmpty()) {
                activeNoRiderNotifOrders.add(bareId);
            }
            manager.notify(notifId, builder.build());
            startTimedNativeAlarm(KITCHEN_NO_RIDER_ALARM_DURATION_MS);
        } catch (Exception e) {
            Log.w(TAG, "Kitchen no-rider reminder error: " + e.getMessage());
        }
    }

    private void fireHeadsUpNotification(String title, String message, String orderId) {
        try {
            if (isRiderApp && !isRiderOnDuty(this)) {
                stopNativeAlarm(false);
                return;
            }
            NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager == null) return;

            Intent intent = new Intent(this, MainActivity.class);
            intent.setAction(ACTION_STOP_ALARM);
            intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            intent.putExtra("order_id", orderId != null ? orderId : "");

            int notifId = (orderId != null && !orderId.isEmpty())
                ? (orderId.hashCode() & 0x7fffffff)
                : ((int) (System.currentTimeMillis() & 0x7fffffff));
            int reqSlot = notifId & 0x0FFFFFFF;

            int pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                pendingFlags |= PendingIntent.FLAG_IMMUTABLE;
            }
            PendingIntent pendingIntent = PendingIntent.getActivity(this, 0x10000000 | reqSlot, intent, pendingFlags);

            setLastAlertNotifId(notifId);
            registerActiveAlertOrder(orderId);

            Intent stopIntent = new Intent(this, OrderMonitorService.class);
            stopIntent.setAction(ACTION_STOP_ALARM);
            stopIntent.putExtra("notif_id", notifId);
            stopIntent.putExtra("order_id", orderId != null ? orderId : "");
            PendingIntent stopPendingIntent = PendingIntent.getService(this, 0x20000000 | reqSlot, stopIntent, pendingFlags);

            Uri soundUri = null;
            if (isRiderApp || isOwnerApp) {
                if (isOwnerApp) {
                    soundUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
                } else {
                    // Rider fixed permanent alarm: handled exclusively by startNativeAlarmLoop (Classic POS chime)
                    // Keep notification soundUri null to prevent phone's system alarm (night-time alarm) from firing
                    soundUri = null;
                }
            }

            NotificationCompat.Builder builder = new NotificationCompat.Builder(this, CHANNEL_ID_ALERTS)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(title)
                .setContentText(message)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(message))
                .setPriority(NotificationCompat.PRIORITY_MAX)
                .setCategory(NotificationCompat.CATEGORY_ALARM)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setDefaults(NotificationCompat.DEFAULT_LIGHTS)
                .setVibrate(new long[]{0, 500, 250, 500, 250, 700})
                .setAutoCancel(true)
                .setDeleteIntent(stopPendingIntent)
                .setContentIntent(pendingIntent);

            if (!isRiderApp) {
                if (!isMultiTenantFoodBlizApp()) {
                    builder.setFullScreenIntent(pendingIntent, true);
                }
            }

            if (soundUri != null) {
                builder.setSound(soundUri, AudioManager.STREAM_ALARM);
            }

            if (isRiderApp && orderId != null && !orderId.trim().isEmpty()) {
                Intent acceptIntent = new Intent(this, MainActivity.class);
                acceptIntent.setAction(ACTION_ACCEPT_ORDER);
                acceptIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
                acceptIntent.putExtra("order_id", orderId);
                acceptIntent.putExtra("notif_id", notifId);
                PendingIntent acceptPendingIntent = PendingIntent.getActivity(this, 0x30000000 | reqSlot, acceptIntent, pendingFlags);
                builder.addAction(android.R.drawable.ic_input_add, "✅ Accept Order", acceptPendingIntent);
            }

            if (!isOwnerApp) {
                builder.addAction(android.R.drawable.ic_menu_close_clear_cancel, "🛑 Stop Alarm", stopPendingIntent);
            }

            Notification notification = builder.build();
            notification.flags |= Notification.FLAG_INSISTENT;
            manager.notify(notifId, notification);

            if (!isOwnerApp) {
                startNativeAlarmLoop();
            }
        } catch (Exception e) {
            Log.e(TAG, "Error firing heads-up notification", e);
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_DISMISS_REMINDER.equals(intent.getAction())) {
            int notifId = intent.getIntExtra("notif_id", -1);
            if (notifId != -1) {
                try {
                    NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
                    if (manager != null) {
                        manager.cancel(notifId);
                    }
                } catch (Exception ignored) {}
            }
            if (activeRingingOrderIds.isEmpty()) {
                stopNativeAlarm(false);
            }
            return START_STICKY;
        }
        if (intent != null && ACTION_STOP_ALARM.equals(intent.getAction())) {
            int notifId = intent.getIntExtra("notif_id", -1);
            String stoppedOrderId = intent.getStringExtra("order_id");
            if (stoppedOrderId != null && !stoppedOrderId.isEmpty()) {
                markOrderAlarmAcknowledged(stoppedOrderId);
            }
            acknowledgeAllActiveAlarms();
            stopNativeAlarm();
            if (notifId != -1) {
                try {
                    NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
                    if (manager != null) {
                        manager.cancel(notifId);
                    }
                } catch (Exception ignored) {}
            }
            MainActivity.triggerWebAlarmStop();
            if (isRiderApp && !isRiderOnDuty(this)) {
                clearRiderTripStateStorageOnly(this);
                cancelKeepAliveWatchdogs(this);
                stopServiceAndDismissForeground();
                return START_NOT_STICKY;
            }
            return START_STICKY;
        }
        if (isRiderApp && !isRiderOnDuty(this)) {
            Log.i(TAG, "onStartCommand: Rider is Off Duty / On Break; stopping service and clearing watchdogs");
            clearRiderTripStateStorageOnly(this);
            cancelKeepAliveWatchdogs(this);
            stopServiceAndDismissForeground();
            return START_NOT_STICKY;
        }
        if (isMultiTenantFoodBlizApp()) {
            android.content.SharedPreferences prefs = getSharedPreferences("savera_kitchen_prefs", Context.MODE_PRIVATE);
            String savedBase = prefs != null ? prefs.getString("saved_restaurant_base_url", null) : null;
            if (savedBase == null || savedBase.trim().isEmpty() || !savedBase.startsWith("https://")) {
                stopServiceAndDismissForeground();
                return START_NOT_STICKY;
            }
        }
        startPolling();
        return START_STICKY; // Tell Android to auto-recreate service if killed
    }

    private void scheduleKeepAliveWatchdog() {
        if (isRiderApp && !isRiderOnDuty(this)) {
            cancelKeepAliveWatchdogs(this);
            return;
        }
        try {
            Intent watchdogIntent = new Intent(getApplicationContext(), OrderMonitorReceiver.class);
            watchdogIntent.setAction(OrderMonitorReceiver.ACTION_RESTART_MONITOR);
            int pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                pendingFlags |= PendingIntent.FLAG_IMMUTABLE;
            }
            PendingIntent watchdogPending = PendingIntent.getBroadcast(
                getApplicationContext(),
                1003,
                watchdogIntent,
                pendingFlags
            );
            AlarmManager am = (AlarmManager) getApplicationContext().getSystemService(Context.ALARM_SERVICE);
            if (am != null) {
                am.setInexactRepeating(
                    AlarmManager.ELAPSED_REALTIME_WAKEUP,
                    SystemClock.elapsedRealtime() + 15 * 60 * 1000L,
                    15 * 60 * 1000L,
                    watchdogPending
                );
            }
        } catch (Exception e) {
            Log.w(TAG, "Watchdog alarm scheduling failed: " + e.getMessage());
        }
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        if (isRiderApp && !isRiderOnDuty(this)) {
            cancelKeepAliveWatchdogs(this);
            super.onTaskRemoved(rootIntent);
            return;
        }
        // Re-schedule service restart via OrderMonitorReceiver when user swipes away app from recents
        try {
            Intent restartBroadcast = new Intent(getApplicationContext(), OrderMonitorReceiver.class);
            restartBroadcast.setAction(OrderMonitorReceiver.ACTION_RESTART_MONITOR);
            int pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                pendingFlags |= PendingIntent.FLAG_IMMUTABLE;
            }
            PendingIntent restartPending = PendingIntent.getBroadcast(
                getApplicationContext(),
                1002,
                restartBroadcast,
                pendingFlags
            );
            AlarmManager alarmService = (AlarmManager) getApplicationContext().getSystemService(Context.ALARM_SERVICE);
            if (alarmService != null) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    if (alarmService.canScheduleExactAlarms()) {
                        alarmService.setExactAndAllowWhileIdle(
                            AlarmManager.ELAPSED_REALTIME_WAKEUP,
                            SystemClock.elapsedRealtime() + 1500,
                            restartPending
                        );
                    } else {
                        alarmService.setAndAllowWhileIdle(
                            AlarmManager.ELAPSED_REALTIME_WAKEUP,
                            SystemClock.elapsedRealtime() + 1500,
                            restartPending
                        );
                    }
                } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    alarmService.setExactAndAllowWhileIdle(
                        AlarmManager.ELAPSED_REALTIME_WAKEUP,
                        SystemClock.elapsedRealtime() + 1500,
                        restartPending
                    );
                } else {
                    alarmService.set(
                        AlarmManager.ELAPSED_REALTIME_WAKEUP,
                        SystemClock.elapsedRealtime() + 1500,
                        restartPending
                    );
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "Error scheduling task restart: " + e.getMessage());
        }
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        isRunning = false;
        stopNativeAlarm(false);
        if (pollingThread != null) {
            pollingThread.interrupt();
        }
        try {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                nm.cancel(SERVICE_NOTIFICATION_ID);
            }
        } catch (Exception ignored) {}
        if (activeInstance == this) {
            activeInstance = null;
        }
        super.onDestroy();
    }

    private String extractPickupCode(JSONObject order, String orderId) {
        String code = order != null ? order.optString("pickup_code", "").trim() : "";
        if (!code.isEmpty()) return code;
        if (orderId == null) return "";
        String digits = orderId.replaceAll("\\D+", "");
        if (digits.length() >= 4) {
            return digits.substring(digits.length() - 4);
        }
        return digits;
    }

    private long parseCreatedAtMillis(JSONObject order) {
        return parseTimestampFieldMillis(order, "created_at");
    }

    private long parseTimestampFieldMillis(JSONObject order, String fieldName) {
        if (order == null || fieldName == null || fieldName.isEmpty() || order.isNull(fieldName)) return 0L;
        long numeric = order.optLong(fieldName, 0L);
        if (numeric > 0L) return numeric;
        String raw = order.optString(fieldName, "").trim();
        if (raw.isEmpty()) return 0L;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                try {
                    return java.time.OffsetDateTime.parse(raw).toInstant().toEpochMilli();
                } catch (Exception ignoredOffset) {
                    return java.time.Instant.parse(raw).toEpochMilli();
                }
            }
        } catch (Exception ignored) {}
        try {
            java.text.SimpleDateFormat sdf = new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", java.util.Locale.US);
            sdf.setTimeZone(java.util.TimeZone.getTimeZone("UTC"));
            java.util.Date d = sdf.parse(raw.length() >= 19 ? raw.substring(0, 19) : raw);
            return d != null ? d.getTime() : 0L;
        } catch (Exception ignored) {
            return 0L;
        }
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
