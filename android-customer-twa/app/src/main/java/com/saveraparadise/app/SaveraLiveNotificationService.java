package com.saveraparadise.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.drawable.Icon;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.util.Log;
import android.widget.RemoteViews;

import androidx.annotation.DrawableRes;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.annotation.RequiresApi;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

import com.google.androidbrowserhelper.trusted.DelegationService;

import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Custom Trusted Web Activity DelegationService that intercepts Chrome delegated Web Push
 * notifications tagged with `savera-order-*` and upgrades them into Zomato-style live
 * lock-screen order-tracking cards with zero Firebase/FCM dependency.
 */
public class SaveraLiveNotificationService extends DelegationService {

    private static final String TAG = "SaveraLiveNotifSvc";
    private static final String ORDER_TAG_MARKER = "savera-order-";
    public static final String CHANNEL_ID_LIVE_ORDERS = "savera_live_order_updates";
    private static final String CHANNEL_NAME_LIVE_ORDERS = "Live Order Tracking";
    private static final String CHANNEL_DESC_LIVE_ORDERS =
            "Real-time lock-screen status and delivery ETA updates for your Savera Paradise orders.";

    private static final String EXTRA_REQUEST_PROMOTED_ONGOING = "android.requestPromotedOngoing";
    private static final Pattern ETA_MINUTES_PATTERN =
            Pattern.compile("\\b(\\d{1,3})\\s*(?:minutes?|mins?|m)\\b", Pattern.CASE_INSENSITIVE);

    private static final int MAX_STAGE_CACHE_ENTRIES = 64;
    private static final Map<String, String> LAST_STAGE_BY_KEY = new ConcurrentHashMap<>();

    static final class OrderStage {
        final String key;
        final int progress;
        final boolean isActive;
        @DrawableRes
        final int iconRes;
        @Nullable
        final String shortEta;

        OrderStage(
                String key,
                int progress,
                boolean isActive,
                @DrawableRes int iconRes,
                @Nullable String shortEta
        ) {
            this.key = key;
            this.progress = progress;
            this.isActive = isActive;
            this.iconRes = iconRes;
            this.shortEta = shortEta;
        }
    }

    @Override
    public boolean onNotifyNotificationWithChannel(
            String platformTag,
            int platformId,
            Notification notification,
            String channelName
    ) {
        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            return false;
        }

