package com.sascrispy.portal;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.NotificationManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.IntentSender;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.location.Location;
import android.location.LocationManager;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.GeolocationPermissions;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.SslErrorHandler;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;

import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.IntentSenderRequest;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout;

import com.google.android.gms.common.api.ResolvableApiException;
import com.google.android.gms.location.FusedLocationProviderClient;
import com.google.android.gms.location.LocationCallback;
import com.google.android.gms.location.LocationRequest;
import com.google.android.gms.location.LocationResult;
import com.google.android.gms.location.LocationServices;
import com.google.android.gms.location.LocationSettingsRequest;
import com.google.android.gms.location.LocationSettingsResponse;
import com.google.android.gms.location.Priority;
import com.google.android.gms.location.SettingsClient;
import com.google.android.gms.tasks.CancellationTokenSource;
import com.google.android.gms.tasks.Task;
import org.json.JSONObject;
import com.google.android.play.core.appupdate.AppUpdateInfo;
import com.google.android.play.core.appupdate.AppUpdateManager;
import com.google.android.play.core.appupdate.AppUpdateManagerFactory;
import com.google.android.play.core.appupdate.AppUpdateOptions;
import com.google.android.play.core.install.InstallStateUpdatedListener;
import com.google.android.play.core.install.model.AppUpdateType;
import com.google.android.play.core.install.model.InstallStatus;
import com.google.android.play.core.install.model.UpdateAvailability;

public class MainActivity extends AppCompatActivity {

    private WebView webView;
    private ProgressBar progressBar;
    private SwipeRefreshLayout swipeRefresh;
    private LinearLayout errorOverlay;
    private TextView errorTitleView;
    private TextView errorDetailView;
    private Button btnErrorResetUrl;
    private boolean mainFrameLoadFailed = false;
    private int renderCrashCount = 0;
    private static final int PERMISSION_REQUEST_CODE = 1001;
    private static final int GPS_ENABLE_REQUEST_CODE = 1003;
    private static final long PLAY_UPDATE_RECHECK_MS = 5 * 60 * 1000L;
    private AppUpdateManager appUpdateManager;
    private boolean playUpdatePromptShownThisSession = false;
    private long lastPlayUpdateCheckMs = 0L;
    private InstallStateUpdatedListener playInstallStateListener = null;
    private boolean isPlayInstallListenerRegistered = false;

    private final ActivityResultLauncher<IntentSenderRequest> playUpdateLauncher =
        registerForActivityResult(
            new ActivityResultContracts.StartIntentSenderForResult(),
            result -> {
                if (result.getResultCode() != RESULT_OK) {
                    playUpdatePromptShownThisSession = false;
                    android.util.Log.w("MainActivity", "Play in-app update ended with resultCode=" + result.getResultCode());
                }
            }
        );
    private static java.lang.ref.WeakReference<MainActivity> activeActivityRef = null;
    private volatile String lastKnownUrl = "";
    private String pendingNativeAcceptOrderId = null;
    private String pendingNativeAcceptGpsJson = null;
    private boolean pendingNativeAcceptGpsResolved = false;
    private int pendingNativeAcceptSeq = 0;
    private int pendingNativeAcceptRetries = 0;
    private boolean isPortalPageFinished = false;
    private int nativeAcceptSeq = 0;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private CancellationTokenSource activeAcceptGpsCancelSource = null;
    private FusedLocationProviderClient riderFusedLocationClient = null;
    private LocationCallback riderLocationCallback = null;
    private volatile boolean isRiderLocationUpdatesActive = false;
    private volatile String lastRiderNativeGpsJson = null;
    private volatile long lastRiderNativeGpsTimestamp = 0L;
    private boolean isLocationReceiverRegistered = false;
    private BroadcastReceiver locationProviderReceiver = null;
    private Boolean lastReportedLocationEnabled = null;

    public static void triggerWebAlarmStop() {
        MainActivity act = activeActivityRef != null ? activeActivityRef.get() : null;
        if (act != null && act.webView != null) {
            final String ackJson = OrderMonitorService.getAcknowledgedAlarmIdsJson();
            act.runOnUiThread(() -> {
                act.webView.evaluateJavascript(
                    "if (typeof window.__syncNativeAcknowledgedAlarms === 'function') window.__syncNativeAcknowledgedAlarms(" + ackJson + "); " +
                    "if (typeof window.__stopRiderAlarmFromNative === 'function') window.__stopRiderAlarmFromNative(" + ackJson + "); " +
                    "if (typeof window.__stopKitchenAlarmFromNative === 'function') window.__stopKitchenAlarmFromNative(" + ackJson + ");",
                    null
                );
            });
        }
    }

    public String getCurrentUrl() {
        if (lastKnownUrl != null && !lastKnownUrl.isEmpty()) {
            return lastKnownUrl;
        }
        return null;
    }

    public static boolean isTrustedPortalHost(String host) {
        if (host == null) return false;
        String h = host.toLowerCase().trim();
        return h.equals("saveraparadise.foodbliz.in") ||
               h.endsWith(".saveraparadise.foodbliz.in") ||
               h.equals("saveraparadise.pages.dev") ||
               h.endsWith(".saveraparadise.pages.dev") ||
               h.equals("foodbliz.in") ||
               h.endsWith(".foodbliz.in") ||
               h.equals("localhost") ||
               h.equals("127.0.0.1") ||
               h.equals("10.0.2.2");
    }

    public static boolean isTrustedHost(String host) {
        if (host == null) return false;
        String h = host.toLowerCase().trim();
        if (isTrustedPortalHost(h)) return true;
        // Trusted payment gateway hosts for customer checkout redirects
        return h.equals("cashfree.com") ||
               h.endsWith(".cashfree.com");
    }

    public static void syncNativeAcknowledgedAlarmsToWebView() {
        MainActivity act = activeActivityRef != null ? activeActivityRef.get() : null;
        if (act != null && act.webView != null) {
            final String ackJson = OrderMonitorService.getAcknowledgedAlarmIdsJson();
            act.runOnUiThread(() -> {
                act.webView.evaluateJavascript(
                    "if (typeof window.__syncNativeAcknowledgedAlarms === 'function') window.__syncNativeAcknowledgedAlarms(" + ackJson + ");",
                    null
                );
            });
        }
    }

    public static void triggerNativeGpsEnablePrompt() {
        MainActivity act = activeActivityRef != null ? activeActivityRef.get() : null;
        if (act != null) {
            act.runOnUiThread(act::promptToEnableDeviceGps);
        }
    }

    public static void triggerPlayStoreUpdateCheck() {
        MainActivity act = activeActivityRef != null ? activeActivityRef.get() : null;
        if (act != null) {
            act.runOnUiThread(() -> act.checkForPlayStoreUpdates(true));
        }
    }

    @Nullable
    public static String getLastRiderNativeGpsJson() {
        MainActivity act = activeActivityRef != null ? activeActivityRef.get() : null;
        if (act == null || !act.isDeviceLocationEnabled() || !act.hasAnyLocationPermission()) {
            return null;
        }
        long ageMs = System.currentTimeMillis() - act.lastRiderNativeGpsTimestamp;
        if (act.lastRiderNativeGpsJson != null && ageMs >= 0L && ageMs <= 10 * 60 * 1000L) {
            return act.lastRiderNativeGpsJson;
        }
        return null;
    }

    public static void triggerImmediateNativeLocationFix() {
        MainActivity act = activeActivityRef != null ? activeActivityRef.get() : null;
        if (act != null && act.getPackageName().toLowerCase().contains("rider")) {
            act.runOnUiThread(() -> {
                if (!act.hasAnyLocationPermission()) {
                    return;
                }
                if (!act.isDeviceLocationEnabled()) {
                    act.stopRiderFusedLocationUpdates();
                    act.notifyWebViewGpsDisabled();
                    return;
                }
                if (OrderMonitorService.isRiderOnDuty(act)) {
                    act.startRiderFusedLocationUpdates(true);
                }
            });
        }
    }

