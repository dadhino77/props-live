package com.propslive.app;

import android.Manifest;
import android.app.Activity;
import android.appwidget.AppWidgetManager;
import android.content.ComponentName;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.provider.Settings;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.HashMap;

/** L'appli : l'interface web (dossier web/ embarqué) dans une WebView + un pont vers Android. */
public class MainActivity extends Activity {
    static volatile boolean visible = false;

    private static final String HOST = "appassets.androidplatform.net";
    private static final int REQ_NOTIF = 7;
    private static final int REQ_PICK = 8;
    private static final int BG = 0xFF0A0C0F;
    private WebView web;
    private boolean pageLoaded = false, openTipsPending = false, importPending = false;
    // Captures de ticket partagées vers l'appli ou choisies dans la galerie, servies à la page sous /shared/N
    private volatile Uri[] sharedImages = null;

    @SuppressWarnings("deprecation")
    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        Engine.ensureChannels(this);
        WebUpdater.resetIfApkChanged(this);
        EventReceiver.scheduleTips(this); // notification des conseils du soir à 22 h
        handleIntent(getIntent());

        // Plein écran sous les barres système, avec des marges pour ne rien cacher.
        if (Build.VERSION.SDK_INT >= 30) getWindow().setDecorFitsSystemWindows(false);
        else getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LAYOUT_STABLE | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
        getWindow().setStatusBarColor(0x00000000);
        getWindow().setNavigationBarColor(BG);

