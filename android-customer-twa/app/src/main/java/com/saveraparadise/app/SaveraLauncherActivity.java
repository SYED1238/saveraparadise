package com.saveraparadise.app;

import android.Manifest;
import android.content.ActivityNotFoundException;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;

import com.google.android.play.core.appupdate.AppUpdateInfo;
import com.google.android.play.core.appupdate.AppUpdateManager;
import com.google.android.play.core.appupdate.AppUpdateManagerFactory;
import com.google.android.play.core.appupdate.AppUpdateOptions;
import com.google.android.play.core.install.InstallStateUpdatedListener;
import com.google.android.play.core.install.model.AppUpdateType;
import com.google.android.play.core.install.model.InstallStatus;
import com.google.android.play.core.install.model.UpdateAvailability;
import com.google.androidbrowserhelper.trusted.LauncherActivity;

import java.util.List;
import java.util.Locale;

public class SaveraLauncherActivity extends LauncherActivity {

    private static final String PREFS_NAME = "savera_twa_prefs";
    private static final String KEY_ASKED_NOTIF_PERM = "asked_notif_perm";
    private static final int PERMISSION_REQUEST_CODE = 1001;
    private static final int IN_APP_UPDATE_REQUEST_CODE = 2002;
    private static final String CHROME_PACKAGE = "com.android.chrome";

    private boolean mWaitingForNotifPermission = false;
    private AppUpdateManager mAppUpdateManager = null;
    private InstallStateUpdatedListener mInstallStateListener = null;

    static boolean isStaffOrApiUri(Uri uri) {
        if (uri == null) {
            return false;
        }
        String path = uri.getPath();
        if (path == null) {
            return false;
        }
        String lower = path.toLowerCase(Locale.ROOT);
        return lower.startsWith("/admin")
                || lower.startsWith("/owner")
                || lower.startsWith("/delivery")
                || lower.startsWith("/corner")
                || lower.startsWith("/api");
    }

