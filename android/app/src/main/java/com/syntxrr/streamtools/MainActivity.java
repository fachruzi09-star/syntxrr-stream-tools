package com.syntxrr.streamtools;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        try {
            NativeCrashBreadcrumb.install(getApplicationContext());
        } catch (Throwable ignored) { }
        registerPlugin(FloatingCompanionPlugin.class);
        registerPlugin(NativeAudioPlugin.class);
        registerPlugin(NativeStreamingPlugin.class);
        registerPlugin(StudioOrientationPlugin.class);
        registerPlugin(StreamDeckPlugin.class);
        super.onCreate(savedInstanceState);

        // Allow background / programmatic audio playback without requiring touch gesture on document
        if (getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().getSettings().setMediaPlaybackRequiresUserGesture(false);
        }
    }

    @Override
    public void onPause() {
        super.onPause();
        // If CompanionService is active in foreground (e.g. streaming over TikTok LIVE),
        // keep WebView timers running so native bridge callbacks and background music processing continue.
        if (CompanionService.isRunning() && getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().resumeTimers();
        }
    }
}