        web = new WebView(this);
        web.setBackgroundColor(BG);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setTextZoom(100);
        web.setWebChromeClient(new WebChromeClient());
        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {
                Uri u = req.getUrl();
                if (!HOST.equals(u.getHost())) return null;
                String path = u.getPath();
                if (path == null || path.equals("/") || path.isEmpty()) path = "/index.html";
                if (path.startsWith("/shared/")) return sharedImage(path.substring(8));
                try {
                    // Version téléchargée depuis GitHub si elle existe, sinon celle livrée dans l'APK
                    InputStream in = WebUpdater.open(MainActivity.this, path.substring(1));
                    if (in == null) in = getAssets().open(path.substring(1));
                    return new WebResourceResponse(mime(path), "utf-8", in);
                } catch (IOException e) {
                    return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", new HashMap<>(), new ByteArrayInputStream(new byte[0]));
                }
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                if (HOST.equals(req.getUrl().getHost())) return false;
                startActivity(new Intent(Intent.ACTION_VIEW, req.getUrl()));
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                pageLoaded = true;
                openTipsIfPending();
                importIfPending();
            }
        });
        web.addJavascriptInterface(new Bridge(), "PropsAndroid");

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(BG);
        root.addView(web);
        root.setOnApplyWindowInsetsListener((v, insets) -> {
            if (Build.VERSION.SDK_INT >= 30) {
                Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                Insets ime = insets.getInsets(WindowInsets.Type.ime());
                v.setPadding(bars.left, bars.top, bars.right, Math.max(bars.bottom, ime.bottom));
            } else {
                v.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                        insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            }
            return insets;
        });
        setContentView(root);

        if (state != null) web.restoreState(state);
        else web.loadUrl("https://" + HOST + "/index.html");

        // Première ouverture : demande l'autorisation des notifications (Android 13+).
        if (Build.VERSION.SDK_INT >= 33 && !Engine.canNotify(this) && !Engine.prefs(this).getBoolean("notifAsked", false)) {
            Engine.prefs(this).edit().putBoolean("notifAsked", true).apply();
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_NOTIF);
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIntent(intent);
    }

    // Notification « Conseils du soir » touchée → ouvrir l'onglet Conseils dès que la page est prête.
    // Capture partagée depuis une autre appli → la page l'importe dès qu'elle est prête.
    @SuppressWarnings("deprecation")
    private void handleIntent(Intent intent) {
        if (intent == null) return;
        if ("tips".equals(intent.getStringExtra("tab"))) {
            intent.removeExtra("tab");
            openTipsPending = true;
            openTipsIfPending();
        }
        String action = intent.getAction();
        if (Intent.ACTION_SEND.equals(action) || Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            ArrayList<Uri> uris = new ArrayList<>();
            if (Intent.ACTION_SEND.equals(action)) {
                Uri one = intent.getParcelableExtra(Intent.EXTRA_STREAM);
                if (one != null) uris.add(one);
            } else {
                ArrayList<Uri> many = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
                if (many != null) uris.addAll(many);
            }
            intent.setAction(Intent.ACTION_MAIN); // ne pas réimporter si l'activité est recréée
            if (!uris.isEmpty()) offerImages(uris.toArray(new Uri[0]));
        }
    }

    private void offerImages(Uri[] uris) {
        sharedImages = uris;
        importPending = true;
        importIfPending();
    }

    private void importIfPending() {
        Uri[] list = sharedImages;
        if (!importPending || !pageLoaded || web == null || list == null) return;
        importPending = false;
        web.evaluateJavascript("window.__importShared && window.__importShared(" + list.length + ")", null);
    }

    private WebResourceResponse sharedImage(String index) {
        try {
            Uri[] list = sharedImages;
            int k = Integer.parseInt(index);
            if (list != null && k >= 0 && k < list.length) {
                String type = getContentResolver().getType(list[k]);
                InputStream in = getContentResolver().openInputStream(list[k]);
                if (in != null) return new WebResourceResponse(type != null ? type : "image/jpeg", null, in);
            }
        } catch (Exception ignored) {
            // capture plus accessible : la page affichera « capture illisible »
        }
        return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", new HashMap<>(), new ByteArrayInputStream(new byte[0]));
    }

    @Override
    protected void onActivityResult(int code, int result, Intent data) {
        if (code != REQ_PICK) { super.onActivityResult(code, result, data); return; }
        if (result != RESULT_OK || data == null) return;
        ArrayList<Uri> uris = new ArrayList<>();
        if (data.getClipData() != null) {
            for (int k = 0; k < data.getClipData().getItemCount(); k++) uris.add(data.getClipData().getItemAt(k).getUri());
        } else if (data.getData() != null) {
            uris.add(data.getData());
        }
        if (!uris.isEmpty()) offerImages(uris.toArray(new Uri[0]));
    }

    private void openTipsIfPending() {
        if (!openTipsPending || !pageLoaded || web == null) return;
        openTipsPending = false;
        web.evaluateJavascript("window.__openTips && window.__openTips()", null);
    }

    private static String mime(String path) {
        if (path.endsWith(".html")) return "text/html";
        if (path.endsWith(".js")) return "text/javascript";
        if (path.endsWith(".css")) return "text/css";
        if (path.endsWith(".png")) return "image/png";
        if (path.endsWith(".svg")) return "image/svg+xml";
        if (path.endsWith(".json") || path.endsWith(".webmanifest")) return "application/json";
        return "application/octet-stream";
    }

    @Override
    protected void onResume() {
        super.onResume();
        visible = true;
        web.onResume();
        web.resumeTimers();
        web.evaluateJavascript("window.__androidResume && window.__androidResume()", null);
        // Nouvelle version de l'interface publiée sur GitHub ? On la télécharge et on prévient la page.
        WebUpdater.check(this, () -> runOnUiThread(() ->
                web.evaluateJavascript("window.__androidUpdated ? window.__androidUpdated() : location.reload()", null)));
    }

    @Override
    protected void onPause() {
        visible = false;
        web.onPause();
        web.pauseTimers();
        // L'appli passe en arrière-plan : le service prend le relais si un match est en cours.
        LiveService.kick(this);
        PropsWidget.updateAll(this);
        super.onPause();
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        web.saveState(out);
    }

    @SuppressWarnings("deprecation")
    @Override
    public void onBackPressed() {
        if (web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] perms, int[] results) {
        if (code != REQ_NOTIF) return;
        boolean ok = results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED;
        web.evaluateJavascript("window.__androidNotif && window.__androidNotif(" + ok + ")", null);
    }

    @Override
    protected void onDestroy() {
        web.destroy();
        super.onDestroy();
    }

    /** Fonctions appelables depuis l'appli web (window.PropsAndroid). */
    final class Bridge {
        @JavascriptInterface
        public void sync(String bets, String cache, String settings) {
            Engine.syncFromWeb(MainActivity.this, bets, cache, settings);
            runOnUiThread(() -> {
                PropsWidget.updateAll(MainActivity.this);
                LiveService.kick(MainActivity.this);
            });
        }

        @JavascriptInterface
        public boolean claim(String key) {
            return Engine.claim(MainActivity.this, key);
        }

        @JavascriptInterface
        public String notifStatus() {
            if (Engine.canNotify(MainActivity.this)) return "granted";
            if (Build.VERSION.SDK_INT < 33) return "denied";
            boolean asked = Engine.prefs(MainActivity.this).getBoolean("notifAsked", false);
            return !asked || shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS) ? "default" : "denied";
        }

        @JavascriptInterface
        public void requestNotif() {
            runOnUiThread(() -> {
                if (Build.VERSION.SDK_INT >= 33) {
                    Engine.prefs(MainActivity.this).edit().putBoolean("notifAsked", true).apply();
                    requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_NOTIF);
                }
            });
        }

        @JavascriptInterface
        public void openNotifSettings() {
            runOnUiThread(() -> startActivity(new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                    .putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName())));
        }

        @JavascriptInterface
        public void keepScreenOn(boolean on) {
            runOnUiThread(() -> {
                if (on) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            });
        }

        @JavascriptInterface
        public void vibrate(String kind) {
            Vibrator vib = getSystemService(Vibrator.class);
            if (vib == null || !vib.hasVibrator()) return;
            long[] pattern = "won".equals(kind) ? new long[]{0, 80, 60, 80, 60, 180} : new long[]{0, 220};
            vib.vibrate(VibrationEffect.createWaveform(pattern, -1));
        }

        @JavascriptInterface
        public String appVersion() {
            try {
                return getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
            } catch (Exception e) {
                return "";
            }
        }

        @JavascriptInterface
        public String webVersion() {
            return Engine.prefs(MainActivity.this).getString("webVersion", "");
        }

        /** Choisir une ou plusieurs captures de ticket dans la galerie (import des paris). */
        @JavascriptInterface
        public void pickImages() {
            runOnUiThread(() -> {
                Intent pick = new Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE)
                        .setType("image/*").putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                try {
                    startActivityForResult(Intent.createChooser(pick, "Capture du ticket"), REQ_PICK);
                } catch (Exception ignored) {
                    // aucune galerie disponible
                }
            });
        }

        @JavascriptInterface
        public boolean canPinWidget() {
            return getSystemService(AppWidgetManager.class).isRequestPinAppWidgetSupported();
        }

        @JavascriptInterface
        public int widgetCount() {
            return AppWidgetManager.getInstance(MainActivity.this)
                    .getAppWidgetIds(new ComponentName(MainActivity.this, PropsWidget.class)).length;
        }

        @JavascriptInterface
        public void pinWidget() {
            runOnUiThread(() -> getSystemService(AppWidgetManager.class)
                    .requestPinAppWidget(new ComponentName(MainActivity.this, PropsWidget.class), null, null));
        }
    }
}
