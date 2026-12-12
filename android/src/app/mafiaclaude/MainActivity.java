package app.mafiaclaude;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Bundle;
import android.os.Environment;
import android.text.InputType;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.EditorInfo;
import android.webkit.CookieManager;
import android.webkit.PermissionRequest;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/**
 * MAFIA CLAUDE Android shell.
 * The app itself runs on the user's own MAFIA CLAUDE server; this activity asks for
 * the server address once, checks it really is a MAFIA CLAUDE server (/api/health),
 * and then shows it in a WebView with file upload, microphone and downloads wired up.
 */
public class MainActivity extends Activity {
    private static final String PREFS = "mafia_claude";
    private static final String KEY_SERVER = "server_url";
    private static final int REQ_FILE = 41;
    private static final int REQ_MIC = 42;

    private static final int BG = Color.parseColor("#0e0718");
    private static final int CARD = Color.parseColor("#1a0f2b");
    private static final int GOLD = Color.parseColor("#e6b84a");
    private static final int TEXT = Color.parseColor("#f1eaff");
    private static final int MUTED = Color.parseColor("#b9a8d6");

    private FrameLayout root;
    private WebView web;
    private ValueCallback<Uri[]> fileCallback;
    private PermissionRequest pendingPermission;
    private String serverUrl;
    private boolean pageFailed;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        root = new FrameLayout(this);
        root.setBackgroundColor(BG);
        setContentView(root);
        serverUrl = prefs().getString(KEY_SERVER, null);
        if (serverUrl == null) showSetup(null, null);
        else {
            showWeb();
            Uri data = getIntent() != null ? getIntent().getData() : null;
            if (data != null && "mafiaclaude".equals(data.getScheme())) web.loadUrl(serverUrl + "/#/settings/connectors");
        }
    }

    private SharedPreferences prefs() {
        return getSharedPreferences(PREFS, MODE_PRIVATE);
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    // ---------- Setup screen ----------

    private void showSetup(String prefill, String error) {
        destroyWeb();
        root.removeAllViews();

        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER_HORIZONTAL);
        box.setPadding(dp(24), dp(24), dp(24), dp(24));

        TextView title = new TextView(this);
        title.setText("MAFIA CLAUDE");
        title.setTextColor(GOLD);
        title.setTextSize(28);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setLetterSpacing(0.08f);
        title.setGravity(Gravity.CENTER);
        box.addView(title);

        TextView sub = new TextView(this);
        sub.setText("Your Advanced AI Assistant");
        sub.setTextColor(MUTED);
        sub.setGravity(Gravity.CENTER);
        sub.setPadding(0, dp(4), 0, dp(28));
        box.addView(sub);

        TextView label = new TextView(this);
        label.setText("Server address");
        label.setTextColor(TEXT);
        label.setTextSize(15);
        box.addView(label, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        final EditText input = new EditText(this);
        input.setHint("https://your-server.com");
        input.setHintTextColor(Color.parseColor("#6f5f8c"));
        input.setTextColor(TEXT);
        input.setBackgroundColor(CARD);
        input.setPadding(dp(14), dp(12), dp(14), dp(12));
        input.setSingleLine(true);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        input.setImeOptions(EditorInfo.IME_ACTION_GO);
        if (prefill != null) input.setText(prefill);
        LinearLayout.LayoutParams ip = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        ip.topMargin = dp(8);
        box.addView(input, ip);

        final TextView status = new TextView(this);
        status.setTextSize(14);
        status.setPadding(0, dp(10), 0, 0);
        if (error != null) {
            status.setText(error);
            status.setTextColor(Color.parseColor("#ff8a8a"));
        } else {
            status.setText("Enter the address where your MAFIA CLAUDE server runs. The app does not work without it.");
            status.setTextColor(MUTED);
        }
        box.addView(status, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        final ProgressBar spin = new ProgressBar(this);
        spin.setVisibility(View.GONE);
        box.addView(spin);

        final Button go = new Button(this);
        go.setText("Connect");
        go.setTextColor(BG);
        go.setBackgroundColor(GOLD);
        go.setAllCaps(false);
        go.setTextSize(16);
        LinearLayout.LayoutParams bp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(50));
        bp.topMargin = dp(18);
        box.addView(go, bp);

        final Runnable submit = new Runnable() {
            @Override
            public void run() {
                final String url = normalize(input.getText().toString());
                if (url == null) {
                    status.setTextColor(Color.parseColor("#ff8a8a"));
                    status.setText("That does not look like a web address.");
                    return;
                }
                go.setEnabled(false);
                spin.setVisibility(View.VISIBLE);
                status.setTextColor(MUTED);
                status.setText("Checking " + url + " …");
                new Thread(new Runnable() {
                    @Override
                    public void run() {
                        final String problem = checkServer(url);
                        runOnUiThread(new Runnable() {
                            @Override
                            public void run() {
                                go.setEnabled(true);
                                spin.setVisibility(View.GONE);
                                if (problem == null) {
                                    prefs().edit().putString(KEY_SERVER, url).apply();
                                    serverUrl = url;
                                    showWeb();
                                } else {
                                    status.setTextColor(Color.parseColor("#ff8a8a"));
                                    status.setText(problem);
                                }
                            }
                        });
                    }
                }).start();
            }
        };
        go.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) { submit.run(); }
        });
        input.setOnEditorActionListener(new TextView.OnEditorActionListener() {
            @Override
            public boolean onEditorAction(TextView v, int actionId, KeyEvent event) {
                submit.run();
                return true;
            }
        });

        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER);
        root.addView(box, lp);
    }

    static String normalize(String raw) {
        String s = raw == null ? "" : raw.trim();
        if (s.isEmpty()) return null;
        if (!s.startsWith("http://") && !s.startsWith("https://")) s = "https://" + s;
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        try {
            URL u = new URL(s);
            if (u.getHost() == null || u.getHost().isEmpty()) return null;
            return u.getProtocol() + "://" + u.getAuthority();
        } catch (Exception e) {
            return null;
        }
    }

    /** Returns null when the server answers /api/health like MAFIA CLAUDE does, else a readable problem. */
    private String checkServer(String base) {
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(base + "/api/health").openConnection();
            c.setConnectTimeout(10000);
            c.setReadTimeout(10000);
            int code = c.getResponseCode();
            if (code != 200) return "Server answered HTTP " + code + ". Is MAFIA CLAUDE running at this address?";
            InputStream in = c.getInputStream();
            byte[] buf = new byte[2048];
            int n = in.read(buf);
            String body = n > 0 ? new String(buf, 0, n, "UTF-8") : "";
            if (!body.contains("MAFIA CLAUDE")) return "This address is not a MAFIA CLAUDE server.";
            if (body.contains("\"ok\":false")) return "The server is up but its database is down.";
            return null;
        } catch (javax.net.ssl.SSLException e) {
            return "Secure connection failed (" + e.getMessage() + "). Check the https certificate.";
        } catch (Exception e) {
            return "Could not reach the server: " + e.getMessage();
        } finally {
            if (c != null) c.disconnect();
        }
    }

    // ---------- WebView ----------

    private void showWeb() {
        destroyWeb();
        root.removeAllViews();
        pageFailed = false;

        web = new WebView(this);
        web.setBackgroundColor(BG);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(true);
        s.setSupportMultipleWindows(false);
        s.setUserAgentString(s.getUserAgentString() + " MafiaClaudeAndroid/0.2.0");

        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);

        web.setWebViewClient(new WebViewClient() {
            // On API 24+ the default request-based overload forwards here, so one override covers all versions.
            @Override
            @SuppressWarnings("deprecation")
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return handleUrl(Uri.parse(url));
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) showOffline(String.valueOf(error.getDescription()));
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                CookieManager.getInstance().flush();
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = callback;
                Intent pick = new Intent(Intent.ACTION_GET_CONTENT);
                pick.addCategory(Intent.CATEGORY_OPENABLE);
                pick.setType("*/*");
                if (params != null && params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) {
                    pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                }
                try {
                    startActivityForResult(Intent.createChooser(pick, "Choose file"), REQ_FILE);
                } catch (ActivityNotFoundException e) {
                    fileCallback = null;
                    Toast.makeText(MainActivity.this, "No file picker found", Toast.LENGTH_SHORT).show();
                    return false;
                }
                return true;
            }

            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                runOnUiThread(new Runnable() {
                    @Override
                    public void run() { handleWebPermission(request); }
                });
            }
        });

        web.setDownloadListener(new android.webkit.DownloadListener() {
            @Override
            public void onDownloadStart(String url, String userAgent, String contentDisposition, String mimeType, long contentLength) {
                startDownload(url, userAgent, contentDisposition, mimeType);
            }
        });

        root.addView(web, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        web.loadUrl(serverUrl + "/");
    }

    /** Links to the user's own server stay in the app; everything else opens in the browser. */
    private boolean handleUrl(Uri uri) {
        String scheme = uri.getScheme() == null ? "" : uri.getScheme();
        Uri base = Uri.parse(serverUrl);
        boolean same = (scheme.equals("http") || scheme.equals("https"))
                && base.getHost() != null && base.getHost().equalsIgnoreCase(uri.getHost())
                && base.getPort() == uri.getPort();
        if (same) return false;
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri));
        } catch (ActivityNotFoundException e) {
            Toast.makeText(this, "No app can open this link", Toast.LENGTH_SHORT).show();
        }
        return true;
    }

    private void handleWebPermission(PermissionRequest request) {
        boolean wantsMic = false;
        for (String r : request.getResources()) {
            if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(r)) wantsMic = true;
        }
        Uri origin = request.getOrigin();
        Uri base = Uri.parse(serverUrl);
        if (!wantsMic || origin == null || base.getHost() == null || !base.getHost().equalsIgnoreCase(origin.getHost())) {
            request.deny();
            return;
        }
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
        } else {
            pendingPermission = request;
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQ_MIC);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        if (requestCode == REQ_MIC && pendingPermission != null) {
            if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) {
                pendingPermission.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
            } else {
                pendingPermission.deny();
                Toast.makeText(this, "Microphone permission denied", Toast.LENGTH_SHORT).show();
            }
            pendingPermission = null;
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_FILE) {
            if (fileCallback == null) return;
            Uri[] result = null;
            if (resultCode == RESULT_OK && data != null) {
                if (data.getClipData() != null) {
                    int n = data.getClipData().getItemCount();
                    result = new Uri[n];
                    for (int i = 0; i < n; i++) result[i] = data.getClipData().getItemAt(i).getUri();
                } else if (data.getData() != null) {
                    result = new Uri[]{data.getData()};
                }
            }
            fileCallback.onReceiveValue(result);
            fileCallback = null;
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    private void startDownload(String url, String userAgent, String contentDisposition, String mimeType) {
        try {
            String name = URLUtil.guessFileName(url, contentDisposition, mimeType);
            DownloadManager.Request req = new DownloadManager.Request(Uri.parse(url));
            String cookies = CookieManager.getInstance().getCookie(url);
            if (cookies != null) req.addRequestHeader("Cookie", cookies);
            req.addRequestHeader("User-Agent", userAgent);
            req.setMimeType(mimeType);
            req.setTitle(name);
            req.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name);
            DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
            dm.enqueue(req);
            Toast.makeText(this, "Downloading " + name, Toast.LENGTH_SHORT).show();
        } catch (Exception e) {
            Toast.makeText(this, "Download failed: " + e.getMessage(), Toast.LENGTH_LONG).show();
        }
    }

    private void showOffline(String reason) {
        if (pageFailed) return;
        pageFailed = true;
        destroyWeb();
        root.removeAllViews();

        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        box.setPadding(dp(24), dp(24), dp(24), dp(24));

        TextView t = new TextView(this);
        t.setText("Can't reach your MAFIA CLAUDE server");
        t.setTextColor(TEXT);
        t.setTextSize(18);
        t.setGravity(Gravity.CENTER);
        box.addView(t);

        TextView d = new TextView(this);
        d.setText(serverUrl + "\n" + reason);
        d.setTextColor(MUTED);
        d.setGravity(Gravity.CENTER);
        d.setPadding(0, dp(8), 0, dp(20));
        box.addView(d);

        Button retry = new Button(this);
        retry.setText("Try again");
        retry.setAllCaps(false);
        retry.setTextColor(BG);
        retry.setBackgroundColor(GOLD);
        retry.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) { showWeb(); }
        });
        box.addView(retry, new LinearLayout.LayoutParams(dp(220), dp(48)));

        Button change = new Button(this);
        change.setText("Change server");
        change.setAllCaps(false);
        change.setTextColor(GOLD);
        change.setBackgroundColor(CARD);
        change.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) { showSetup(serverUrl, null); }
        });
        LinearLayout.LayoutParams cp = new LinearLayout.LayoutParams(dp(220), dp(48));
        cp.topMargin = dp(10);
        box.addView(change, cp);

        root.addView(box, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    @Override
    public void onBackPressed() {
        if (web != null && web.canGoBack()) {
            web.goBack();
            return;
        }
        if (web != null) {
            new AlertDialog.Builder(this)
                    .setTitle("MAFIA CLAUDE")
                    .setMessage("Server: " + serverUrl)
                    .setPositiveButton("Exit", new android.content.DialogInterface.OnClickListener() {
                        @Override
                        public void onClick(android.content.DialogInterface dlg, int w) { finish(); }
                    })
                    .setNeutralButton("Change server", new android.content.DialogInterface.OnClickListener() {
                        @Override
                        public void onClick(android.content.DialogInterface dlg, int w) { showSetup(serverUrl, null); }
                    })
                    .setNegativeButton("Stay", null)
                    .show();
            return;
        }
        super.onBackPressed();
    }

    private void destroyWeb() {
        if (web != null) {
            root.removeView(web);
            web.stopLoading();
            web.destroy();
            web = null;
        }
    }

    /** Back from a connector sign-in in the browser: open Connectors, which finishes the sign-in. */
    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        Uri data = intent.getData();
        if (data != null && "mafiaclaude".equals(data.getScheme()) && serverUrl != null) {
            if (web == null) showWeb();
            web.loadUrl(serverUrl + "/#/settings/connectors");
        }
    }

    @Override
    protected void onPause() {
        super.onPause();
        CookieManager.getInstance().flush();
        if (web != null) web.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (web != null) web.onResume();
    }

    @Override
    protected void onDestroy() {
        destroyWeb();
        super.onDestroy();
    }
}
