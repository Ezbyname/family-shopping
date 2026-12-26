package com.ezbyname.familyshopping;

import android.os.Bundle;
import android.os.SystemClock;
import android.webkit.WebView;
import androidx.activity.OnBackPressedCallback;
import androidx.core.splashscreen.SplashScreen;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.WebViewListener;
import java.io.IOException;
import java.io.InputStream;
import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;

public class MainActivity extends BridgeActivity {

    /** The splash never hides a slow or failed load for longer than this. */
    private static final long SPLASH_MAX_MS = 5000;

    private volatile boolean pageVisible = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        SplashScreen splash = SplashScreen.installSplashScreen(this);
        long started = SystemClock.uptimeMillis();
        splash.setKeepOnScreenCondition(() -> !pageVisible && SystemClock.uptimeMillis() - started < SPLASH_MAX_MS);

        bridgeBuilder.addWebViewListener(
            new WebViewListener() {
                @Override
                public void onPageCommitVisible(WebView view, String url) {
                    pageVisible = true;
                }

                @Override
                public void onReceivedError(WebView view) {
                    pageVisible = true;
                }
            }
        );
        super.onCreate(savedInstanceState);
        if (getBridge() != null) getBridge().getWebView().setWebChromeClient(new SafeWebChromeClient(getBridge()));

        String backScript = readRaw(R.raw.back_button);
        getOnBackPressedDispatcher()
            .addCallback(
                this,
                new OnBackPressedCallback(true) {
                    @Override
                    public void handleOnBackPressed() {
                        WebView web = getBridge() == null ? null : getBridge().getWebView();
                        if (web == null) {
                            moveTaskToBack(true);
                            return;
                        }
                        web.evaluateJavascript(
                            backScript,
                            (result) -> {
                                if (!"\"handled\"".equals(result)) moveTaskToBack(true);
                            }
                        );
                    }
                }
            );
    }

    private String readRaw(int id) {
        try (InputStream in = getResources().openRawResource(id); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[4096];
            for (int n; (n = in.read(buffer)) > 0; ) out.write(buffer, 0, n);
            return out.toString(StandardCharsets.UTF_8.name());
        } catch (IOException e) {
            return "'exit'";
        }
    }
}