    private void launchExternalBrowserExcludingSelf(Uri uri) {
        if (uri == null) {
            return;
        }
        try {
            Intent viewIntent = new Intent(Intent.ACTION_VIEW, uri);
            viewIntent.addCategory(Intent.CATEGORY_BROWSABLE);
            viewIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);

            PackageManager pm = getPackageManager();
            String selfPackage = getPackageName();
            String targetBrowserPackage = null;

            List<ResolveInfo> resolved = pm.queryIntentActivities(viewIntent, PackageManager.MATCH_DEFAULT_ONLY);
            if (resolved != null) {
                for (ResolveInfo info : resolved) {
                    if (info == null || info.activityInfo == null) {
                        continue;
                    }
                    String pkg = info.activityInfo.packageName;
                    if (pkg == null || pkg.equals(selfPackage)) {
                        continue;
                    }
                    if (CHROME_PACKAGE.equals(pkg)) {
                        targetBrowserPackage = pkg;
                        break;
                    }
                    if (targetBrowserPackage == null) {
                        targetBrowserPackage = pkg;
                    }
                }
            }

            if (targetBrowserPackage != null) {
                Intent targeted = new Intent(viewIntent);
                targeted.setPackage(targetBrowserPackage);
                startActivity(targeted);
                return;
            }

            Intent chromeFallback = new Intent(viewIntent);
            chromeFallback.setPackage(CHROME_PACKAGE);
            try {
                startActivity(chromeFallback);
            } catch (ActivityNotFoundException ignored) {
                Intent chooser = Intent.createChooser(viewIntent, null);
                chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                    chooser.putExtra(Intent.EXTRA_EXCLUDE_COMPONENTS, new ComponentName[]{
                            new ComponentName(this, SaveraLauncherActivity.class)
                    });
                }
                startActivity(chooser);
            }
        } catch (Throwable ignored) {
            // Never crash on external browser handoff
        }
    }

    private void initPlayInAppUpdates() {
        try {
            mAppUpdateManager = AppUpdateManagerFactory.create(this);
            mInstallStateListener = state -> {
                try {
                    if (state != null && state.installStatus() == InstallStatus.DOWNLOADED && mAppUpdateManager != null) {
                        mAppUpdateManager.completeUpdate();
                    }
                } catch (Throwable ignored) {
                }
            };
            mAppUpdateManager.registerListener(mInstallStateListener);

            mAppUpdateManager.getAppUpdateInfo()
                    .addOnSuccessListener(appUpdateInfo -> {
                        try {
                            if (appUpdateInfo == null || mAppUpdateManager == null || isFinishing()) {
                                return;
                            }
                            if (appUpdateInfo.installStatus() == InstallStatus.DOWNLOADED) {
                                mAppUpdateManager.completeUpdate();
                                return;
                            }
                            if (appUpdateInfo.updateAvailability() == UpdateAvailability.UPDATE_AVAILABLE
                                    && appUpdateInfo.isUpdateTypeAllowed(AppUpdateType.FLEXIBLE)) {
                                mAppUpdateManager.startUpdateFlowForResult(
                                        appUpdateInfo,
                                        SaveraLauncherActivity.this,
                                        AppUpdateOptions.newBuilder(AppUpdateType.FLEXIBLE).build(),
                                        IN_APP_UPDATE_REQUEST_CODE
                                );
                            }
                        } catch (Throwable ignored) {
                        }
                    })
                    .addOnFailureListener(ignored -> {
                        // Ignore Play Store unavailable / offline errors without blocking TWA launch
                    });
        } catch (Throwable ignored) {
            // Never crash or block TWA launch on devices without Play Services
        }
    }

    private boolean needsNotifPrompt() {
        if (Build.VERSION.SDK_INT >= 33) {
            SharedPreferences prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            boolean asked = prefs.getBoolean(KEY_ASKED_NOTIF_PERM, false);
            boolean notGranted = checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED;
            return !asked && notGranted;
        }
        return false;
    }

    @Override
    protected boolean shouldLaunchImmediately() {
        Intent launchIntent = getIntent();
        if (launchIntent != null && isStaffOrApiUri(launchIntent.getData())) {
            return false;
        }
        if (needsNotifPrompt()) {
            mWaitingForNotifPermission = true;
            return false;
        }
        return true;
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        Intent launchIntent = getIntent();
        Uri launchData = launchIntent != null ? launchIntent.getData() : null;
        boolean redirectStaffPortal = isStaffOrApiUri(launchData);

        super.onCreate(savedInstanceState);

        if (redirectStaffPortal) {
            launchExternalBrowserExcludingSelf(launchData);
            finish();
            return;
        }

        initPlayInAppUpdates();

        if (mWaitingForNotifPermission && !isFinishing()) {
            SharedPreferences prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            prefs.edit().putBoolean(KEY_ASKED_NOTIF_PERM, true).apply();
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, PERMISSION_REQUEST_CODE);
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (mAppUpdateManager != null && !isFinishing()) {
            try {
                mAppUpdateManager.getAppUpdateInfo()
                        .addOnSuccessListener(appUpdateInfo -> {
                            try {
                                if (appUpdateInfo != null
                                        && appUpdateInfo.installStatus() == InstallStatus.DOWNLOADED
                                        && mAppUpdateManager != null) {
                                    mAppUpdateManager.completeUpdate();
                                }
                            } catch (Throwable ignored) {
                            }
                        })
                        .addOnFailureListener(ignored -> {});
            } catch (Throwable ignored) {
            }
        }
    }

    @Override
    protected void onDestroy() {
        if (mAppUpdateManager != null && mInstallStateListener != null) {
            try {
                mAppUpdateManager.unregisterListener(mInstallStateListener);
            } catch (Throwable ignored) {
            }
        }
        super.onDestroy();
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == PERMISSION_REQUEST_CODE && mWaitingForNotifPermission) {
            mWaitingForNotifPermission = false;
            if (!isFinishing()) {
                launchTwa();
            }
        }
    }
}
