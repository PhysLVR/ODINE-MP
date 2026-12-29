package com.physlvr.odine;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.UriPermission;
import android.content.res.AssetManager;
import android.database.Cursor;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.ParcelFileDescriptor;
import android.provider.DocumentsContract;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import java.io.ByteArrayInputStream;
import java.io.FileInputStream;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayDeque;
import java.util.Deque;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * ODINE — Pure Native Android WebView Host (Zero Capacitor, Zero AndroidX).
 * Serves assets/public/ over https://odine.local/ via shouldInterceptRequest
 * and provides a lightweight native SAF bridge (OdineNativeSAF) for persistent
 * folder picking, recursive audio/LRC scanning, and streaming content:// reads.
 */
public class MainActivity extends Activity {

    private static final String APP_HOST = "odine.local";
    private static final String START_URL = "https://" + APP_HOST + "/index.html";
    private static final String SAF_PATH = "/__odine_saf__";
    private static final int FILE_CHOOSER_REQ = 1001;
    private static final int FOLDER_PICKER_REQ = 1002;

    private static final String PREFS_NAME = "odine_saf_prefs";
    private static final String PREF_TREES = "persisted_tree_uris";

    private static final Pattern AUDIO_EXT = Pattern.compile(
        "\\.(mp3|flac|ogg|opus|wav|m4a|aac|webm)$",
        Pattern.CASE_INSENSITIVE
    );
    private static final Pattern LRC_EXT = Pattern.compile(
        "\\.lrc$",
        Pattern.CASE_INSENSITIVE
    );

    private WebView webView;
    private ValueCallback<Uri[]> filePathCallback;

    private static String guessMimeType(String path) {
        String lower = path.toLowerCase(Locale.ROOT);
        if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html";
        if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "application/javascript";
        if (lower.endsWith(".css")) return "text/css";
        if (lower.endsWith(".json") || lower.endsWith(".webmanifest")) return "application/json";
        if (lower.endsWith(".svg")) return "image/svg+xml";
        if (lower.endsWith(".png")) return "image/png";
        if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
        if (lower.endsWith(".webp")) return "image/webp";
        if (lower.endsWith(".ico")) return "image/x-icon";
        if (lower.endsWith(".woff2")) return "font/woff2";
        if (lower.endsWith(".woff")) return "font/woff";
        if (lower.endsWith(".ttf")) return "font/ttf";
        if (lower.endsWith(".mp3")) return "audio/mpeg";
        if (lower.endsWith(".flac")) return "audio/flac";
        if (lower.endsWith(".m4a")) return "audio/mp4";
        if (lower.endsWith(".ogg")) return "audio/ogg";
        if (lower.endsWith(".opus")) return "audio/opus";
        if (lower.endsWith(".aac")) return "audio/aac";
        if (lower.endsWith(".wav")) return "audio/wav";
        if (lower.endsWith(".webm")) return "audio/webm";
        if (lower.endsWith(".lrc")) return "text/plain";
        return "application/octet-stream";
    }

    private void dispatchJs(final String script) {
        runOnUiThread(() -> {
            if (webView != null) {
                webView.evaluateJavascript(script, null);
            }
        });
    }

