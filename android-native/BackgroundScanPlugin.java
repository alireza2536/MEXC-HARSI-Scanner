package com.personal.harsi;

import android.Manifest;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.ContentValues;
import android.database.Cursor;
import android.net.Uri;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.os.Environment;
import android.provider.MediaStore;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import android.os.Build;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.PermissionState;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

@CapacitorPlugin(
    name = "BackgroundScan",
    permissions = {
        @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS })
    }
)
public class BackgroundScanPlugin extends Plugin {
    // Tracks the native service lifecycle across asynchronous start/stop calls.
    // startPending covers the gap before ACTION_STARTED; serviceStarted remains
    // true until ACTION_STOPPED is actually received from onDestroy().
    private volatile boolean startPending = false;
    private volatile boolean serviceStarted = false;
    @PluginMethod
    public void getNetworkStatus(PluginCall call) {
        try {
            ConnectivityManager manager = (ConnectivityManager) getContext().getSystemService(android.content.Context.CONNECTIVITY_SERVICE);
            Network activeNetwork = manager == null ? null : manager.getActiveNetwork();
            NetworkCapabilities capabilities = activeNetwork == null || manager == null
                ? null : manager.getNetworkCapabilities(activeNetwork);
            boolean connected = capabilities != null
                && capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
            boolean validated = connected
                && capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED);
            call.resolve(new com.getcapacitor.JSObject()
                .put("connected", connected)
                .put("validated", validated)
                .put("hasInternet", validated));
        } catch (Exception error) {
            call.reject("خواندن وضعیت اتصال اینترنت اندروید ناموفق بود: " + error.getMessage(), error);
        }
    }

    @PluginMethod
    public void requestNotificationPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT < 33 || getPermissionState("notifications") == PermissionState.GRANTED) {
            call.resolve();
            return;
        }
        requestPermissionForAlias("notifications", call, "notificationPermissionCallback");
    }

    @PermissionCallback
    private void notificationPermissionCallback(PluginCall call) {
        if (getPermissionState("notifications") != PermissionState.GRANTED) {
            call.reject("برای نمایش اعلان پیشرفت اسکن، اجازه اعلان‌های Harsi را فعال کنید.");
            return;
        }
        call.resolve();
    }

    @PluginMethod
    public void start(PluginCall call) {
        final long timeoutMs = 10000L;
        final java.util.concurrent.atomic.AtomicBoolean finished = new java.util.concurrent.atomic.AtomicBoolean(false);
        final android.os.Handler handler = new android.os.Handler(android.os.Looper.getMainLooper());
        final android.content.BroadcastReceiver startedReceiver = new android.content.BroadcastReceiver() {
            @Override
            public void onReceive(android.content.Context context, Intent intent) {
                startPending = false;
                serviceStarted = true;
                if (!finished.compareAndSet(false, true)) return;
                handler.removeCallbacksAndMessages(null);
                try { getContext().unregisterReceiver(this); } catch (Exception ignored) {}
                call.resolve();
            }
        };
        final Runnable timeout = () -> {
            if (!finished.compareAndSet(false, true)) return;
            try { getContext().unregisterReceiver(startedReceiver); } catch (Exception ignored) {}
            call.reject("سرویس اسکن در مهلت ۱۰ ثانیه‌ای وارد حالت foreground نشد.");
        };
        IntentFilter filter = new IntentFilter(HarsiScanService.ACTION_STARTED);
        try {
            if (Build.VERSION.SDK_INT >= 33) {
                getContext().registerReceiver(startedReceiver, filter, android.content.Context.RECEIVER_NOT_EXPORTED);
            } else {
                getContext().registerReceiver(startedReceiver, filter);
            }
            handler.postDelayed(timeout, timeoutMs);
            Intent intent = new Intent(getContext(), HarsiScanService.class);
            intent.setAction(HarsiScanService.ACTION_START);
            startPending = true;
            getContext().startForegroundService(intent);
        } catch (Exception error) {
            startPending = false;
            if (finished.compareAndSet(false, true)) {
                handler.removeCallbacks(timeout);
                try { getContext().unregisterReceiver(startedReceiver); } catch (Exception ignored) {}
                call.reject("شروع سرویس پس‌زمینه ناموفق بود: " + error.getMessage(), error);
            }
        }
    }

    @PluginMethod
    public void update(PluginCall call) {
        Intent intent = new Intent(getContext(), HarsiScanService.class);
        intent.setAction(HarsiScanService.ACTION_UPDATE);
        intent.putExtra("message", call.getString("message", "در حال پردازش"));
        intent.putExtra("processed", call.getInt("processed", 0));
        intent.putExtra("total", call.getInt("total", 0));
        getContext().startService(intent);
        call.resolve();
    }


    @PluginMethod
    public void saveTextToDownloads(PluginCall call) {
        String content = call.getString("content");
        String fileName = call.getString("fileName");
        if (content == null || fileName == null || fileName.trim().isEmpty()) {
            call.reject("محتوا یا نام فایل معتبر نیست.");
            return;
        }
        boolean overwrite = call.getBoolean("overwrite", true);
        try {
            ContentValues values = new ContentValues();
            values.put(MediaStore.MediaColumns.DISPLAY_NAME, fileName);
            values.put(MediaStore.MediaColumns.MIME_TYPE, fileName.toLowerCase().endsWith(".json")
                ? "application/json" : "text/plain");
            Uri uri;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                String relativePath = Environment.DIRECTORY_DOWNLOADS + "/Harsi/";
                android.content.ContentResolver resolver = getContext().getContentResolver();
                String selection = MediaStore.MediaColumns.DISPLAY_NAME + "=? AND "
                    + MediaStore.MediaColumns.RELATIVE_PATH + "=?";
                try (Cursor cursor = resolver.query(
                    MediaStore.Downloads.EXTERNAL_CONTENT_URI,
                    new String[] { MediaStore.MediaColumns._ID },
                    selection,
                    new String[] { fileName, relativePath },
                    null
                )) {
                    if (cursor != null && cursor.moveToFirst()) {
                        if (!overwrite) {
                            call.resolve(new com.getcapacitor.JSObject()
                                .put("fileName", fileName)
                                .put("location", "Downloads/Harsi/" + fileName)
                                .put("alreadyExists", true));
                            return;
                        }
                        do {
                            long existingId = cursor.getLong(0);
                            Uri existingUri = android.content.ContentUris.withAppendedId(
                                MediaStore.Downloads.EXTERNAL_CONTENT_URI, existingId
                            );
                            resolver.delete(existingUri, null, null);
                        } while (cursor.moveToNext());
                    }
                }
                values.put(MediaStore.MediaColumns.RELATIVE_PATH, relativePath);
                values.put(MediaStore.MediaColumns.IS_PENDING, 1);
                uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            } else {
                java.io.File dir = new java.io.File(getContext().getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), "Harsi");
                if (!dir.exists() && !dir.mkdirs()) throw new java.io.IOException("ساخت پوشه دانلود ناموفق بود.");
                java.io.File file = new java.io.File(dir, fileName);
                if (file.exists() && !overwrite) {
                    call.resolve(new com.getcapacitor.JSObject()
                        .put("fileName", fileName)
                        .put("location", file.getAbsolutePath())
                        .put("alreadyExists", true));
                    return;
                }
                try (OutputStream out = new java.io.FileOutputStream(file, false)) {
                    out.write(content.getBytes(StandardCharsets.UTF_8));
                }
                call.resolve(new com.getcapacitor.JSObject()
                    .put("fileName", fileName).put("location", file.getAbsolutePath()).put("alreadyExists", false));
                return;
            }
            if (uri == null) throw new java.io.IOException("ساخت فایل در پوشه دانلود ناموفق بود.");
            try (OutputStream out = getContext().getContentResolver().openOutputStream(uri)) {
                if (out == null) throw new java.io.IOException("دسترسی نوشتن فایل ممکن نیست.");
                out.write(content.getBytes(StandardCharsets.UTF_8));
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ContentValues done = new ContentValues();
                done.put(MediaStore.MediaColumns.IS_PENDING, 0);
                getContext().getContentResolver().update(uri, done, null, null);
            }
            call.resolve(new com.getcapacitor.JSObject()
                .put("fileName", fileName)
                .put("location", "Downloads/Harsi/" + fileName)
                .put("alreadyExists", false));
        } catch (Exception error) {
            call.reject("ذخیره فایل در پوشه دانلود ناموفق بود: " + error.getMessage(), error);
        }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        final long timeoutMs = 15000L;
        final java.util.concurrent.atomic.AtomicBoolean finished = new java.util.concurrent.atomic.AtomicBoolean(false);
        final java.util.concurrent.atomic.AtomicBoolean stopRequested = new java.util.concurrent.atomic.AtomicBoolean(false);
        final android.os.Handler handler = new android.os.Handler(android.os.Looper.getMainLooper());
        final android.content.BroadcastReceiver stoppedReceiver = new android.content.BroadcastReceiver() {
            @Override
            public void onReceive(android.content.Context context, Intent intent) {
                // onDestroy() is the authoritative stop acknowledgement.
                serviceStarted = false;
                startPending = false;
                if (!finished.compareAndSet(false, true)) return;
                handler.removeCallbacksAndMessages(null);
                try { getContext().unregisterReceiver(this); } catch (Exception ignored) {}
                call.resolve();
            }
        };
        final Runnable timeout = () -> {
            if (!finished.compareAndSet(false, true)) return;
            try { getContext().unregisterReceiver(stoppedReceiver); } catch (Exception ignored) {}
            call.reject("مهلت ۱۵ ثانیه‌ای برای تأیید توقف سرویس اسکن تمام شد؛ وضعیت سرویس را بررسی کنید.");
        };
        final Intent serviceIntent = new Intent(getContext(), HarsiScanService.class);
        // stopService() can return false while a prior startForegroundService()
        // request is still queued by Android. Retry until that late start is
        // observable and stopped; never treat "not running yet" as "stopped".
        final Runnable stopAttempt = new Runnable() {
            @Override
            public void run() {
                if (finished.get() || stopRequested.get()) return;
                boolean wasRunning = getContext().stopService(serviceIntent);
                if (wasRunning) {
                    stopRequested.set(true);
                    return; // Wait for ACTION_STOPPED.
                }
                // stopService(false) is not proof of shutdown: Android may
                // already be processing onDestroy(). Keep waiting while either
                // a start is pending or a started service has not acknowledged
                // its destruction through ACTION_STOPPED.
                if (startPending || serviceStarted) {
                    handler.postDelayed(this, 100L);
                    return;
                }
                if (finished.compareAndSet(false, true)) {
                    handler.removeCallbacks(timeout);
                    try { getContext().unregisterReceiver(stoppedReceiver); } catch (Exception ignored) {}
                    call.resolve();
                }
            }
        };
        try {
            IntentFilter filter = new IntentFilter(HarsiScanService.ACTION_STOPPED);
            if (Build.VERSION.SDK_INT >= 33) {
                getContext().registerReceiver(stoppedReceiver, filter, android.content.Context.RECEIVER_NOT_EXPORTED);
            } else {
                getContext().registerReceiver(stoppedReceiver, filter);
            }
            handler.postDelayed(timeout, timeoutMs);
            stopAttempt.run();
        } catch (Exception error) {
            if (finished.compareAndSet(false, true)) {
                handler.removeCallbacksAndMessages(null);
                try { getContext().unregisterReceiver(stoppedReceiver); } catch (Exception ignored) {}
                call.reject("توقف سرویس اسکن ناموفق بود: " + error.getMessage(), error);
            }
        }
    }
}