    public static void onRiderDutyChanged(boolean onDuty) {
        MainActivity act = activeActivityRef != null ? activeActivityRef.get() : null;
        if (act != null && act.getPackageName().toLowerCase().contains("rider")) {
            act.runOnUiThread(() -> {
                if (onDuty && act.hasAnyLocationPermission() && act.isDeviceLocationEnabled()) {
                    act.startRiderFusedLocationUpdates(true);
                    act.notifyWebViewGpsEnabled();
                } else if (!onDuty) {
                    act.stopRiderFusedLocationUpdates();
                }
            });
        }
    }

    public boolean hasAnyLocationPermission() {
        try {
            boolean hasFine = ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED;
            boolean hasCoarse = ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
            return hasFine || hasCoarse;
        } catch (Exception e) {
            return false;
        }
    }

    public static void updateRiderScreenWakeFlag(boolean onDuty) {
        MainActivity act = activeActivityRef != null ? activeActivityRef.get() : null;
        if (act != null && act.getPackageName().toLowerCase().contains("rider")) {
            act.runOnUiThread(() -> {
                try {
                    if (onDuty) {
                        act.getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                    } else {
                        act.getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                    }
                } catch (Exception ignored) {}
            });
        }
    }

    public void reloadPortalWebView() {
        if (webView != null) {
            webView.reload();
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        activeActivityRef = new java.lang.ref.WeakReference<>(this);
        setContentView(R.layout.activity_main);

        // Keep screen on for Kitchen Admin and active Rider Navigation (allow Rider phone screen sleep on Break)
        boolean isRiderPkg = getPackageName().toLowerCase().contains("rider");
        if (!isRiderPkg || OrderMonitorService.isRiderOnDuty(this)) {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        }

        // Turn screen on and show over lock screen ONLY for dedicated Kitchen/Corner tablet.
        // For Rider smartphones, do NOT permanently show over lock screen to prevent double phone-unlock.
        boolean isKitchenTablet = getPackageName().toLowerCase().contains("kitchen");
        if (isKitchenTablet) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
                setShowWhenLocked(true);
                setTurnScreenOn(true);
            } else {
                getWindow().addFlags(
                    WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED |
                    WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
                );
            }
        } else if (getPackageName().toLowerCase().contains("corner")) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
                setShowWhenLocked(true);
                setTurnScreenOn(true);
            } else {
                getWindow().addFlags(
                    WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED |
                    WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
                );
            }
        }

        progressBar = findViewById(R.id.progressBar);
        swipeRefresh = findViewById(R.id.swipeRefresh);
        webView = findViewById(R.id.webView);

        setupWebView();
        requestAppPermissions();
        OrderMonitorService.registerAppContext(this);
        checkForPlayStoreUpdates(true);

        boolean isRiderPackage = getPackageName().toLowerCase().contains("rider");
        boolean isKitchenPlayPackage = getPackageName().toLowerCase().contains("foodbliz.kitchen");
        boolean isCornerPlayPackage = getPackageName().toLowerCase().contains("foodbliz.corner");

        // Kitchen tablet, Corner partner, and Rider app run background OrderMonitorService
        if (shouldRunOrderMonitorService()) {
            startOrderMonitorService();
            if (!isRiderPackage && !isKitchenPlayPackage && !isCornerPlayPackage) {
                requestBatteryOptimizationExemption();
            }
        }

        String targetUrl = getString(R.string.portal_url);
        if (isRiderPackage) {
            try {
                android.content.SharedPreferences prefs = getSharedPreferences("savera_kitchen_prefs", MODE_PRIVATE);
                String savedBase = prefs != null ? prefs.getString("saved_restaurant_base_url", null) : null;
                if (savedBase != null && savedBase.startsWith("https://")) {
                    targetUrl = savedBase.replaceAll("/+$", "") + "/delivery";
                }
            } catch (Exception ignored) {}
        } else if (isKitchenPlayPackage) {
            try {
                android.content.SharedPreferences prefs = getSharedPreferences("savera_kitchen_prefs", MODE_PRIVATE);
                String savedBase = prefs != null ? prefs.getString("saved_restaurant_base_url", null) : null;
                if (savedBase != null && savedBase.startsWith("https://")) {
                    targetUrl = savedBase.replaceAll("/+$", "") + "/admin";
                }
            } catch (Exception ignored) {}
        } else if (isCornerPlayPackage) {
            try {
                android.content.SharedPreferences prefs = getSharedPreferences("savera_kitchen_prefs", MODE_PRIVATE);
                String savedBase = prefs != null ? prefs.getString("saved_restaurant_base_url", null) : null;
                if (savedBase != null && savedBase.startsWith("https://")) {
                    targetUrl = savedBase.replaceAll("/+$", "") + "/corner";
                }
            } catch (Exception ignored) {}
        }
        lastKnownUrl = targetUrl;
        if (savedInstanceState == null) {
            webView.loadUrl(targetUrl);
        } else {
            webView.restoreState(savedInstanceState);
            isPortalPageFinished = true;
        }

        swipeRefresh.setOnRefreshListener(() -> {
            final boolean hadFailure = mainFrameLoadFailed;
            hideWebErrorOverlay();
            mainFrameLoadFailed = false;
            if (webView == null) {
                rebuildWebViewAndLoad(resolveTargetPortalUrl());
                return;
            }
            webView.evaluateJavascript("try { localStorage.setItem('quickbite_pending_gps_resync', Date.now().toString()); } catch(e){}", null);
            String currentOrTarget = (lastKnownUrl != null && lastKnownUrl.startsWith("http"))
                ? lastKnownUrl
                : resolveTargetPortalUrl();
            if (hadFailure) {
                webView.loadUrl(currentOrTarget);
            } else {
                webView.reload();
            }
        });

        handleNativeAcceptOrderIntent(getIntent());
    }

    private String resolveTargetPortalUrl() {
        String targetUrl = getString(R.string.portal_url);
        String pkg = getPackageName().toLowerCase();
        boolean isRiderPackage = pkg.contains("rider");
        boolean isKitchenPlayPackage = pkg.contains("foodbliz.kitchen");
        boolean isCornerPlayPackage = pkg.contains("foodbliz.corner");
        try {
            android.content.SharedPreferences prefs = getSharedPreferences("savera_kitchen_prefs", MODE_PRIVATE);
            String savedBase = prefs != null ? prefs.getString("saved_restaurant_base_url", null) : null;
            if (savedBase != null && savedBase.startsWith("https://")) {
                String cleanBase = savedBase.replaceAll("/+$", "");
                if (isRiderPackage) return cleanBase + "/delivery";
                if (isKitchenPlayPackage) return cleanBase + "/admin";
                if (isCornerPlayPackage) return cleanBase + "/corner";
            }
        } catch (Exception ignored) {}
        return targetUrl;
    }

    private int dpToPx(int dp) {
        return Math.round(TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP,
            dp,
            getResources().getDisplayMetrics()
        ));
    }

    private void ensureErrorOverlay() {
        if (errorOverlay != null || swipeRefresh == null) return;
        ViewGroup parent = (ViewGroup) swipeRefresh.getParent();
        if (parent == null) return;

        errorOverlay = new LinearLayout(this);
        errorOverlay.setOrientation(LinearLayout.VERTICAL);
        errorOverlay.setGravity(Gravity.CENTER);
        errorOverlay.setBackgroundColor(Color.parseColor("#140D0A"));
        errorOverlay.setPadding(dpToPx(24), dpToPx(24), dpToPx(24), dpToPx(24));
        errorOverlay.setClickable(true);
        errorOverlay.setFocusable(true);
        errorOverlay.setVisibility(View.GONE);

        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setGravity(Gravity.CENTER_HORIZONTAL);
        card.setPadding(dpToPx(22), dpToPx(24), dpToPx(22), dpToPx(22));
        GradientDrawable cardBg = new GradientDrawable();
        cardBg.setColor(Color.parseColor("#1F1612"));
        cardBg.setCornerRadius(dpToPx(18));
        cardBg.setStroke(dpToPx(1), Color.parseColor("#44352C"));
        card.setBackground(cardBg);

        errorTitleView = new TextView(this);
        errorTitleView.setTextColor(Color.parseColor("#FAF9F6"));
        errorTitleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 18);
        errorTitleView.setTypeface(null, android.graphics.Typeface.BOLD);
        errorTitleView.setGravity(Gravity.CENTER);
        errorTitleView.setText("Unable to load portal");
        card.addView(errorTitleView);

        errorDetailView = new TextView(this);
        errorDetailView.setTextColor(Color.parseColor("#D6D3D1"));
        errorDetailView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        errorDetailView.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams detailParams = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        );
        detailParams.topMargin = dpToPx(10);
        detailParams.bottomMargin = dpToPx(18);
        card.addView(errorDetailView, detailParams);

        Button btnRetry = new Button(this);
        btnRetry.setText("Retry Connection");
        btnRetry.setAllCaps(false);
        btnRetry.setTextColor(Color.parseColor("#1C1410"));
        btnRetry.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        btnRetry.setTypeface(null, android.graphics.Typeface.BOLD);
        GradientDrawable retryBg = new GradientDrawable();
        retryBg.setColor(Color.parseColor("#F59E0B"));
        retryBg.setCornerRadius(dpToPx(12));
        btnRetry.setBackground(retryBg);
        LinearLayout.LayoutParams retryParams = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            dpToPx(48)
        );
        btnRetry.setOnClickListener(v -> retryPortalLoad());
        card.addView(btnRetry, retryParams);

        btnErrorResetUrl = new Button(this);
        btnErrorResetUrl.setText("Switch Partner Code");
        btnErrorResetUrl.setAllCaps(false);
        btnErrorResetUrl.setTextColor(Color.parseColor("#FDE68A"));
        btnErrorResetUrl.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        GradientDrawable resetBg = new GradientDrawable();
        resetBg.setColor(Color.TRANSPARENT);
        resetBg.setCornerRadius(dpToPx(12));
        resetBg.setStroke(dpToPx(1), Color.parseColor("#574337"));
        btnErrorResetUrl.setBackground(resetBg);
        btnErrorResetUrl.setVisibility(View.GONE);
        LinearLayout.LayoutParams resetParams = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            dpToPx(42)
        );
        resetParams.topMargin = dpToPx(10);
        btnErrorResetUrl.setOnClickListener(v -> {
            try {
                android.content.SharedPreferences prefs = getSharedPreferences("savera_kitchen_prefs", MODE_PRIVATE);
                if (prefs != null) {
                    prefs.edit()
                        .remove("saved_restaurant_base_url")
                        .remove("active_staff_token")
                        .remove("active_corner_id")
                        .apply();
                }
            } catch (Exception ignored) {}
            hideWebErrorOverlay();
            mainFrameLoadFailed = false;
            String baseLauncherUrl = getString(R.string.portal_url);
            lastKnownUrl = baseLauncherUrl;
            if (webView == null) {
                rebuildWebViewAndLoad(baseLauncherUrl);
            } else {
                webView.loadUrl(baseLauncherUrl);
            }
        });
        card.addView(btnErrorResetUrl, resetParams);

        LinearLayout.LayoutParams cardParams = new LinearLayout.LayoutParams(
            dpToPx(340),
            ViewGroup.LayoutParams.WRAP_CONTENT
        );
        errorOverlay.addView(card, cardParams);

        ViewGroup.LayoutParams overlayParams = new ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        );
        parent.addView(errorOverlay, overlayParams);
    }

    private void showWebErrorOverlay(final String title, final String detail, final boolean allowPartnerReset) {
        runOnUiThread(() -> {
            if (isFinishing() || isDestroyed()) return;
            mainFrameLoadFailed = true;
            if (progressBar != null) progressBar.setVisibility(View.GONE);
            if (swipeRefresh != null) swipeRefresh.setRefreshing(false);
            ensureErrorOverlay();
            if (errorOverlay == null) return;
            if (errorTitleView != null) {
                errorTitleView.setText(title != null && !title.isEmpty() ? title : "Unable to load portal");
            }
            if (errorDetailView != null) {
                errorDetailView.setText(detail != null && !detail.isEmpty() ? detail : "Check your internet connection and tap Retry.");
            }
            if (btnErrorResetUrl != null) {
                boolean isMultiTenant = getPackageName() != null && getPackageName().toLowerCase().startsWith("com.foodbliz.");
                boolean hasSavedBase = false;
                if (isMultiTenant && allowPartnerReset) {
                    try {
                        android.content.SharedPreferences prefs = getSharedPreferences("savera_kitchen_prefs", MODE_PRIVATE);
                        String savedBase = prefs != null ? prefs.getString("saved_restaurant_base_url", null) : null;
                        hasSavedBase = savedBase != null && !savedBase.trim().isEmpty();
                    } catch (Exception ignored) {}
                }
                btnErrorResetUrl.setVisibility(hasSavedBase ? View.VISIBLE : View.GONE);
            }
            errorOverlay.setVisibility(View.VISIBLE);
            errorOverlay.bringToFront();
        });
    }

    private void hideWebErrorOverlay() {
        runOnUiThread(() -> {
            if (errorOverlay != null && errorOverlay.getVisibility() != View.GONE) {
                errorOverlay.setVisibility(View.GONE);
            }
        });
    }

    private void retryPortalLoad() {
        hideWebErrorOverlay();
        mainFrameLoadFailed = false;
        if (progressBar != null) {
            progressBar.setVisibility(View.VISIBLE);
        }
        String retryUrl = (lastKnownUrl != null && lastKnownUrl.startsWith("http"))
            ? lastKnownUrl
            : resolveTargetPortalUrl();
        if (webView == null) {
            rebuildWebViewAndLoad(retryUrl);
            return;
        }
        webView.loadUrl(retryUrl);
    }

    private void rebuildWebViewAndLoad(final String urlToLoad) {
        if (swipeRefresh == null || isFinishing() || isDestroyed()) return;
        if (webView != null) {
            try {
                swipeRefresh.removeView(webView);
                webView.destroy();
            } catch (Exception ignored) {}
            webView = null;
        }
        WebView freshWebView = new WebView(this);
        freshWebView.setId(R.id.webView);
        swipeRefresh.addView(freshWebView, 0, new ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        ));
        webView = freshWebView;
        setupWebView();
        String target = (urlToLoad != null && urlToLoad.startsWith("http")) ? urlToLoad : resolveTargetPortalUrl();
        lastKnownUrl = target;
        webView.loadUrl(target);
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void setupWebView() {
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setGeolocationEnabled(true);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setTextZoom(100);
        settings.setMediaPlaybackRequiresUserGesture(false); // Auto-play kitchen siren
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);

        // Set realistic Chrome mobile user agent
        String customUA = settings.getUserAgentString() + " SaveraParadiseNativeApp/1.0";
        settings.setUserAgentString(customUA);

        // Register Native Android Notification and Vibration Bridge
        webView.addJavascriptInterface(new WebAppInterface(this), "AndroidNative");

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                super.onPageStarted(view, url, favicon);
                if (url != null && !url.isEmpty()) {
                    lastKnownUrl = url;
                }
                isPortalPageFinished = false;
                mainFrameLoadFailed = false;
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (uri == null) return false;
                String urlStr = uri.toString();
                String host = uri.getHost();

                // Open external links (Google Maps, WhatsApp, Phone calls, APK downloads) in native apps / browser
                String lowerPath = uri.getPath() != null ? uri.getPath().toLowerCase() : "";
                if (urlStr.startsWith("tel:") || urlStr.startsWith("mailto:") ||
                    urlStr.startsWith("sms:") || urlStr.contains("wa.me") ||
                    urlStr.contains("maps.google.com") || urlStr.contains("google.com/maps") ||
                    lowerPath.endsWith(".apk")) {
                    try {
                        Intent intent = new Intent(Intent.ACTION_VIEW, uri);
                        startActivity(intent);
                        return true;
                    } catch (Exception e) {
                        return false;
                    }
                }

                // Allow in-WebView navigation only for trusted restaurant portals and verified payment gateways
                if (host != null && isTrustedHost(host)) {
                    return false;
                }

                // Disallow arbitrary third-party web navigation inside WebView — open in external browser
                try {
                    Intent intent = new Intent(Intent.ACTION_VIEW, uri);
                    startActivity(intent);
                    return true;
                } catch (Exception e) {
                    return false;
                }
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                if (url != null && !url.isEmpty()) {
                    lastKnownUrl = url;
                }
                progressBar.setVisibility(View.GONE);
                swipeRefresh.setRefreshing(false);
                if (!mainFrameLoadFailed) {
                    renderCrashCount = 0;
                    hideWebErrorOverlay();
                }
                isPortalPageFinished = true;
                syncNativeAcknowledgedAlarmsToWebView();
                if (OrderMonitorService.consumePendingWebAlarmStopSync()) {
                    triggerWebAlarmStop();
                }
                dispatchPendingNativeAcceptToWebViewIfReady();
                if (getPackageName().toLowerCase().contains("rider") && !mainFrameLoadFailed) {
                    if (!isDeviceLocationEnabled()) {
                        notifyWebViewGpsDisabled();
                    } else if (OrderMonitorService.isRiderOnDuty(MainActivity.this) && hasAnyLocationPermission()) {
                        startRiderFusedLocationUpdates(false);
                        dispatchCachedNativeLocationToWebView();
                    }
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                super.onReceivedError(view, request, error);
                if (request != null && !request.isForMainFrame()) {
                    return;
                }
                String desc = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && error != null && error.getDescription() != null)
                    ? error.getDescription().toString()
                    : "Connection failed";
                int code = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && error != null) ? error.getErrorCode() : -1;
                showWebErrorOverlay(
                    "Connection Failed",
                    desc + " (code " + code + "). Check Wi-Fi/data and tap Retry.",
                    true
                );
            }

            @SuppressWarnings("deprecation")
            @Override
            public void onReceivedError(WebView view, int errorCode, String description, String failingUrl) {
                super.onReceivedError(view, errorCode, description, failingUrl);
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
                    String desc = (description != null && !description.isEmpty()) ? description : "Connection failed";
                    showWebErrorOverlay(
                        "Connection Failed",
                        desc + " (code " + errorCode + "). Check Wi-Fi/data and tap Retry.",
                        true
                    );
                }
            }

            @Override
            public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse errorResponse) {
                super.onReceivedHttpError(view, request, errorResponse);
                if (request == null || !request.isForMainFrame() || errorResponse == null) {
                    return;
                }
                int statusCode = errorResponse.getStatusCode();
                if (statusCode >= 400) {
                    String reason = errorResponse.getReasonPhrase();
                    String msg = (reason != null && !reason.isEmpty() ? reason + " — " : "")
                        + "Portal returned HTTP " + statusCode + ". Tap Retry in a moment.";
                    showWebErrorOverlay("Portal Error (HTTP " + statusCode + ")", msg, true);
                }
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                if (handler != null) {
                    handler.cancel();
                }
                boolean isMainOrPortalHost = true;
                try {
                    if (error != null && error.getUrl() != null) {
                        Uri sslUri = Uri.parse(error.getUrl());
                        String sslHost = sslUri != null ? sslUri.getHost() : null;
                        if (sslHost != null && !isTrustedPortalHost(sslHost)) {
                            isMainOrPortalHost = false;
                        }
                    }
                } catch (Exception ignored) {}
                if (isMainOrPortalHost) {
                    showWebErrorOverlay(
                        "Secure Connection Error",
                        "HTTPS certificate check failed. Verify the tablet's date/time and Wi-Fi network, then tap Retry.",
                        false
                    );
                }
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                android.util.Log.w("MainActivity", "WebView renderer gone; didCrash=" +
                    (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && detail != null && detail.didCrash()));
                final String recoveryUrl = (lastKnownUrl != null && lastKnownUrl.startsWith("http"))
                    ? lastKnownUrl
                    : resolveTargetPortalUrl();
                renderCrashCount++;
                final boolean autoRecover = renderCrashCount <= 1;
                runOnUiThread(() -> {
                    if (isFinishing() || isDestroyed()) return;
                    if (view != null && swipeRefresh != null) {
                        try {
                            swipeRefresh.removeView(view);
                        } catch (Exception ignored) {}
                    }
                    if (view != null) {
                        try {
                            view.destroy();
                        } catch (Exception ignored) {}
                    }
                    webView = null;
                    if (autoRecover) {
                        rebuildWebViewAndLoad(recoveryUrl);
                    } else {
                        showWebErrorOverlay(
                            "WebView Renderer Stopped",
                            "The tablet ran low on display memory. Tap Retry to reload the kitchen portal.",
                            false
                        );
                    }
                });
                return true;
            }

            @Override
            public void doUpdateVisitedHistory(WebView view, String url, boolean isReload) {
                super.doUpdateVisitedHistory(view, url, isReload);
                if (url != null && !url.isEmpty()) {
                    lastKnownUrl = url;
                }
            }
        });

        webView.setDownloadListener((url, userAgent, contentDisposition, mimetype, contentLength) -> {
            if (url == null) return;
            String trimmed = url.trim();
            if (!trimmed.startsWith("https://") && !trimmed.startsWith("http://")) return;
            try {
                Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(trimmed));
                startActivity(intent);
            } catch (Exception e) {
                e.printStackTrace();
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                if (newProgress < 100) {
                    progressBar.setVisibility(View.VISIBLE);
                    progressBar.setProgress(newProgress);
                } else {
                    progressBar.setVisibility(View.GONE);
                }
            }

            @Override
            public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
                // Auto-grant geolocation permissions ONLY to our verified restaurant portal
                try {
                    Uri uri = Uri.parse(origin);
                    String host = uri.getHost();
                    if (host != null && isTrustedPortalHost(host)) {
                        callback.invoke(origin, true, false);
                        return;
                    }
                } catch (Exception ignored) {}
                callback.invoke(origin, false, false);
            }

            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                try {
                    Uri origin = request.getOrigin();
                    String host = origin != null ? origin.getHost() : null;
                    if (host != null && isTrustedPortalHost(host)) {
                        runOnUiThread(() -> request.grant(request.getResources()));
                        return;
                    }
                } catch (Exception ignored) {}
                runOnUiThread(() -> request.deny());
            }
        });
    }

    private void requestAppPermissions() {
        boolean isRider = getPackageName().contains("rider");

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            List<String> perms = new ArrayList<>();
            perms.add(Manifest.permission.POST_NOTIFICATIONS);
            if (isRider) {
                perms.add(Manifest.permission.ACCESS_FINE_LOCATION);
                perms.add(Manifest.permission.ACCESS_COARSE_LOCATION);
            }
            String[] permissions = perms.toArray(new String[0]);
            boolean needsRequest = false;
            for (String perm : permissions) {
                if (ContextCompat.checkSelfPermission(this, perm) != PackageManager.PERMISSION_GRANTED) {
                    needsRequest = true;
                    break;
                }
            }
            if (needsRequest) {
                ActivityCompat.requestPermissions(this, permissions, PERMISSION_REQUEST_CODE);
            }
        } else if (isRider) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
                ActivityCompat.requestPermissions(this, new String[]{
                    Manifest.permission.ACCESS_FINE_LOCATION,
                    Manifest.permission.ACCESS_COARSE_LOCATION
                }, PERMISSION_REQUEST_CODE);
            }
        }
    }

    private boolean shouldRunOrderMonitorService() {
        String pkg = getPackageName().toLowerCase();
        boolean isTargetApp = pkg.contains("kitchen") || pkg.contains("rider") || pkg.contains("corner");
        if (!isTargetApp) {
            return false;
        }
        if (pkg.contains("rider") && !OrderMonitorService.isRiderOnDuty(this)) {
            OrderMonitorService.cancelKeepAliveWatchdogs(this);
            return false;
        }
        if (pkg.startsWith("com.foodbliz.")) {
            try {
                android.content.SharedPreferences prefs = getSharedPreferences("savera_kitchen_prefs", MODE_PRIVATE);
                String savedBase = prefs != null ? prefs.getString("saved_restaurant_base_url", null) : null;
                return savedBase != null && !savedBase.trim().isEmpty() && savedBase.startsWith("https://");
            } catch (Exception e) {
                return false;
            }
        }
        return true;
    }

    private void startOrderMonitorService() {
        if (!shouldRunOrderMonitorService()) return;
        try {
            Intent serviceIntent = new Intent(this, OrderMonitorService.class);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ContextCompat.startForegroundService(this, serviceIntent);
            } else {
                startService(serviceIntent);
            }
        } catch (Exception e) {
            e.printStackTrace();
        }
    }

    private void requestBatteryOptimizationExemption() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            try {
                android.os.PowerManager pm = (android.os.PowerManager) getSystemService(Context.POWER_SERVICE);
                if (pm != null && !pm.isIgnoringBatteryOptimizations(getPackageName())) {
                    @SuppressLint("BatteryLife")
                    Intent intent = new Intent(android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
                    intent.setData(Uri.parse("package:" + getPackageName()));
                    startActivity(intent);
                }
            } catch (Exception ignored) {}
        }
    }

    public boolean isDeviceLocationEnabled() {
        try {
            LocationManager lm = (LocationManager) getSystemService(Context.LOCATION_SERVICE);
            if (lm == null) return false;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                return lm.isLocationEnabled();
            }
            return lm.isProviderEnabled(LocationManager.GPS_PROVIDER) ||
                   lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER);
        } catch (Exception e) {
            return false;
        }
    }

    public void promptToEnableDeviceGps() {
        boolean isRider = getPackageName().toLowerCase().contains("rider");
        if (!isRider) return;

        // 1. Ensure OS runtime location permission is granted first
        boolean hasFine = ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED;
        boolean hasCoarse = ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
        if (!hasFine && !hasCoarse) {
            ActivityCompat.requestPermissions(this, new String[]{
                Manifest.permission.ACCESS_FINE_LOCATION,
                Manifest.permission.ACCESS_COARSE_LOCATION
            }, PERMISSION_REQUEST_CODE);
            return;
        }

        // 2. Request Google Play Services native one-tap "Turn on device location" system dialog
        try {
            LocationRequest locationRequest = new LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, 5000)
                .setMinUpdateIntervalMillis(2000)
                .build();
            LocationSettingsRequest.Builder builder = new LocationSettingsRequest.Builder()
                .addLocationRequest(locationRequest)
                .setAlwaysShow(true);

            SettingsClient client = LocationServices.getSettingsClient(this);
            Task<LocationSettingsResponse> task = client.checkLocationSettings(builder.build());

            task.addOnSuccessListener(this, response -> notifyWebViewGpsEnabled());
            task.addOnFailureListener(this, e -> {
                if (e instanceof ResolvableApiException) {
                    try {
                        ResolvableApiException resolvable = (ResolvableApiException) e;
                        resolvable.startResolutionForResult(MainActivity.this, GPS_ENABLE_REQUEST_CODE);
                        return;
                    } catch (IntentSender.SendIntentException ignored) {}
                }
                openSystemLocationSettingsFallback();
            });
        } catch (Exception e) {
            openSystemLocationSettingsFallback();
        }
    }

    private void openSystemLocationSettingsFallback() {
        try {
            Intent intent = new Intent(Settings.ACTION_LOCATION_SOURCE_SETTINGS);
            startActivityForResult(intent, GPS_ENABLE_REQUEST_CODE);
        } catch (Exception ignored) {}
    }

    private boolean isRiderTrustedOrigin() {
        try {
            if (lastKnownUrl != null && !lastKnownUrl.isEmpty()) {
                Uri uri = Uri.parse(lastKnownUrl);
                String host = uri != null ? uri.getHost() : null;
                return host == null || isTrustedPortalHost(host);
            }
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    private void notifyWebViewGpsEnabled() {
        if (webView != null && !isFinishing() && !isDestroyed() && isRiderTrustedOrigin()) {
            webView.post(() -> {
                if (webView != null && !isFinishing() && !isDestroyed()) {
                    webView.evaluateJavascript(
                        "if (typeof window.__onNativeGpsEnabled === 'function') window.__onNativeGpsEnabled();",
                        null
                    );
                }
            });
        }
    }

    private void notifyWebViewGpsDisabled() {
        lastRiderNativeGpsJson = null;
        lastRiderNativeGpsTimestamp = 0L;
        if (webView != null && isPortalPageFinished && !mainFrameLoadFailed && !isFinishing() && !isDestroyed() && isRiderTrustedOrigin()) {
            webView.post(() -> {
                if (webView != null && !isFinishing() && !isDestroyed()) {
                    webView.evaluateJavascript(
                        "if (typeof window.__onNativeGpsDisabled === 'function') window.__onNativeGpsDisabled();",
                        null
                    );
                }
            });
        }
    }

    private void dispatchCachedNativeLocationToWebView() {
        final String json = getLastRiderNativeGpsJson();
        if (json == null || webView == null || !isPortalPageFinished || mainFrameLoadFailed || isFinishing() || isDestroyed() || !isRiderTrustedOrigin()) {
            return;
        }
        webView.post(() -> {
            if (webView != null && !isFinishing() && !isDestroyed()) {
                webView.evaluateJavascript(
                    "if (typeof window.__onNativeLocationFix === 'function') window.__onNativeLocationFix(" + json + ");",
                    null
                );
            }
        });
    }

    private void dispatchNativeLocationFixToWebView(@Nullable Location loc) {
        final String json = buildNativeGpsJson(loc);
        if (json == null) return;
        lastRiderNativeGpsJson = json;
        lastRiderNativeGpsTimestamp = System.currentTimeMillis();
        if (webView != null && isPortalPageFinished && !mainFrameLoadFailed && !isFinishing() && !isDestroyed() && isRiderTrustedOrigin()) {
            webView.post(() -> {
                if (webView != null && !isFinishing() && !isDestroyed()) {
                    webView.evaluateJavascript(
                        "if (typeof window.__onNativeLocationFix === 'function') window.__onNativeLocationFix(" + json + ");",
                        null
                    );
                }
            });
        }
    }

    @SuppressLint("MissingPermission")
    private void startRiderFusedLocationUpdates(boolean requestImmediateFix) {
        if (!getPackageName().toLowerCase().contains("rider") || isFinishing() || isDestroyed()) {
            return;
        }
        if (!OrderMonitorService.isRiderOnDuty(this) || !hasAnyLocationPermission() || !isDeviceLocationEnabled()) {
            return;
        }
        try {
            if (riderFusedLocationClient == null) {
                riderFusedLocationClient = LocationServices.getFusedLocationProviderClient(this);
            }
            if (requestImmediateFix || lastRiderNativeGpsJson == null) {
                riderFusedLocationClient.getLastLocation()
                    .addOnSuccessListener(this, loc -> {
                        if (loc != null && loc.getLatitude() != 0.0 && loc.getLongitude() != 0.0) {
                            long ageMs = Long.MAX_VALUE;
                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.JELLY_BEAN_MR1 && loc.getElapsedRealtimeNanos() > 0L) {
                                ageMs = (SystemClock.elapsedRealtimeNanos() - loc.getElapsedRealtimeNanos()) / 1_000_000L;
                            } else if (loc.getTime() > 0L) {
                                ageMs = System.currentTimeMillis() - loc.getTime();
                            }
                            if (ageMs >= 0L && ageMs <= 300_000L) {
                                dispatchNativeLocationFixToWebView(loc);
                            }
                        }
                    });
                riderFusedLocationClient.getCurrentLocation(Priority.PRIORITY_HIGH_ACCURACY, null)
                    .addOnSuccessListener(this, loc -> {
                        if (loc != null) {
                            dispatchNativeLocationFixToWebView(loc);
                        }
                    });
            }
            if (isRiderLocationUpdatesActive) {
                return;
            }
            if (riderLocationCallback == null) {
                riderLocationCallback = new LocationCallback() {
                    @Override
                    public void onLocationResult(@NonNull LocationResult locationResult) {
                        Location latest = locationResult.getLastLocation();
                        if (latest != null) {
                            dispatchNativeLocationFixToWebView(latest);
                        }
                    }
                };
            }
            LocationRequest locationRequest = new LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, 5000L)
                .setMinUpdateIntervalMillis(3000L)
                .setMaxUpdateDelayMillis(8000L)
                .build();
            riderFusedLocationClient.requestLocationUpdates(locationRequest, riderLocationCallback, Looper.getMainLooper());
            isRiderLocationUpdatesActive = true;
        } catch (Exception e) {
            android.util.Log.w("MainActivity", "Failed starting FusedLocation stream", e);
        }
    }

    private void stopRiderFusedLocationUpdates() {
        isRiderLocationUpdatesActive = false;
        if (riderFusedLocationClient != null && riderLocationCallback != null) {
            try {
                riderFusedLocationClient.removeLocationUpdates(riderLocationCallback);
            } catch (Exception ignored) {}
        }
    }

    private void registerLocationProviderReceiver() {
        if (!getPackageName().toLowerCase().contains("rider") || isLocationReceiverRegistered) {
            return;
        }
        try {
            if (locationProviderReceiver == null) {
                locationProviderReceiver = new BroadcastReceiver() {
                    @Override
                    public void onReceive(Context context, Intent intent) {
                        if (isFinishing() || isDestroyed()) return;
                        boolean enabled = isDeviceLocationEnabled();
                        if (lastReportedLocationEnabled != null && lastReportedLocationEnabled == enabled) {
                            return;
                        }
                        lastReportedLocationEnabled = enabled;
                        if (!enabled) {
                            stopRiderFusedLocationUpdates();
                            notifyWebViewGpsDisabled();
                        } else if (OrderMonitorService.isRiderOnDuty(MainActivity.this)) {
                            if (hasAnyLocationPermission()) {
                                startRiderFusedLocationUpdates(true);
                            }
                            notifyWebViewGpsEnabled();
                        }
                    }
                };
            }
            IntentFilter filter = new IntentFilter(LocationManager.PROVIDERS_CHANGED_ACTION);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.KITKAT) {
                filter.addAction(LocationManager.MODE_CHANGED_ACTION);
            }
            lastReportedLocationEnabled = isDeviceLocationEnabled();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                registerReceiver(locationProviderReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
            } else {
                registerReceiver(locationProviderReceiver, filter);
            }
            isLocationReceiverRegistered = true;
        } catch (Exception e) {
            android.util.Log.w("MainActivity", "Failed registering LocationProviderReceiver", e);
        }
    }

    private void unregisterLocationProviderReceiver() {
        if (!isLocationReceiverRegistered || locationProviderReceiver == null) {
            return;
        }
        try {
            unregisterReceiver(locationProviderReceiver);
        } catch (IllegalArgumentException ignored) {}
        isLocationReceiverRegistered = false;
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, @Nullable Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == GPS_ENABLE_REQUEST_CODE) {
            if (resultCode == RESULT_OK || isDeviceLocationEnabled()) {
                lastReportedLocationEnabled = true;
                if (getPackageName().toLowerCase().contains("rider") && OrderMonitorService.isRiderOnDuty(this) && hasAnyLocationPermission()) {
                    startRiderFusedLocationUpdates(true);
                }
                notifyWebViewGpsEnabled();
            }
        }
    }

    private boolean isPlayStoreDistributedApp() {
        String pkg = getPackageName();
        return pkg != null && pkg.toLowerCase(java.util.Locale.US).contains("foodbliz");
    }

    private void checkForPlayStoreUpdates(boolean forceFreshCheck) {
        if (!isPlayStoreDistributedApp() || isFinishing() || isDestroyed()) {
            return;
        }
        final long now = System.currentTimeMillis();
        try {
            if (appUpdateManager == null) {
                appUpdateManager = AppUpdateManagerFactory.create(this);
            }
            appUpdateManager.getAppUpdateInfo()
                .addOnSuccessListener(this, appUpdateInfo -> {
                    if (isFinishing() || isDestroyed()) {
                        return;
                    }
                    final int availability = appUpdateInfo.updateAvailability();
                    final boolean immediateAllowed = appUpdateInfo.isUpdateTypeAllowed(AppUpdateType.IMMEDIATE);
                    final boolean flexibleAllowed = appUpdateInfo.isUpdateTypeAllowed(AppUpdateType.FLEXIBLE);
                    if (appUpdateInfo.installStatus() == InstallStatus.DOWNLOADED) {
                        try {
                            appUpdateManager.completeUpdate();
                        } catch (Exception e) {
                            android.util.Log.w("MainActivity", "Failed completing downloaded Play update", e);
                        }
                        return;
                    }
                    if (availability == UpdateAvailability.DEVELOPER_TRIGGERED_UPDATE_IN_PROGRESS && immediateAllowed) {
                        try {
                            appUpdateManager.startUpdateFlowForResult(
                                appUpdateInfo,
                                playUpdateLauncher,
                                AppUpdateOptions.newBuilder(AppUpdateType.IMMEDIATE).build()
                            );
                        } catch (Exception e) {
                            android.util.Log.w("MainActivity", "Failed to resume Play update flow", e);
                        }
                        return;
                    }
                    boolean shouldCheckNewUpdate = forceFreshCheck
                        || (!playUpdatePromptShownThisSession && (now - lastPlayUpdateCheckMs >= PLAY_UPDATE_RECHECK_MS));
                    if (availability == UpdateAvailability.UPDATE_AVAILABLE && shouldCheckNewUpdate) {
                        lastPlayUpdateCheckMs = now;
                        playUpdatePromptShownThisSession = true;
                        if (immediateAllowed) {
                            try {
                                appUpdateManager.startUpdateFlowForResult(
                                    appUpdateInfo,
                                    playUpdateLauncher,
                                    AppUpdateOptions.newBuilder(AppUpdateType.IMMEDIATE).build()
                                );
                            } catch (Exception e) {
                                playUpdatePromptShownThisSession = false;
                                android.util.Log.w("MainActivity", "Failed to start Play update flow", e);
                            }
                        } else if (flexibleAllowed) {
                            try {
                                if (playInstallStateListener == null) {
                                    playInstallStateListener = state -> {
                                        if (state.installStatus() == InstallStatus.DOWNLOADED && appUpdateManager != null) {
                                            try {
                                                if (isPlayInstallListenerRegistered) {
                                                    appUpdateManager.unregisterListener(playInstallStateListener);
                                                    isPlayInstallListenerRegistered = false;
                                                }
                                                appUpdateManager.completeUpdate();
                                            } catch (Exception ignored) {}
                                        }
                                    };
                                }
                                if (!isPlayInstallListenerRegistered) {
                                    appUpdateManager.registerListener(playInstallStateListener);
                                    isPlayInstallListenerRegistered = true;
                                }
                                appUpdateManager.startUpdateFlowForResult(
                                    appUpdateInfo,
                                    playUpdateLauncher,
                                    AppUpdateOptions.newBuilder(AppUpdateType.FLEXIBLE).build()
                                );
                            } catch (Exception e) {
                                playUpdatePromptShownThisSession = false;
                                android.util.Log.w("MainActivity", "Failed to start flexible Play update flow", e);
                            }
                        }
                    }
                })
                .addOnFailureListener(e -> {
                    // Expected on sideloaded builds or when Play Store service is unreachable
                });
        } catch (Exception ignored) {
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, @NonNull String[] permissions, @NonNull int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == PERMISSION_REQUEST_CODE || requestCode == 1002) {
            if (shouldRunOrderMonitorService()) {
                startOrderMonitorService();
            }
            if (webView != null) {
                webView.post(() -> webView.evaluateJavascript(
                    "if (typeof window.__onNativePermissionResult === 'function') window.__onNativePermissionResult();",
                    null
                ));
            }
            if (requestCode == PERMISSION_REQUEST_CODE && getPackageName().toLowerCase().contains("rider") && OrderMonitorService.isRiderOnDuty(this)) {
                if (!isDeviceLocationEnabled()) {
                    promptToEnableDeviceGps();
                } else {
                    if (hasAnyLocationPermission()) {
                        startRiderFusedLocationUpdates(true);
                    }
                    notifyWebViewGpsEnabled();
                }
            }
        }
    }

    private void handleNativeAcceptOrderIntent(@Nullable Intent intent) {
        if (intent == null || !OrderMonitorService.ACTION_ACCEPT_ORDER.equals(intent.getAction())) {
            return;
        }
        final String orderId = intent.getStringExtra("order_id");
        final int notifId = intent.getIntExtra("notif_id", -1);
        intent.setAction(null);

        if (orderId != null && !orderId.trim().isEmpty()) {
            OrderMonitorService.markOrderAlarmAcknowledged(orderId);
        }
        OrderMonitorService.acknowledgeAllActiveAlarms();
        OrderMonitorService.consumePendingWebAlarmStopSync();
        OrderMonitorService.stopNativeAlarm();
        if (notifId != -1) {
            try {
                NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
                if (nm != null) {
                    nm.cancel(notifId);
                }
            } catch (Exception ignored) {}
        }
        triggerWebAlarmStop();

        if (orderId == null || orderId.trim().isEmpty()) {
            return;
        }

        pendingNativeAcceptOrderId = orderId.trim();
        pendingNativeAcceptGpsJson = null;
        pendingNativeAcceptGpsResolved = false;
        pendingNativeAcceptRetries = 0;
        final int currentSeq = ++nativeAcceptSeq;
        pendingNativeAcceptSeq = currentSeq;

        if (activeAcceptGpsCancelSource != null) {
            try { activeAcceptGpsCancelSource.cancel(); } catch (Exception ignored) {}
            activeAcceptGpsCancelSource = null;
        }

        fetchInstantForegroundGpsThenDispatch(currentSeq);
    }

    @SuppressLint("MissingPermission")
    private void fetchInstantForegroundGpsThenDispatch(final int seq) {
        boolean hasFine = ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED;
        boolean hasCoarse = ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
        if ((!hasFine && !hasCoarse) || !isDeviceLocationEnabled()) {
            completeNativeAcceptGpsResolution(seq, null);
            return;
        }

        try {
            final FusedLocationProviderClient fusedClient = LocationServices.getFusedLocationProviderClient(this);
            fusedClient.getLastLocation()
                .addOnSuccessListener(this, loc -> {
                    if (seq != nativeAcceptSeq) return;
                    if (isLocationFreshAndAccurate(loc)) {
                        completeNativeAcceptGpsResolution(seq, buildNativeGpsJson(loc));
                    } else {
                        requestSingleCurrentGpsFix(fusedClient, seq);
                    }
                })
                .addOnFailureListener(this, e -> {
                    if (seq != nativeAcceptSeq) return;
                    requestSingleCurrentGpsFix(fusedClient, seq);
                });
        } catch (Exception e) {
            completeNativeAcceptGpsResolution(seq, null);
        }
    }

    @SuppressLint("MissingPermission")
    private void requestSingleCurrentGpsFix(final FusedLocationProviderClient fusedClient, final int seq) {
        if (seq != nativeAcceptSeq || isFinishing() || isDestroyed()) {
            return;
        }
        final CancellationTokenSource cts = new CancellationTokenSource();
        activeAcceptGpsCancelSource = cts;
        final AtomicBoolean finished = new AtomicBoolean(false);
        final Runnable timeoutRunnable = () -> {
            if (seq != nativeAcceptSeq || !finished.compareAndSet(false, true)) return;
            try { cts.cancel(); } catch (Exception ignored) {}
            if (activeAcceptGpsCancelSource == cts) {
                activeAcceptGpsCancelSource = null;
            }
            completeNativeAcceptGpsResolution(seq, null);
        };
        mainHandler.postDelayed(timeoutRunnable, 2500L);
        try {
            fusedClient.getCurrentLocation(Priority.PRIORITY_HIGH_ACCURACY, cts.getToken())
                .addOnSuccessListener(this, loc -> {
                    if (seq != nativeAcceptSeq || !finished.compareAndSet(false, true)) return;
                    mainHandler.removeCallbacks(timeoutRunnable);
                    if (activeAcceptGpsCancelSource == cts) {
                        activeAcceptGpsCancelSource = null;
                    }
                    completeNativeAcceptGpsResolution(seq, buildNativeGpsJson(loc));
                })
                .addOnFailureListener(this, e -> {
                    if (seq != nativeAcceptSeq || !finished.compareAndSet(false, true)) return;
                    mainHandler.removeCallbacks(timeoutRunnable);
                    if (activeAcceptGpsCancelSource == cts) {
                        activeAcceptGpsCancelSource = null;
                    }
                    completeNativeAcceptGpsResolution(seq, null);
                });
        } catch (Exception e) {
            if (seq == nativeAcceptSeq && finished.compareAndSet(false, true)) {
                mainHandler.removeCallbacks(timeoutRunnable);
                if (activeAcceptGpsCancelSource == cts) {
                    activeAcceptGpsCancelSource = null;
                }
                completeNativeAcceptGpsResolution(seq, null);
            }
        }
    }

    private boolean isLocationFreshAndAccurate(@Nullable Location loc) {
        if (loc == null) return false;
        double lat = loc.getLatitude();
        double lng = loc.getLongitude();
        if (Double.isNaN(lat) || Double.isNaN(lng) || (lat == 0.0 && lng == 0.0)) {
            return false;
        }
        long ageMs = Long.MAX_VALUE;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.JELLY_BEAN_MR1 && loc.getElapsedRealtimeNanos() > 0L) {
            ageMs = (SystemClock.elapsedRealtimeNanos() - loc.getElapsedRealtimeNanos()) / 1_000_000L;
        } else if (loc.getTime() > 0L) {
            ageMs = System.currentTimeMillis() - loc.getTime();
        }
        float accuracy = loc.hasAccuracy() ? loc.getAccuracy() : 9999f;
        return ageMs >= 0L && ageMs <= 45_000L && accuracy > 0f && accuracy <= 150.0f;
    }

    @Nullable
    private String buildNativeGpsJson(@Nullable Location loc) {
        if (loc == null) return null;
        double lat = loc.getLatitude();
        double lng = loc.getLongitude();
        if (Double.isNaN(lat) || Double.isNaN(lng) || (lat == 0.0 && lng == 0.0)) {
            return null;
        }
        try {
            JSONObject obj = new JSONObject();
            obj.put("lat", lat);
            obj.put("lng", lng);
            obj.put("accuracy", loc.hasAccuracy() ? Math.round(loc.getAccuracy()) : 20);
            obj.put("timestamp", System.currentTimeMillis());
            return obj.toString();
        } catch (Exception e) {
            return null;
        }
    }

    private void completeNativeAcceptGpsResolution(final int seq, @Nullable final String gpsJson) {
        runOnUiThread(() -> {
            if (seq != nativeAcceptSeq || pendingNativeAcceptOrderId == null || isFinishing() || isDestroyed()) {
                return;
            }
            pendingNativeAcceptGpsJson = gpsJson;
            pendingNativeAcceptGpsResolved = true;
            dispatchPendingNativeAcceptToWebViewIfReady();
        });
    }

    private void dispatchPendingNativeAcceptToWebViewIfReady() {
        if (pendingNativeAcceptOrderId == null || !pendingNativeAcceptGpsResolved || !isPortalPageFinished || webView == null || mainFrameLoadFailed || isFinishing() || isDestroyed()) {
            return;
        }
        try {
            if (lastKnownUrl != null && !lastKnownUrl.isEmpty()) {
                Uri uri = Uri.parse(lastKnownUrl);
                String host = uri != null ? uri.getHost() : null;
                if (host != null && !isTrustedPortalHost(host)) {
                    return;
                }
            }
        } catch (Exception ignored) {}

        final int seqToDispatch = pendingNativeAcceptSeq;
        final String orderIdToDispatch = pendingNativeAcceptOrderId;
        final String gpsArg = (pendingNativeAcceptGpsJson != null && !pendingNativeAcceptGpsJson.isEmpty())
            ? pendingNativeAcceptGpsJson
            : "null";
        final String jsOrderId = JSONObject.quote(orderIdToDispatch);
        final String script =
            "(function(){ try {" +
            " if (typeof window.__handleNativeAcceptOrder === 'function') {" +
            "   if (window.__pendingNativeAccept && window.__pendingNativeAccept.seq === " + seqToDispatch + ") { window.__pendingNativeAccept = null; }" +
            "   window.__handleNativeAcceptOrder(" + jsOrderId + ", " + gpsArg + ", " + seqToDispatch + ");" +
            "   return 'dispatched';" +
            " }" +
            " window.__pendingNativeAccept = { orderId: " + jsOrderId + ", gps: " + gpsArg + ", seq: " + seqToDispatch + ", ts: Date.now() };" +
            " return 'queued';" +
            "} catch(e) { return 'error'; } })();";
        webView.evaluateJavascript(script, value -> {
            if (seqToDispatch != nativeAcceptSeq || !orderIdToDispatch.equals(pendingNativeAcceptOrderId)) {
                return;
            }
            if (value != null && value.contains("dispatched")) {
                pendingNativeAcceptOrderId = null;
                pendingNativeAcceptGpsJson = null;
                pendingNativeAcceptGpsResolved = false;
                pendingNativeAcceptRetries = 0;
            } else if (value != null && value.contains("queued") && pendingNativeAcceptRetries < 12) {
                pendingNativeAcceptRetries++;
                mainHandler.postDelayed(this::dispatchPendingNativeAcceptToWebViewIfReady, 250L);
            }
        });
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (intent != null && OrderMonitorService.ACTION_ACCEPT_ORDER.equals(intent.getAction())) {
            handleNativeAcceptOrderIntent(intent);
            return;
        }
        if (intent != null && OrderMonitorService.ACTION_STOP_ALARM.equals(intent.getAction())) {
            String orderId = intent.getStringExtra("order_id");
            if (orderId != null && !orderId.isEmpty()) {
                OrderMonitorService.markOrderAlarmAcknowledged(orderId);
            }
            OrderMonitorService.acknowledgeAllActiveAlarms();
            OrderMonitorService.consumePendingWebAlarmStopSync();
            OrderMonitorService.stopNativeAlarm();
            triggerWebAlarmStop();
            intent.setAction(null);
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        activeActivityRef = new java.lang.ref.WeakReference<>(this);
        OrderMonitorService.registerAppContext(this);
        OrderMonitorService.setAppInForeground(true);
        if (shouldRunOrderMonitorService() && !OrderMonitorService.isServiceRunning()) {
            startOrderMonitorService();
        }
        checkForPlayStoreUpdates(false);
        if (getIntent() != null && OrderMonitorService.ACTION_STOP_ALARM.equals(getIntent().getAction())) {
            String orderId = getIntent().getStringExtra("order_id");
            if (orderId != null && !orderId.isEmpty()) {
                OrderMonitorService.markOrderAlarmAcknowledged(orderId);
            }
            OrderMonitorService.acknowledgeAllActiveAlarms();
            OrderMonitorService.consumePendingWebAlarmStopSync();
            OrderMonitorService.stopNativeAlarm();
            triggerWebAlarmStop();
            getIntent().setAction(null);
        } else {
            syncNativeAcknowledgedAlarmsToWebView();
            if (OrderMonitorService.consumePendingWebAlarmStopSync()) {
                triggerWebAlarmStop();
            }
        }
        if (getPackageName().toLowerCase().contains("rider")) {
            registerLocationProviderReceiver();
            if (webView != null) {
                webView.post(() -> webView.evaluateJavascript(
                    "if (typeof window.__checkRiderAppUpdate === 'function') window.__checkRiderAppUpdate();",
                    null
                ));
            }
            if (!OrderMonitorService.isRiderOnDuty(this)) {
                updateRiderScreenWakeFlag(false);
                OrderMonitorService.cancelKeepAliveWatchdogs(this);
                OrderMonitorService.stopNativeAlarm(false);
                stopRiderFusedLocationUpdates();
            } else if (isDeviceLocationEnabled()) {
                if (hasAnyLocationPermission()) {
                    startRiderFusedLocationUpdates(false);
                }
                notifyWebViewGpsEnabled();
            } else {
                stopRiderFusedLocationUpdates();
                notifyWebViewGpsDisabled();
            }
        }
    }

    @Override
    protected void onPause() {
        stopRiderFusedLocationUpdates();
        unregisterLocationProviderReceiver();
        super.onPause();
        OrderMonitorService.setAppInForeground(false);
    }

    @Override
    protected void onDestroy() {
        stopRiderFusedLocationUpdates();
        unregisterLocationProviderReceiver();
        if (isPlayInstallListenerRegistered && appUpdateManager != null && playInstallStateListener != null) {
            try {
                appUpdateManager.unregisterListener(playInstallStateListener);
            } catch (Exception ignored) {}
            isPlayInstallListenerRegistered = false;
        }
        if (activeAcceptGpsCancelSource != null) {
            try { activeAcceptGpsCancelSource.cancel(); } catch (Exception ignored) {}
            activeAcceptGpsCancelSource = null;
        }
        mainHandler.removeCallbacksAndMessages(null);
        if (activeActivityRef != null && activeActivityRef.get() == this) {
            activeActivityRef = null;
        }
        super.onDestroy();
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onSaveInstanceState(@NonNull Bundle outState) {
        super.onSaveInstanceState(outState);
        if (webView != null) {
            webView.saveState(outState);
        }
    }
}