        if (platformTag == null || !platformTag.contains(ORDER_TAG_MARKER) || notification == null) {
            return delegateSafely(platformTag, platformId, notification, channelName);
        }

        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) {
            return delegateSafely(platformTag, platformId, notification, channelName);
        }
        if (Build.VERSION.SDK_INT >= 24 && !nm.areNotificationsEnabled()) {
            return false;
        }

        try {
            ensureLiveOrderChannel(nm);

            Bundle extras = notification.extras;
            String title = extractCharSequence(extras, Notification.EXTRA_TITLE, "Order Update · Savera Paradise");
            String body = extractCharSequence(extras, Notification.EXTRA_TEXT, "Tap to view live order tracker");

            OrderStage stage = detectOrderStage(title, body);
            String stateKey = platformTag + "|" + platformId;
            String previousStageKey = LAST_STAGE_BY_KEY.get(stateKey);
            boolean delegatedSilent = (notification.flags & Notification.FLAG_ONLY_ALERT_ONCE) != 0;
            boolean onlyAlertOnce = delegatedSilent || stage.key.equals(previousStageKey);

            if (!stage.isActive) {
                LAST_STAGE_BY_KEY.remove(stateKey);
            } else {
                if (LAST_STAGE_BY_KEY.size() >= MAX_STAGE_CACHE_ENTRIES) {
                    LAST_STAGE_BY_KEY.clear();
                }
                LAST_STAGE_BY_KEY.put(stateKey, stage.key);
            }

            PendingIntent contentIntent = notification.contentIntent != null
                    ? notification.contentIntent
                    : createFallbackTrackerIntent(platformTag);
            PendingIntent deleteIntent = notification.deleteIntent;
            long whenTs = notification.when > 0 ? notification.when : System.currentTimeMillis();

            Notification customNotification;
            if (Build.VERSION.SDK_INT >= 36) {
                try {
                    customNotification = buildAndroid16PromotedOrderNotification(
                            title,
                            body,
                            stage,
                            onlyAlertOnce,
                            whenTs,
                            contentIntent,
                            deleteIntent
                    );
                } catch (Throwable oemErr) {
                    Log.w(TAG, "Android 16 ProgressStyle failed on this ROM; falling back to RemoteViews card.", oemErr);
                    customNotification = buildLegacyCardOrderNotification(
                            title,
                            body,
                            stage,
                            onlyAlertOnce,
                            whenTs,
                            contentIntent,
                            deleteIntent
                    );
                }
            } else {
                customNotification = buildLegacyCardOrderNotification(
                        title,
                        body,
                        stage,
                        onlyAlertOnce,
                        whenTs,
                        contentIntent,
                        deleteIntent
                );
            }

            postSystemNotification(nm, platformTag, platformId, customNotification);
            return true;
        } catch (Throwable err) {
            Log.w(TAG, "Failed to render custom live order notification; falling back to TWA default.", err);
            return delegateSafely(platformTag, platformId, notification, channelName);
        }
    }

    @SuppressLint("MissingPermission")
    private boolean delegateSafely(
            String platformTag,
            int platformId,
            Notification notification,
            String channelName
    ) {
        try {
            return super.onNotifyNotificationWithChannel(platformTag, platformId, notification, channelName);
        } catch (SecurityException se) {
            Log.w(TAG, "Delegated notification rejected due to missing notification permission.", se);
            return false;
        }
    }

    @Override
    public void onCancelNotification(String platformTag, int platformId) {
        if (platformTag != null) {
            LAST_STAGE_BY_KEY.remove(platformTag + "|" + platformId);
        }
        super.onCancelNotification(platformTag, platformId);
    }

    @SuppressLint("MissingPermission")
    private void postSystemNotification(
            @NonNull NotificationManager nm,
            @NonNull String tag,
            int id,
            @NonNull Notification notification
    ) {
        nm.notify(tag, id, notification);
    }

    private void ensureLiveOrderChannel(@NonNull NotificationManager nm) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return;
        }
        NotificationChannel existing = nm.getNotificationChannel(CHANNEL_ID_LIVE_ORDERS);
        if (existing == null) {
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID_LIVE_ORDERS,
                    CHANNEL_NAME_LIVE_ORDERS,
                    NotificationManager.IMPORTANCE_HIGH
            );
            channel.setDescription(CHANNEL_DESC_LIVE_ORDERS);
            channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            channel.enableVibration(true);
            nm.createNotificationChannel(channel);
        }
    }

    @RequiresApi(36)
    @NonNull
    private Notification buildAndroid16PromotedOrderNotification(
            @NonNull String title,
            @NonNull String body,
            @NonNull OrderStage stage,
            boolean onlyAlertOnce,
            long whenTs,
            @Nullable PendingIntent contentIntent,
            @Nullable PendingIntent deleteIntent
    ) {
        int clampedProgress = Math.max(0, Math.min(100, stage.progress));
        int segmentColorRes = resolveAccentColorRes(stage);
        int segmentColor = ContextCompat.getColor(this, segmentColorRes);
        int brandColor = ContextCompat.getColor(this, R.color.savera_notif_brand);

        Notification.ProgressStyle progressStyle = new Notification.ProgressStyle()
                .setProgress(clampedProgress)
                .setStyledByProgress(true)
                .addProgressSegment(new Notification.ProgressStyle.Segment(100).setColor(segmentColor))
                .setProgressStartIcon(Icon.createWithResource(this, R.drawable.ic_notif_bag))
                .setProgressEndIcon(Icon.createWithResource(this, R.drawable.ic_notif_home))
                .setProgressTrackerIcon(Icon.createWithResource(this, stage.iconRes));

        Notification.Builder builder = new Notification.Builder(this, CHANNEL_ID_LIVE_ORDERS)
                .setSmallIcon(R.drawable.ic_stat_savera)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(progressStyle)
                .setOngoing(stage.isActive)
                .setAutoCancel(!stage.isActive)
                .setOnlyAlertOnce(onlyAlertOnce)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setCategory(Notification.CATEGORY_PROGRESS)
                .setColor(brandColor)
                .setWhen(whenTs)
                .setShowWhen(true);

        if (stage.shortEta != null && !stage.shortEta.isEmpty()) {
            builder.setShortCriticalText(stage.shortEta);
        }
        if (stage.isActive) {
            Bundle extras = new Bundle();
            extras.putBoolean(EXTRA_REQUEST_PROMOTED_ONGOING, true);
            builder.addExtras(extras);
        }
        if (contentIntent != null) {
            builder.setContentIntent(contentIntent);
        }
        if (deleteIntent != null) {
            builder.setDeleteIntent(deleteIntent);
        }
        return builder.build();
    }

    @NonNull
    private Notification buildLegacyCardOrderNotification(
            @NonNull String title,
            @NonNull String body,
            @NonNull OrderStage stage,
            boolean onlyAlertOnce,
            long whenTs,
            @Nullable PendingIntent contentIntent,
            @Nullable PendingIntent deleteIntent
    ) {
        int clampedProgress = Math.max(0, Math.min(100, stage.progress));
        RemoteViews cardViews = new RemoteViews(getPackageName(), R.layout.notification_live_order);
        cardViews.setTextViewText(R.id.tv_order_title, title);
        cardViews.setTextViewText(R.id.tv_order_subtitle, body);
        cardViews.setImageViewResource(R.id.iv_stage_icon, stage.iconRes);
        cardViews.setProgressBar(R.id.pb_order_progress, 100, clampedProgress, false);

        NotificationCompat.Builder builder = new NotificationCompat.Builder(this, CHANNEL_ID_LIVE_ORDERS)
                .setSmallIcon(R.drawable.ic_stat_savera)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.DecoratedCustomViewStyle())
                .setCustomContentView(cardViews)
                .setCustomBigContentView(cardViews)
                .setOngoing(stage.isActive)
                .setAutoCancel(!stage.isActive)
                .setOnlyAlertOnce(onlyAlertOnce)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_PROGRESS)
                .setColor(ContextCompat.getColor(this, resolveAccentColorRes(stage)))
                .setWhen(whenTs)
                .setShowWhen(true);

        if (contentIntent != null) {
            builder.setContentIntent(contentIntent);
        }
        if (deleteIntent != null) {
            builder.setDeleteIntent(deleteIntent);
        }
        return builder.build();
    }

    private int resolveAccentColorRes(@NonNull OrderStage stage) {
        if ("delivered".equals(stage.key)) {
            return R.color.savera_notif_delivered;
        }
        if ("cancelled".equals(stage.key)) {
            return R.color.savera_notif_cancelled;
        }
        return R.color.savera_notif_brand;
    }

    @NonNull
    private PendingIntent createFallbackTrackerIntent(@NonNull String platformTag) {
        int markerIdx = platformTag.indexOf(ORDER_TAG_MARKER);
        String orderId = markerIdx >= 0
                ? platformTag.substring(markerIdx + ORDER_TAG_MARKER.length()).replaceAll("^#+", "").trim()
                : "";
        String url = orderId.isEmpty()
                ? "https://saveraparadise.foodbliz.in/"
                : "https://saveraparadise.foodbliz.in/?trackOrder=" + Uri.encode(orderId);

        Intent intent = new Intent(this, SaveraLauncherActivity.class);
        intent.setAction(Intent.ACTION_VIEW);
        intent.setData(Uri.parse(url));
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);

        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        return PendingIntent.getActivity(this, Math.abs(platformTag.hashCode()), intent, flags);
    }

    @NonNull
    private static String extractCharSequence(
            @Nullable Bundle extras,
            @NonNull String key,
            @NonNull String fallback
    ) {
        if (extras == null) return fallback;
        CharSequence val = extras.getCharSequence(key);
        if (val == null) return fallback;
        String str = val.toString().trim();
        return str.isEmpty() ? fallback : str;
    }

    @NonNull
    static OrderStage detectOrderStage(@Nullable String rawTitle, @Nullable String rawBody) {
        String title = rawTitle == null ? "" : rawTitle;
        String body = rawBody == null ? "" : rawBody;
        String combined = (title + " " + body).toLowerCase(Locale.ROOT);

        if (combined.contains("cancelled") || combined.contains("canceled")) {
            return new OrderStage("cancelled", 0, false, R.drawable.ic_stage_cancelled, null);
        }
        if (combined.contains("delivered") || combined.contains("enjoy your meal")) {
            return new OrderStage("delivered", 100, false, R.drawable.ic_stage_delivered, null);
        }
        if (combined.contains("arriving") || combined.contains("on the way") || combined.contains("out for delivery")) {
            String eta = extractShortEta(title, body);
            return new OrderStage("on_the_way", 85, true, R.drawable.ic_stage_rider, eta);
        }
        if (combined.contains("packed")
                || combined.contains("ready")
                || combined.contains("collecting")
                || combined.contains("picked up")) {
            return new OrderStage("ready_for_pickup", 65, true, R.drawable.ic_stage_packed, null);
        }
        if (combined.contains("preparing") || combined.contains("cooking")) {
            String eta = extractShortEta(title, body);
            return new OrderStage("cooking", 45, true, R.drawable.ic_stage_cooking, eta);
        }
        if (combined.contains("confirmed") || combined.contains("accepted")) {
            return new OrderStage("accepted", 20, true, R.drawable.ic_stage_confirmed, null);
        }
        return new OrderStage("update", 20, true, R.drawable.ic_stage_confirmed, extractShortEta(title, body));
    }

    @Nullable
    static String extractShortEta(@Nullable String title, @Nullable String body) {
        for (String candidate : new String[]{title, body}) {
            if (candidate == null || candidate.isEmpty()) continue;
            Matcher m = ETA_MINUTES_PATTERN.matcher(candidate);
            if (m.find()) {
                return m.group(1) + "m";
            }
        }
        return null;
    }
}