    private JSONObject loadSavedTreesMap() {
        try {
            SharedPreferences prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            String raw = prefs.getString(PREF_TREES, "{}");
            return new JSONObject(raw != null ? raw : "{}");
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    private void saveTreesMap(JSONObject map) {
        try {
            SharedPreferences prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            prefs.edit().putString(PREF_TREES, map.toString()).apply();
        } catch (Exception ignored) {}
    }

    private void persistTreeRecord(String uriStr, String name) {
        JSONObject map = loadSavedTreesMap();
        try {
            map.put(uriStr, name != null && !name.isEmpty() ? name : "Folder");
        } catch (Exception ignored) {}
        saveTreesMap(map);
    }

    private boolean isTreePermissionGranted(String uriStr) {
        if (uriStr == null || uriStr.isEmpty()) return false;
        try {
            List<UriPermission> perms = getContentResolver().getPersistedUriPermissions();
            for (UriPermission p : perms) {
                if (p.isReadPermission() && uriStr.equals(p.getUri().toString())) {
                    return true;
                }
            }
        } catch (Exception ignored) {}
        return false;
    }

    private String resolveTreeDisplayName(Uri treeUri) {
        String treeDocId = null;
        try {
            treeDocId = DocumentsContract.getTreeDocumentId(treeUri);
            Uri rootDocUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, treeDocId);
            try (Cursor c = getContentResolver().query(
                rootDocUri,
                new String[] { DocumentsContract.Document.COLUMN_DISPLAY_NAME },
                null, null, null
            )) {
                if (c != null && c.moveToFirst()) {
                    String name = c.getString(0);
                    if (name != null && !name.trim().isEmpty()) return name.trim();
                }
            }
        } catch (Exception ignored) {}
        if (treeDocId != null) {
            int colon = treeDocId.indexOf(':');
            String tail = colon >= 0 ? treeDocId.substring(colon + 1) : treeDocId;
            int slash = tail.lastIndexOf('/');
            String last = slash >= 0 ? tail.substring(slash + 1) : tail;
            if (!last.trim().isEmpty()) return last.trim();
        }
        return "Folder";
    }

    private static class ScanNode {
        final String docId;
        final String prefix;
        ScanNode(String docId, String prefix) {
            this.docId = docId;
            this.prefix = prefix;
        }
    }

    private static class BoundedPfdInputStream extends InputStream {
        private final ParcelFileDescriptor pfd;
        private final FileInputStream fis;
        private long remaining;

        BoundedPfdInputStream(ParcelFileDescriptor pfd, long skip, long length) throws IOException {
            this.pfd = pfd;
            this.fis = new FileInputStream(pfd.getFileDescriptor());
            if (skip > 0) {
                long skipped = 0;
                while (skipped < skip) {
                    long s = fis.skip(skip - skipped);
                    if (s <= 0) break;
                    skipped += s;
                }
            }
            this.remaining = length;
        }

        @Override
        public int read() throws IOException {
            if (remaining == 0) return -1;
            int b = fis.read();
            if (b >= 0 && remaining > 0) remaining--;
            return b;
        }

        @Override
        public int read(byte[] b, int off, int len) throws IOException {
            if (remaining == 0) return -1;
            int toRead = (remaining > 0 && len > remaining) ? (int) remaining : len;
            int n = fis.read(b, off, toRead);
            if (n > 0 && remaining > 0) remaining -= n;
            return n;
        }

        @Override
        public void close() throws IOException {
            try {
                fis.close();
            } finally {
                pfd.close();
            }
        }
    }

    private WebResourceResponse emptyResponse(int statusCode, String reason) {
        Map<String, String> headers = new HashMap<>();
        headers.put("Access-Control-Allow-Origin", "*");
        headers.put("Cache-Control", "no-store");
        return new WebResourceResponse(
            "text/plain",
            "UTF-8",
            statusCode,
            reason,
            headers,
            new ByteArrayInputStream(new byte[0])
        );
    }

    private WebResourceResponse handleSafFileRequest(WebResourceRequest request, Uri requestUri) {
        String rawDocUri = requestUri.getQueryParameter("uri");
        if (rawDocUri == null || rawDocUri.isEmpty()) {
            return emptyResponse(400, "Missing uri");
        }
        Uri docUri;
        try {
            docUri = Uri.parse(rawDocUri);
        } catch (Exception e) {
            return emptyResponse(400, "Invalid uri");
        }
        if (docUri == null || !"content".equals(docUri.getScheme())) {
            return emptyResponse(403, "Forbidden scheme");
        }

        ContentResolver resolver = getContentResolver();
        String mime = null;
        try {
            mime = resolver.getType(docUri);
        } catch (Exception ignored) {}
        if (mime == null || mime.isEmpty() || "application/octet-stream".equals(mime)) {
            mime = guessMimeType(rawDocUri);
        }

        try {
            ParcelFileDescriptor pfd = resolver.openFileDescriptor(docUri, "r");
            if (pfd == null) {
                return emptyResponse(404, "Not Found");
            }
            long totalSize = pfd.getStatSize();
            String rangeHeader = null;
            Map<String, String> reqHeaders = request.getRequestHeaders();
            if (reqHeaders != null) {
                for (Map.Entry<String, String> e : reqHeaders.entrySet()) {
                    if (e.getKey() != null && "range".equalsIgnoreCase(e.getKey())) {
                        rangeHeader = e.getValue();
                        break;
                    }
                }
            }

            Map<String, String> headers = new HashMap<>();
            headers.put("Access-Control-Allow-Origin", "*");
            headers.put("Accept-Ranges", "bytes");
            headers.put("Cache-Control", "no-store");

            if (rangeHeader != null && totalSize > 0 && rangeHeader.toLowerCase(Locale.ROOT).startsWith("bytes=")) {
                String spec = rangeHeader.substring(6).trim();
                int dash = spec.indexOf('-');
                if (dash >= 0) {
                    try {
                        String startStr = spec.substring(0, dash).trim();
                        String endStr = spec.substring(dash + 1).trim();
                        long start = startStr.isEmpty() ? 0 : Long.parseLong(startStr);
                        long end = endStr.isEmpty() ? (totalSize - 1) : Long.parseLong(endStr);
                        if (start < 0) start = 0;
                        if (end >= totalSize) end = totalSize - 1;
                        if (start <= end) {
                            long len = end - start + 1;
                            headers.put("Content-Range", "bytes " + start + "-" + end + "/" + totalSize);
                            headers.put("Content-Length", String.valueOf(len));
                            InputStream is = new BoundedPfdInputStream(pfd, start, len);
                            return new WebResourceResponse(mime, null, 206, "Partial Content", headers, is);
                        }
                    } catch (NumberFormatException ignored) {}
                }
            }

            if (totalSize >= 0) {
                headers.put("Content-Length", String.valueOf(totalSize));
            }
            InputStream is = new BoundedPfdInputStream(pfd, 0, totalSize >= 0 ? totalSize : -1);
            return new WebResourceResponse(mime, null, 200, "OK", headers, is);
        } catch (SecurityException se) {
            return emptyResponse(403, "Permission Denied");
        } catch (FileNotFoundException fnf) {
            return emptyResponse(404, "Not Found");
        } catch (Exception e) {
            return emptyResponse(500, "Read Error");
        }
    }

    private class SafBridge {
        @JavascriptInterface
        public boolean isAvailable() {
            return true;
        }

        @JavascriptInterface
        public void pickFolder() {
            runOnUiThread(() -> {
                try {
                    Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
                    intent.addFlags(
                        Intent.FLAG_GRANT_READ_URI_PERMISSION |
                        Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION |
                        Intent.FLAG_GRANT_PREFIX_URI_PERMISSION
                    );
                    startActivityForResult(intent, FOLDER_PICKER_REQ);
                } catch (Exception e) {
                    try {
                        JSONObject res = new JSONObject();
                        res.put("ok", false);
                        res.put("error", e.getMessage() != null ? e.getMessage() : "picker-failed");
                        dispatchJs("window.__odineSafPickCallback && window.__odineSafPickCallback(" + res.toString() + ")");
                    } catch (Exception ignored) {}
                }
            });
        }

        @JavascriptInterface
        public String getPersistedFolders() {
            JSONArray out = new JSONArray();
            JSONObject saved = loadSavedTreesMap();
            try {
                List<UriPermission> perms = getContentResolver().getPersistedUriPermissions();
                for (UriPermission p : perms) {
                    if (!p.isReadPermission()) continue;
                    String uriStr = p.getUri().toString();
                    String name = saved.optString(uriStr, "");
                    if (name.isEmpty()) {
                        name = resolveTreeDisplayName(p.getUri());
                        persistTreeRecord(uriStr, name);
                    }
                    JSONObject obj = new JSONObject();
                    obj.put("uri", uriStr);
                    obj.put("name", name);
                    obj.put("granted", true);
                    out.put(obj);
                }
            } catch (Exception ignored) {}
            return out.toString();
        }

        @JavascriptInterface
        public boolean hasFolderPermission(String treeUriStr) {
            return isTreePermissionGranted(treeUriStr);
        }

        @JavascriptInterface
        public boolean removePersistedFolder(String treeUriStr) {
            if (treeUriStr == null || treeUriStr.isEmpty()) return false;
            JSONObject saved = loadSavedTreesMap();
            saved.remove(treeUriStr);
            saveTreesMap(saved);
            try {
                getContentResolver().releasePersistableUriPermission(
                    Uri.parse(treeUriStr),
                    Intent.FLAG_GRANT_READ_URI_PERMISSION
                );
            } catch (Exception ignored) {}
            return true;
        }

        @JavascriptInterface
        public void scanFolderAsync(final String treeUriStr, final String callbackId) {
            new Thread(() -> {
                JSONObject result = new JSONObject();
                try {
                    if (treeUriStr == null || treeUriStr.isEmpty()) {
                        throw new IllegalArgumentException("empty-uri");
                    }
                    Uri treeUri = Uri.parse(treeUriStr);
                    String rootDocId = DocumentsContract.getTreeDocumentId(treeUri);
                    String rootName = resolveTreeDisplayName(treeUri);

                    JSONArray files = new JSONArray();
                    ContentResolver resolver = getContentResolver();
                    Deque<ScanNode> stack = new ArrayDeque<>();
                    stack.push(new ScanNode(rootDocId, rootName));

                    final String[] projection = new String[] {
                        DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                        DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                        DocumentsContract.Document.COLUMN_MIME_TYPE,
                        DocumentsContract.Document.COLUMN_SIZE,
                        DocumentsContract.Document.COLUMN_LAST_MODIFIED
                    };

                    int foundCount = 0;
                    while (!stack.isEmpty()) {
                        ScanNode node = stack.pop();
                        Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, node.docId);
                        try (Cursor c = resolver.query(childrenUri, projection, null, null, null)) {
                            if (c == null) continue;
                            while (c.moveToNext()) {
                                String docId = c.getString(0);
                                String name = c.getString(1);
                                String mime = c.getString(2);
                                long size = c.isNull(3) ? 0 : c.getLong(3);
                                long lastModified = c.isNull(4) ? 0 : c.getLong(4);
                                if (docId == null || name == null || name.isEmpty()) continue;

                                String relPath = node.prefix.isEmpty() ? name : (node.prefix + "/" + name);
                                if (DocumentsContract.Document.MIME_TYPE_DIR.equals(mime)) {
                                    stack.push(new ScanNode(docId, relPath));
                                } else {
                                    boolean isAudio = AUDIO_EXT.matcher(name).find() ||
                                        (mime != null && mime.startsWith("audio/"));
                                    boolean isLrc = LRC_EXT.matcher(name).find();
                                    if (isAudio || isLrc) {
                                        Uri docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
                                        JSONObject entry = new JSONObject();
                                        entry.put("uri", docUri.toString());
                                        entry.put("name", name);
                                        entry.put("mime", mime != null && !mime.isEmpty() ? mime : guessMimeType(name));
                                        entry.put("size", size);
                                        entry.put("lastModified", lastModified);
                                        entry.put("relPath", relPath);
                                        files.put(entry);
                                        foundCount++;
                                        if (foundCount % 10 == 0) {
                                            dispatchJs(
                                                "window.__odineSafScanProgress && window.__odineSafScanProgress(" +
                                                JSONObject.quote(callbackId) + "," + foundCount + ")"
                                            );
                                        }
                                    }
                                }
                            }
                        } catch (Exception ignored) {
                            // Unreadable subfolder should not abort the entire scan
                        }
                    }

                    result.put("ok", true);
                    result.put("treeUri", treeUriStr);
                    result.put("rootName", rootName);
                    result.put("files", files);
                } catch (Exception e) {
                    try {
                        result.put("ok", false);
                        result.put("error", e.getMessage() != null ? e.getMessage() : "scan-failed");
                    } catch (Exception ignored) {}
                }
                dispatchJs(
                    "window.__odineSafScanCallback && window.__odineSafScanCallback(" +
                    JSONObject.quote(callbackId) + "," + result.toString() + ")"
                );
            }, "odine-saf-scan").start();
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        Window window = getWindow();
        int bgColor = Color.parseColor("#0b0e14");
        if (window != null) {
            window.setStatusBarColor(bgColor);
            window.setNavigationBarColor(bgColor);
            View decor = window.getDecorView();
            if (decor != null) {
                decor.setBackgroundColor(bgColor);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    WindowInsetsController ctrl = window.getInsetsController();
                    if (ctrl != null) {
                        ctrl.setSystemBarsAppearance(
                            0,
                            WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS |
                            WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
                        );
                    }
                }
            }
        }

        webView = new WebView(this);
        webView.setLayoutParams(new ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        ));
        webView.setBackgroundColor(bgColor);
        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
        webView.setVerticalScrollBarEnabled(false);
        webView.setHorizontalScrollBarEnabled(false);
        WebView.setWebContentsDebuggingEnabled(true);
        setContentView(webView);

        // Apply safe-area insets padding so content never overlaps system bars or cutouts
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            View root = findViewById(android.R.id.content);
            if (root != null) {
                root.setBackgroundColor(bgColor);
                root.setOnApplyWindowInsetsListener((view, insets) -> {
                    android.graphics.Insets sys = insets.getInsets(
                        WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout()
                    );
                    view.setPadding(sys.left, sys.top, sys.right, sys.bottom);
                    return WindowInsets.CONSUMED;
                });
            }
        }

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setTextZoom(100);
        settings.setUserAgentString(settings.getUserAgentString() + " ODINE-APK/1.8.2");

        webView.addJavascriptInterface(new SafBridge(), "OdineNativeSAF");

        final AssetManager assets = getAssets();

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (uri == null || !APP_HOST.equals(uri.getHost())) {
                    return null;
                }
                String path = uri.getPath();
                if (SAF_PATH.equals(path)) {
                    return handleSafFileRequest(request, uri);
                }
                if (path == null || path.isEmpty() || "/".equals(path)) {
                    path = "/index.html";
                }
                // Strip leading slash and prevent path traversal
                while (path.startsWith("/")) path = path.substring(1);
                if (path.contains("..")) return null;
                String assetPath = "public/" + path;
                try {
                    InputStream is = assets.open(assetPath);
                    String mime = guessMimeType(path);
                    String enc = (mime.startsWith("text/") || mime.equals("application/javascript") || mime.equals("application/json") || mime.equals("image/svg+xml"))
                        ? "UTF-8"
                        : null;
                    Map<String, String> headers = new HashMap<>();
                    headers.put("Access-Control-Allow-Origin", "*");
                    headers.put("Cache-Control", "no-cache");
                    return new WebResourceResponse(mime, enc, 200, "OK", headers, is);
                } catch (IOException e) {
                    return null;
                }
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if (url != null && APP_HOST.equals(url.getHost())) {
                    return false;
                }
                if (url != null) {
                    try {
                        Intent intent = new Intent(Intent.ACTION_VIEW, url);
                        startActivity(intent);
                    } catch (Exception ignored) {}
                }
                return true;
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(
                WebView view,
                ValueCallback<Uri[]> callback,
                FileChooserParams params
            ) {
                if (filePathCallback != null) {
                    filePathCallback.onReceiveValue(null);
                }
                filePathCallback = callback;
                try {
                    Intent intent = params.createIntent();
                    intent.addCategory(Intent.CATEGORY_OPENABLE);
                    if (params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) {
                        intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                    }
                    intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    startActivityForResult(intent, FILE_CHOOSER_REQ);
                    return true;
                } catch (Exception e) {
                    filePathCallback = null;
                    return false;
                }
            }
        });

        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState);
        } else {
            webView.loadUrl(START_URL);
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == FOLDER_PICKER_REQ) {
            JSONObject res = new JSONObject();
            try {
                if (resultCode == RESULT_OK && data != null && data.getData() != null) {
                    Uri treeUri = data.getData();
                    int flags = data.getFlags() & (Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
                    if ((flags & Intent.FLAG_GRANT_READ_URI_PERMISSION) == 0) {
                        flags = Intent.FLAG_GRANT_READ_URI_PERMISSION;
                    }
                    try {
                        getContentResolver().takePersistableUriPermission(treeUri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    } catch (Exception ignored) {}
                    String name = resolveTreeDisplayName(treeUri);
                    persistTreeRecord(treeUri.toString(), name);
                    res.put("ok", true);
                    res.put("uri", treeUri.toString());
                    res.put("name", name);
                } else {
                    res.put("ok", false);
                    res.put("cancelled", true);
                }
            } catch (Exception e) {
                try {
                    res.put("ok", false);
                    res.put("error", e.getMessage() != null ? e.getMessage() : "picker-error");
                } catch (Exception ignored) {}
            }
            dispatchJs("window.__odineSafPickCallback && window.__odineSafPickCallback(" + res.toString() + ")");
            return;
        }
        if (requestCode == FILE_CHOOSER_REQ) {
            if (filePathCallback != null) {
                Uri[] uris = null;
                if (resultCode == RESULT_OK && data != null) {
                    if (data.getClipData() != null) {
                        int count = data.getClipData().getItemCount();
                        uris = new Uri[count];
                        for (int i = 0; i < count; i++) {
                            uris[i] = data.getClipData().getItemAt(i).getUri();
                        }
                    } else if (data.getData() != null) {
                        uris = new Uri[] { data.getData() };
                    }
                }
                filePathCallback.onReceiveValue(uris);
                filePathCallback = null;
            }
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (webView != null) {
            webView.saveState(outState);
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) webView.onResume();
    }

    @Override
    protected void onPause() {
        if (webView != null) webView.onPause();
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        if (filePathCallback != null) {
            filePathCallback.onReceiveValue(null);
            filePathCallback = null;
        }
        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
