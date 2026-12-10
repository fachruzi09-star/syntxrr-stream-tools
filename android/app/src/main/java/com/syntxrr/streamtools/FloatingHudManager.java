package com.syntxrr.streamtools;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.graphics.PorterDuff;
import android.graphics.Rect;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import android.text.TextUtils;
import android.util.DisplayMetrics;
import android.util.Log;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.LayoutInflater;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.view.WindowMetrics;
import android.view.animation.DecelerateInterpolator;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.SeekBar;
import android.widget.TextView;

import androidx.annotation.DrawableRes;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.LinkedHashSet;
import java.util.LinkedList;
import java.util.Locale;

/**
 * FloatingHudManager
 *
 * Native WindowManager controller for the SYNTXRR STREAM Floating HUD.
 *
 * Architecture:
 * - Single TYPE_APPLICATION_OVERLAY window with FLAG_NOT_FOCUSABLE.
 * - Root horizontal LinearLayout dynamically orders [bubble][content] or [content][bubble]
 *   according to nearest screen edge so Quick Launcher & Panels expand safely into viewport.
 * - Bubble is the master toggle + live health indicator + unread badge.
 * - Quick Launcher leads with LIVE Overview + enabled tool panels (Chat, Soundboard, Music, Mixer).
 * - Preserves WebView suspension resilience, Mode B native state sync, and slider drag safety.
 */
public class FloatingHudManager {

    private static final String TAG = "FloatingHudManager";

    /** Minimum px threshold; scaled by density in clickThresholdPx(). */
    private static final int CLICK_THRESHOLD_PX = 14;
    private static final long PENDING_CHAT_TAB_TTL_MS = 4000L;
    private static final long MUSIC_PENDING_TIMEOUT_MS = 4000L;

    private static final int PANEL_WIDTH_PORTRAIT_DP = 264;
    private static final int PANEL_WIDTH_LANDSCAPE_DP = 288;
    private static final int LAUNCHER_WIDTH_DP = 216;
    private static final int GAP_DP = 8;
    private static final int PANEL_PADDING_DP = 10;
    private static final int BUBBLE_MIN_DP = 40;
    private static final int BUBBLE_MAX_DP = 64;

    private static final String[] PANEL_IDS = {"overview", "chat", "soundboard", "music", "mixer"};
    private static final String[] PANEL_SHORT_LABELS = {"LIVE", "Chat", "Sound", "Music", "Mix"};
    private static final String[] PANEL_LABELS = {"LIVE Overview", "Live Chat", "Soundboard", "Music & Request", "Audio Mixer"};
    private static final String[] CONFIGURABLE_PANEL_IDS = {"chat", "soundboard", "music", "mixer"};

    private static final int C_SURFACE = 0xF5111827;
    private static final int C_SURFACE_CARD = 0xFF1E293B;
    private static final int C_SURFACE_SOFT = 0x1AFFFFFF;
    private static final int C_BORDER = 0x6638BDF8;
    private static final int C_BORDER_SUBTLE = 0x3394A3B8;
    private static final int C_TEXT = 0xFFF8FAFC;
    private static final int C_TEXT_DIM = 0xFF94A3B8;
    private static final int C_ACCENT = 0xFF38BDF8;
    private static final int C_ACCENT_BLUE = 0xFF2563EB;
    private static final int C_OK = 0xFF22C55E;
    private static final int C_WARN = 0xFFF59E0B;
    private static final int C_OFF = 0xFF64748B;
    private static final int C_ERR = 0xFFEF4444;

    private final Context mContext;

    @Nullable
    private WindowManager mWindowManager;
    @Nullable
    private LinearLayout mRoot;
    @Nullable
    private FrameLayout mBubble;
    @Nullable
    private View mBubbleStateDot;
    @Nullable
    private TextView mBubbleUnreadBadge;
    @Nullable
    private LinearLayout mContent;
    @Nullable
    private LinearLayout mToolbar;
    @Nullable
    private LinearLayout mPanelContainer;
    @Nullable
    private WindowManager.LayoutParams mParams;

    private boolean mIsAttached = false;
    private boolean mWantedVisible = false;

    private int mSizePx = 0;
    private int mOpacityPercent = 100;
    private boolean mAlignLeft = false;
    private boolean mAppliedLeftOrder = true;
    private boolean mToolbarVisible = false;
    private boolean mIncludeOverview = true;

    private final Handler mMainHandler = new Handler(Looper.getMainLooper());

    @Nullable
    private String mActivePanel = null;
    @Nullable
    private String mLastModelJson = null;
    @Nullable
    private String mPendingChatTab = null;
    private long mPendingChatTabAtMs = 0L;
    @Nullable
    private String mLastRenderedPanelId = null;
    @Nullable
    private String mLastRenderedModelJson = null;
    private boolean mLastRenderedStale = false;

    // In-place references for active Mixer panel
    @Nullable
    private GradientDrawable mMixerStatusDotDrawable = null;
    @Nullable
    private TextView mMixerStatusText = null;
    @Nullable
    private TextView mMixerMeterValueView = null;
    @Nullable
    private ProgressBar mMixerMeterBar = null;
    @Nullable
    private TextView mMixerMuteButton = null;
    @Nullable
    private TextView mMixerReasonView = null;
    private int mMixerLastBarColor = 0;

    // In-place references for active Chat panel
    @Nullable
    private GradientDrawable mChatStatusDotDrawable = null;
    @Nullable
    private TextView mChatStatusText = null;
    @Nullable
    private TextView mChatPauseButton = null;
    @Nullable
    private TextView mChatLatestButton = null;
    private final java.util.LinkedHashMap<String, TextView> mChatTabViews = new java.util.LinkedHashMap<>();
    @Nullable
    private ScrollView mChatScrollView = null;
    @Nullable
    private LinearLayout mChatListContainer = null;
    @Nullable
    private TextView mChatEmptyView = null;
    @Nullable
    private String mChatRenderedActiveTab = null;
    private boolean mChatRefreshPending = false;

    // Launcher live status & tile badges
    @Nullable
    private View mLauncherStatusDot = null;
    @Nullable
    private TextView mLauncherStatusText = null;
    @Nullable
    private TextView mLauncherOverviewSub = null;
    @Nullable
    private TextView mLauncherChatBadge = null;

    private final LinkedHashSet<String> mEnabledPanels =
            new LinkedHashSet<>(java.util.Arrays.asList(CONFIGURABLE_PANEL_IDS));
    private final java.util.LinkedHashMap<String, View> mToolbarTileViews =
            new java.util.LinkedHashMap<>();
    private final Runnable mMusicPendingTimeoutRunnable = this::handleMusicPendingTimeout;

    private static final int NATIVE_CHAT_BUFFER_LIMIT = 60;
    private static final int NATIVE_DEDUP_LIMIT = 256;

    private static final class NativeChatEntry {
        @NonNull final String tab;
        @NonNull final String username;
        @NonNull final String detail;
        @NonNull final String trailing;

        NativeChatEntry(
                @NonNull String tab,
                @NonNull String username,
                @NonNull String detail,
                @NonNull String trailing) {
            this.tab = tab;
            this.username = username;
            this.detail = detail;
            this.trailing = trailing;
        }
    }

    // Authoritative native mic monitor state for Mixer panel
    private boolean mNativeMicHasState = false;
    private boolean mNativeMicAvailable = false;
    private boolean mNativeMicMuted = false;
    private int mNativeMicLevel = 0;
    @NonNull
    private String mNativeMicStatusText = "Monitor dijeda";
    @NonNull
    private String mNativeMicStatusTone = "off";
    @Nullable
    private String mNativeMicReason = null;

    // Authoritative native TikTok LIVE event buffer & state (RAM only, max 60)
    private final LinkedList<NativeChatEntry> mNativeChatEvents = new LinkedList<>();
    private final LinkedList<NativeChatEntry> mNativePausedSnapshot = new LinkedList<>();
    private final LinkedHashSet<String> mNativeDedupKeys = new LinkedHashSet<>();
    private final SimpleDateFormat mNativeTimeFormat =
            new SimpleDateFormat("HH:mm", Locale.getDefault());
    private boolean mNativeTikTokHasState = false;
    private boolean mNativeTikTokActive = false;
    @NonNull
    private String mNativeTikTokState = "disconnected";
    @NonNull
    private String mNativeTikTokTransport = "direct";
    @NonNull
    private String mNativeTikTokRoomStatus = "unknown";
    @NonNull
    private String mNativeTikTokUsername = "";
    private long mNativeTikTokViewerCount = 0L;
    private long mNativeTikTokTotalLikes = 0L;
    @NonNull
    private String mNativeTikTokErrorMessage = "";
    @NonNull
    private String mNativeTikTokStatusText = "Belum terhubung";
    @NonNull
    private String mNativeTikTokStatusTone = "off";
    @NonNull
    private String mNativeChatActiveTab = "chat";
    private boolean mNativeChatPaused = false;
    private int mNativePausedUnread = 0;
    private int mNativeUnreadCount = 0;
    @Nullable
    private String mNativeLastActivitySummary = null;

    // Authoritative native Mode B encoder state
    private boolean mNativeModeBHasState = false;
    private boolean mNativeModeBActive = false;
    @NonNull
    private String mNativeModeBStatus = "idle";
    @NonNull
    private String mNativeModeBMessage = "";
    private long mNativeModeBBitrateKbps = 0L;
    private int mNativeModeBOutputWidth = 0;
    private int mNativeModeBOutputHeight = 0;
    private int mNativeModeBOutputFps = 0;
    @NonNull
    private String mNativeModeBActiveAudioRoute = "mix";
    private boolean mNativeModeBAudioFallbackActive = false;
    private boolean mNativeModeBMicMuted = false;
    private int mNativeModeBMicGain = 100;
    private boolean mNativeModeBMicControlSupported = true;

    // Last known audio levels for native overview summary
    private int mLastMusicVolumePct = 85;
    private boolean mLastMusicMuted = false;
    private int mLastSfxVolumePct = 85;
    private int mLastTtsVolumePct = 90;

    /** Absolute screen position of bubble (not window). */
    private int mBubbleScreenX = -1;
    private int mBubbleScreenY = -1;

    private int mScreenW = 0;
    private int mScreenH = 0;
    private int mTopInsetPx = 0;
    private int mBottomInsetPx = 0;
    private int mLeftInsetPx = 0;
    private int mRightInsetPx = 0;

    private boolean mBindingModel = false;
    private boolean mIsTrackingSlider = false;
    private boolean mDeferredRenderAfterDrag = false;
    private boolean mDeferredRenderStale = false;
    private boolean mScreenReceiverRegistered = false;

    // Drag tracking
    private boolean mHasDragged = false;
    private float mDownRawX;
    private float mDownRawY;
    private int mDownBubbleX;
    private int mDownBubbleY;

    public interface OnHudClickListener {
        void onHudClick();
    }

    public interface OnHudActionListener {
        void onHudCommand(@NonNull String action, @Nullable String id, int value);

        void onHudPanelChanged(@Nullable String panel);
    }

    @Nullable
    private OnHudClickListener mClickListener;
    @Nullable
    private OnHudActionListener mActionListener;

    private final BroadcastReceiver mScreenReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            String action = intent != null ? intent.getAction() : null;
            if (Intent.ACTION_SCREEN_OFF.equals(action)) {
                handleScreenOff();
            } else if (Intent.ACTION_SCREEN_ON.equals(action)) {
                handleScreenOn();
            }
        }
    };

    public FloatingHudManager(@NonNull Context context) {
        this.mContext = context.getApplicationContext();
        this.mWindowManager = (WindowManager) mContext.getSystemService(Context.WINDOW_SERVICE);
        initDefaultPanelModels();
    }

    private void initDefaultPanelModels() {
        try {
            // Default LIVE Overview
            updateNativeOverviewModelLocked();

            // Default Soundboard
            JSONObject sb = new JSONObject();
            sb.put("panel", "soundboard");
            sb.put("title", "Soundboard");
            sb.put("subtitle", "Pad efek instan siap pakai");
            JSONObject sbStatus = new JSONObject();
            sbStatus.put("text", "Siap");
            sbStatus.put("tone", "ok");
            sb.put("status", sbStatus);
            JSONObject grid = new JSONObject();
            grid.put("columns", 3);
            JSONArray items = new JSONArray();
            String[] ids = {"sb_1", "sb_2", "sb_3", "sb_4", "sb_5", "sb_6"};
            String[] labels = {"Airhorn", "Level Up", "Cheer", "Tada", "Bell", "Game Over"};
            for (int i = 0; i < ids.length; i++) {
                JSONObject it = new JSONObject();
                it.put("id", ids[i]);
                it.put("label", labels[i]);
                it.put("action", "soundboard.play");
                it.put("active", false);
                items.put(it);
            }
            grid.put("items", items);
            sb.put("grid", grid);
            mPanelModels.put("soundboard", sb.toString());

            // Default Music Player
            JSONObject music = new JSONObject();
            music.put("panel", "music");
            music.put("title", "Music & Request");
            music.put("subtitle", "Antrean kosong");
            JSONObject mStatus = new JSONObject();
            mStatus.put("text", "Tidak ada lagu");
            mStatus.put("tone", "off");
            music.put("status", mStatus);
            JSONArray buttons = new JSONArray();
            JSONObject bPlay = new JSONObject();
            bPlay.put("id", "play");
            bPlay.put("label", "Play");
            bPlay.put("action", "music.toggle");
            bPlay.put("active", false);
            buttons.put(bPlay);
            JSONObject bNext = new JSONObject();
            bNext.put("id", "next");
            bNext.put("label", "Next");
            bNext.put("action", "music.next");
            bNext.put("active", false);
            buttons.put(bNext);
            JSONObject bMute = new JSONObject();
            bMute.put("id", "mute");
            bMute.put("label", "Mute");
            bMute.put("action", "music.mute");
            bMute.put("active", false);
            buttons.put(bMute);
            JSONObject bPrev = new JSONObject();
            bPrev.put("id", "prev");
            bPrev.put("label", "Prev");
            bPrev.put("action", "music.prev");
            bPrev.put("active", false);
            buttons.put(bPrev);
            music.put("buttons", buttons);
            JSONArray sliders = new JSONArray();
            JSONObject sVol = new JSONObject();
            sVol.put("id", "music_vol");
            sVol.put("label", "Volume Musik");
            sVol.put("value", 85);
            sVol.put("max", 100);
            sVol.put("action", "music.volume");
            sliders.put(sVol);
            music.put("sliders", sliders);
            JSONArray rows = new JSONArray();
            JSONObject r1 = new JSONObject();
            r1.put("label", "Tidak ada lagu aktif");
            r1.put("sub", "Ketik !play <judul> di chat atau pilih dari Music");
            r1.put("trailing", "");
            rows.put(r1);
            music.put("rows", rows);
            mPanelModels.put("music", music.toString());

            // Default Mixer
            JSONObject mixer = new JSONObject();
            mixer.put("panel", "mixer");
            mixer.put("title", "Audio Mixer");
            mixer.put("subtitle", "Mode A · Level lokal & monitor mic");
            JSONObject mixStatus = new JSONObject();
            mixStatus.put("text", "Monitor dijeda");
            mixStatus.put("tone", "off");
            mixer.put("status", mixStatus);
            JSONArray mixButtons = new JSONArray();
            JSONObject mixMuteBtn = new JSONObject();
            mixMuteBtn.put("id", "mic_mute");
            mixMuteBtn.put("label", "Mute monitor");
            mixMuteBtn.put("action", "mic.mute");
            mixMuteBtn.put("active", false);
            mixButtons.put(mixMuteBtn);
            mixer.put("buttons", mixButtons);
            JSONObject meter = new JSONObject();
            meter.put("label", "Level monitor mic");
            meter.put("value", 0);
            meter.put("muted", false);
            meter.put("available", false);
            mixer.put("meter", meter);
            JSONArray mixSliders = new JSONArray();
            JSONObject sl1 = new JSONObject();
            sl1.put("id", "music");
            sl1.put("label", "Musik");
            sl1.put("value", 85);
            sl1.put("max", 100);
            sl1.put("action", "mixer.music");
            mixSliders.put(sl1);
            JSONObject sl2 = new JSONObject();
            sl2.put("id", "sfx");
            sl2.put("label", "Soundboard");
            sl2.put("value", 85);
            sl2.put("max", 100);
            sl2.put("action", "mixer.sfx");
            mixSliders.put(sl2);
            JSONObject sl3 = new JSONObject();
            sl3.put("id", "tts");
            sl3.put("label", "TTS Donasi");
            sl3.put("value", 90);
            sl3.put("max", 100);
            sl3.put("action", "mixer.tts");
            mixSliders.put(sl3);
            mixer.put("sliders", mixSliders);
            mPanelModels.put("mixer", mixer.toString());

            // Default Live Chat
            updateNativeChatModelLocked();
        } catch (Exception e) {
            Log.w(TAG, "Gagal menginisialisasi default model: " + e.getMessage());
        }
    }

    public void setOnHudClickListener(@Nullable OnHudClickListener listener) {
        this.mClickListener = listener;
    }

    public void setOnHudActionListener(@Nullable OnHudActionListener listener) {
        this.mActionListener = listener;
    }

    @Nullable
    public synchronized String getActivePanel() {
        return mActivePanel;
    }

    // =========================================================================
    // SHOW / UPDATE / HIDE
    // =========================================================================

    public synchronized boolean showHud() {
        return showHud(56, 100, false);
    }

    public synchronized boolean showHud(int sizeDp, int opacityPercent, boolean alignLeft) {
        mWantedVisible = true;

        if (mIsAttached && mRoot != null) {
            updateHudAppearance(sizeDp, opacityPercent, alignLeft);
            return true;
        }

        if (mRoot != null && mParams != null) {
            boolean prevAlignLeft = mAlignLeft;
            updateBubbleGeometry(sizeDp, opacityPercent, alignLeft);
            if (alignLeft != prevAlignLeft) {
                mBubbleScreenX = alignLeft
                        ? Math.max(mLeftInsetPx, dp(16))
                        : Math.max(mLeftInsetPx, mScreenW - mRightInsetPx - mSizePx - dp(16));
                applySideOrder();
            }
            if (reattachWindow()) {
                updateBubbleVisualStateLocked();
                layoutWindow(true);
                return true;
            }
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(mContext)) {
            Log.w(TAG, "Tidak dapat menampilkan HUD: izin SYSTEM_ALERT_WINDOW belum aktif.");
            return false;
        }

        if (mWindowManager == null) {
            mWindowManager = (WindowManager) mContext.getSystemService(Context.WINDOW_SERVICE);
        }
        if (mWindowManager == null) {
            Log.e(TAG, "WindowManager tidak tersedia.");
            return false;
        }

        try {
            refreshBounds();

            LayoutInflater inflater = LayoutInflater.from(mContext);
            mRoot = (LinearLayout) inflater.inflate(R.layout.floating_companion_hud, null);
            mBubble = mRoot.findViewById(R.id.floating_hud_bubble);
            mBubbleStateDot = mRoot.findViewById(R.id.floating_hud_state_dot);
            mBubbleUnreadBadge = mRoot.findViewById(R.id.floating_hud_unread_badge);
            mContent = mRoot.findViewById(R.id.floating_hud_content);

            updateBubbleGeometry(sizeDp, opacityPercent, alignLeft);

            mActivePanel = null;
            mToolbarVisible = false;
            clearMixerViewRefs();
            clearChatViewRefs();
            mNativeMicHasState = false;
            buildContent();

            mAppliedLeftOrder = !mAlignLeft;
            applySideOrder();
            updateContentWidth();
            if (mContent != null) {
                mContent.setVisibility(View.GONE);
            }

            int windowType = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                    ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                    : WindowManager.LayoutParams.TYPE_PHONE;

            mParams = new WindowManager.LayoutParams(
                    WindowManager.LayoutParams.WRAP_CONTENT,
                    WindowManager.LayoutParams.WRAP_CONTENT,
                    windowType,
                    WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
                    PixelFormat.TRANSLUCENT
            );
            mParams.gravity = Gravity.TOP | Gravity.START;

            mBubbleScreenX = mAlignLeft
                    ? Math.max(mLeftInsetPx, dp(16))
                    : Math.max(mLeftInsetPx, mScreenW - mRightInsetPx - mSizePx - dp(16));
            mBubbleScreenY = Math.max(mTopInsetPx, dp(120));
            mParams.x = mBubbleScreenX;
            mParams.y = mBubbleScreenY;

            setupBubbleTouch();

            mWindowManager.addView(mRoot, mParams);
            mIsAttached = true;
            registerScreenReceiver();
            updateBubbleVisualStateLocked();

            layoutWindow(true);
            mRoot.post(this::clampAfterContentChange);
            Log.i(TAG, "Floating HUD terpasang (size=" + mSizePx + "px, left=" + mAlignLeft + ").");
            return true;
        } catch (IllegalArgumentException e) {
            Log.e(TAG, "Gagal menambahkan HUD ke WindowManager: " + e.getMessage(), e);
            mRoot = null;
            mIsAttached = false;
            return false;
        } catch (Exception e) {
            Log.e(TAG, "Kesalahan tak terduga saat menampilkan HUD: " + e.getMessage(), e);
            mRoot = null;
            mIsAttached = false;
            return false;
        }
    }

    public synchronized boolean updateHudAppearance(int sizeDp, int opacityPercent, boolean alignLeft) {
        if (!mIsAttached || mRoot == null || mParams == null || mWindowManager == null) {
            return false;
        }

        boolean prevAlignLeft = mAlignLeft;
        updateBubbleGeometry(sizeDp, opacityPercent, alignLeft);

        if (alignLeft != prevAlignLeft) {
            refreshBounds();
            mBubbleScreenX = alignLeft
                    ? Math.max(mLeftInsetPx, dp(16))
                    : Math.max(mLeftInsetPx, mScreenW - mRightInsetPx - mSizePx - dp(16));
            applySideOrder();
        }

        updateBubbleVisualStateLocked();
        layoutWindow(true);
        mRoot.post(this::clampAfterContentChange);
        return true;
    }

    public synchronized boolean hideHud() {
        mWantedVisible = false;
        collapseContent();
        removeWindowOnly();
        return true;
    }

    public synchronized boolean isHudVisible() {
        return mIsAttached && mRoot != null;
    }

    /** Cache model per panel agar overlay dapat digambar tanpa WebView aktif. */
    private final java.util.HashMap<String, String> mPanelModels = new java.util.HashMap<>();

    public synchronized boolean pushPanelModel(@Nullable String json) {
        if (json == null || json.isEmpty()) {
            return false;
        }

        String singlePanel = "";
        try {
            JSONObject root = new JSONObject(json);
            JSONObject panels = root.optJSONObject("panels");
            if (panels != null) {
                java.util.Iterator<String> keys = panels.keys();
                while (keys.hasNext()) {
                    String key = keys.next();
                    JSONObject model = panels.optJSONObject(key);
                    if (model != null) {
                        processIncomingPanelModelLocked(key, model);
                        mPanelModels.put(key, model.toString());
                    }
                }
                if (mActivePanel != null && mPanelModels.containsKey(mActivePanel)) {
                    mLastModelJson = mPanelModels.get(mActivePanel);
                }
                updateBubbleVisualStateLocked();
                updateLauncherMetaLocked();
                renderLastKnownModel(false);
                return true;
            }
            singlePanel = root.optString("panel", "");
            if (!singlePanel.isEmpty()) {
                processIncomingPanelModelLocked(singlePanel, root);
            }
            String storedJson = root.toString();
            if (!singlePanel.isEmpty()) {
                mPanelModels.put(singlePanel, storedJson);
            }
            if (mActivePanel != null && mActivePanel.equals(singlePanel)) {
                mLastModelJson = storedJson;
            }
            updateBubbleVisualStateLocked();
            updateLauncherMetaLocked();
        } catch (JSONException e) {
            Log.w(TAG, "Model HUD tidak valid: " + e.getMessage());
            return false;
        }

        if (!mIsAttached || mRoot == null || mPanelContainer == null) {
            return false;
        }

        if (mActivePanel != null && mActivePanel.equals(singlePanel)) {
            renderLastKnownModel(false);
        }
        return true;
    }

    private void processIncomingPanelModelLocked(@NonNull String panelKey, @NonNull JSONObject model)
            throws JSONException {
        if ("chat".equals(panelKey)) {
            if (model.has("paused")) {
                mNativeChatPaused = model.optBoolean("paused", false);
            }
            if (model.has("unreadCount")) {
                mNativeUnreadCount = Math.max(0, model.optInt("unreadCount", 0));
            }
            applyPendingChatTabIfNeeded(model);
            syncNativeActiveTabFromModelLocked(model);
            if (mNativeTikTokHasState && (mNativeTikTokActive || !mNativeChatEvents.isEmpty())) {
                canonicalizeChatModelWithNativeLocked(model);
            }
        } else if ("mixer".equals(panelKey)) {
            if (mNativeModeBActive) {
                canonicalizeMixerModelForModeBLocked(model);
            } else if (mNativeMicHasState) {
                canonicalizeMixerModelForNative(model);
            }
        } else if ("overview".equals(panelKey)) {
            if (mNativeModeBHasState && mNativeModeBActive) {
                canonicalizeOverviewModelForModeBLocked(model);
            } else if (mNativeTikTokHasState && (mNativeTikTokActive || !mNativeChatEvents.isEmpty())) {
                canonicalizeOverviewModelForModeALocked(model);
            }
        } else if ("music".equals(panelKey)) {
            cancelMusicPendingTimeoutLocked();
        }
    }

    public synchronized void setSoundboardPlayingState(@Nullable final String soundId, final boolean isPlaying) {
        String sbJson = mPanelModels.get("soundboard");
        if (sbJson == null) return;
        try {
            JSONObject model = new JSONObject(sbJson);
            JSONObject status = model.optJSONObject("status");
            if (status == null) {
                status = new JSONObject();
                model.put("status", status);
            }
            status.put("text", isPlaying ? "Memutar" : "Siap");
            status.put("tone", "ok");
            model.remove("alert");

            JSONObject grid = model.optJSONObject("grid");
            if (grid != null) {
                JSONArray items = grid.optJSONArray("items");
                if (items != null) {
                    for (int i = 0; i < items.length(); i++) {
                        JSONObject item = items.optJSONObject(i);
                        if (item != null) {
                            String id = item.optString("id", "");
                            boolean match = isPlaying && soundId != null
                                    && (id.equalsIgnoreCase(soundId)
                                    || soundId.toLowerCase(Locale.ROOT).contains(id.toLowerCase(Locale.ROOT)));
                            item.put("active", match);
                        }
                    }
                }
            }

            mPanelModels.put("soundboard", model.toString());

            if ("soundboard".equals(mActivePanel)) {
                mLastModelJson = mPanelModels.get("soundboard");
                renderLastKnownModel(false);
            }
        } catch (Exception e) {
            Log.w(TAG, "Gagal memperbarui status Soundboard: " + e.getMessage());
        }
    }

    public synchronized void setSoundboardError(@Nullable final String message) {
        String sbJson = mPanelModels.get("soundboard");
        if (sbJson == null) return;
        try {
            JSONObject model = new JSONObject(sbJson);
            JSONObject status = new JSONObject();
            status.put("text", "Gagal putar");
            status.put("tone", "warn");
            model.put("status", status);
            if (!TextUtils.isEmpty(message)) {
                JSONObject alert = new JSONObject();
                alert.put("text", message);
                alert.put("tone", "warn");
                model.put("alert", alert);
            }
            mPanelModels.put("soundboard", model.toString());
            if ("soundboard".equals(mActivePanel)) {
                mLastModelJson = mPanelModels.get("soundboard");
                renderLastKnownModel(false);
            }
        } catch (Exception ignored) {
        }
    }

    private void scheduleMusicPendingTimeoutLocked() {
        mMainHandler.removeCallbacks(mMusicPendingTimeoutRunnable);
        mMainHandler.postDelayed(mMusicPendingTimeoutRunnable, MUSIC_PENDING_TIMEOUT_MS);
    }

    private void cancelMusicPendingTimeoutLocked() {
        mMainHandler.removeCallbacks(mMusicPendingTimeoutRunnable);
    }

    private synchronized void handleMusicPendingTimeout() {
        String musicJson = mPanelModels.get("music");
        if (musicJson == null) return;
        try {
            JSONObject model = new JSONObject(musicJson);
            JSONObject status = model.optJSONObject("status");
            String statusText = status != null ? status.optString("text", "") : "";
            if (!"Memuat...".equals(statusText) && !"Menjeda...".equals(statusText)) {
                return;
            }
            if (status == null) {
                status = new JSONObject();
                model.put("status", status);
            }
            status.put("text", "Respons aplikasi timeout");
            status.put("tone", "warn");
            JSONArray buttons = model.optJSONArray("buttons");
            if (buttons != null) {
                for (int i = 0; i < buttons.length(); i++) {
                    JSONObject b = buttons.optJSONObject(i);
                    if (b != null && ("play".equals(b.optString("id")) || "music.toggle".equals(b.optString("action")))) {
                        b.put("label", "Play");
                        b.put("active", false);
                    }
                }
            }
            mPanelModels.put("music", model.toString());
            if ("music".equals(mActivePanel)) {
                mLastModelJson = mPanelModels.get("music");
                renderLastKnownModel(false);
            }
        } catch (Exception ignored) {}
    }

    public synchronized void applyNativeMusicSnapshot(@Nullable NativeMusicPlayer.MusicSnapshot snapshot) {
        cancelMusicPendingTimeoutLocked();
        String musicJson = mPanelModels.get("music");
        if (musicJson == null) return;
        try {
            JSONObject model = new JSONObject(musicJson);
            JSONObject status = model.optJSONObject("status");
            if (status == null) {
                status = new JSONObject();
                model.put("status", status);
            }
            boolean hasTrack = snapshot != null && snapshot.trackId != null && snapshot.trackId.length() > 0;
            boolean playing = snapshot != null && snapshot.isPlaying;
            if (!hasTrack) {
                status.put("text", "Tidak ada lagu");
                status.put("tone", "off");
                model.remove("alert");
            } else if (playing) {
                status.put("text", "Memutar");
                status.put("tone", "ok");
                model.remove("alert");
            } else if (snapshot.errorMessage != null && snapshot.errorMessage.length() > 0) {
                status.put("text", "Gagal putar");
                status.put("tone", "warn");
                JSONObject alert = new JSONObject();
                alert.put("text", snapshot.errorMessage);
                alert.put("tone", "warn");
                model.put("alert", alert);
            } else {
                status.put("text", "Dijeda");
                status.put("tone", "warn");
                model.remove("alert");
            }
            JSONArray buttons = model.optJSONArray("buttons");
            if (buttons != null) {
                for (int i = 0; i < buttons.length(); i++) {
                    JSONObject b = buttons.optJSONObject(i);
                    if (b != null && ("play".equals(b.optString("id")) || "music.toggle".equals(b.optString("action")))) {
                        b.put("label", playing ? "Pause" : "Play");
                        b.put("active", playing);
                    }
                }
            }
            mPanelModels.put("music", model.toString());
            if ("music".equals(mActivePanel)) {
                mLastModelJson = mPanelModels.get("music");
                renderLastKnownModel(false);
            }
        } catch (Exception ignored) {}
    }

    public synchronized void toggleMusicState() {
        String musicJson = mPanelModels.get("music");
        if (musicJson == null) return;
        try {
            JSONObject model = new JSONObject(musicJson);
            JSONObject status = model.optJSONObject("status");
            String statusText = status != null ? status.optString("text", "") : "";
            JSONArray rows = model.optJSONArray("rows");
            String firstRowLabel = (rows != null && rows.length() > 0 && rows.optJSONObject(0) != null)
                    ? rows.optJSONObject(0).optString("label", "")
                    : "";
            boolean hasTrack = !("Tidak ada lagu".equalsIgnoreCase(statusText)
                    || "Gagal putar".equalsIgnoreCase(statusText)
                    || "Tidak ada lagu aktif".equalsIgnoreCase(firstRowLabel)
                    || "Antrean Musik".equalsIgnoreCase(firstRowLabel));
            boolean hasQueue = rows != null && rows.length() > 1;
            if (!hasTrack && !hasQueue) {
                return;
            }
            if (status == null) {
                status = new JSONObject();
                model.put("status", status);
            }
            // Do not optimistically claim "Memutar" before actual JS/MediaPlayer confirmation arrives.
            boolean currentlyPlaying = "Memutar".equalsIgnoreCase(statusText);
            status.put("text", currentlyPlaying ? "Menjeda..." : "Memuat...");
            status.put("tone", "warn");
            scheduleMusicPendingTimeoutLocked();

            JSONArray buttons = model.optJSONArray("buttons");
            if (buttons != null) {
                for (int i = 0; i < buttons.length(); i++) {
                    JSONObject b = buttons.optJSONObject(i);
                    if (b != null && ("play".equals(b.optString("id")) || "music.toggle".equals(b.optString("action")))) {
                        b.put("label", currentlyPlaying ? "Pause" : "Play");
                        b.put("active", false);
                    }
                }
            }
            mPanelModels.put("music", model.toString());
            if ("music".equals(mActivePanel)) {
                mLastModelJson = mPanelModels.get("music");
                renderLastKnownModel(false);
            }
        } catch (Exception ignored) {}
    }

    public synchronized void advanceMusicQueue() {
        String musicJson = mPanelModels.get("music");
        if (musicJson == null) return;
        try {
            JSONObject model = new JSONObject(musicJson);
            JSONArray rows = model.optJSONArray("rows");
            boolean hasQueuedNext = rows != null && rows.length() > 1;
            JSONObject status = model.optJSONObject("status");
            if (status != null) {
                if (hasQueuedNext) {
                    status.put("text", "Memuat...");
                    status.put("tone", "warn");
                    scheduleMusicPendingTimeoutLocked();
                } else {
                    status.put("text", "Tidak ada lagu");
                    status.put("tone", "off");
                    cancelMusicPendingTimeoutLocked();
                }
            }
            JSONArray buttons = model.optJSONArray("buttons");
            if (buttons != null) {
                for (int i = 0; i < buttons.length(); i++) {
                    JSONObject b = buttons.optJSONObject(i);
                    if (b != null && ("play".equals(b.optString("id")) || "music.toggle".equals(b.optString("action")))) {
                        b.put("label", "Play");
                        b.put("active", false);
                    }
                }
            }
            mPanelModels.put("music", model.toString());
            if ("music".equals(mActivePanel)) {
                mLastModelJson = mPanelModels.get("music");
                renderLastKnownModel(false);
            }
        } catch (Exception ignored) {}
    }

    public synchronized void toggleMusicMute() {
        String musicJson = mPanelModels.get("music");
        if (musicJson == null) return;
        try {
            JSONObject model = new JSONObject(musicJson);
            JSONArray buttons = model.optJSONArray("buttons");
            if (buttons != null) {
                for (int i = 0; i < buttons.length(); i++) {
                    JSONObject b = buttons.optJSONObject(i);
                    if (b != null && ("mute".equals(b.optString("id")) || "music.mute".equals(b.optString("action")))) {
                        boolean active = b.optBoolean("active", false);
                        boolean nextMuted = !active;
                        b.put("active", nextMuted);
                        b.put("label", nextMuted ? "Unmute" : "Mute");
                        mLastMusicMuted = nextMuted;
                    }
                }
            }
            mPanelModels.put("music", model.toString());
            if ("music".equals(mActivePanel)) {
                mLastModelJson = mPanelModels.get("music");
                renderLastKnownModel(false);
            }
        } catch (Exception ignored) {}
    }

    private void updatePanelSliderValueLocked(
            @NonNull String panelId,
            @NonNull String targetAction,
            int valuePercent) {
        String panelJson = mPanelModels.get(panelId);
        if (panelJson == null) return;
        try {
            JSONObject model = new JSONObject(panelJson);
            JSONArray sliders = model.optJSONArray("sliders");
            boolean changed = false;
            if (sliders != null) {
                for (int i = 0; i < sliders.length(); i++) {
                    JSONObject s = sliders.optJSONObject(i);
                    if (s == null) continue;
                    String id = s.optString("id", "");
                    String action = s.optString("action", "");
                    boolean matchesMusicSlider = "music.volume".equals(targetAction)
                            && ("music_vol".equals(id) || "audioVolume".equals(id));
                    if (targetAction.equals(action) || matchesMusicSlider) {
                        int max = Math.max(1, s.optInt("max", 100));
                        int clamped = Math.max(0, Math.min(max, valuePercent));
                        s.put("value", clamped);
                        changed = true;
                    }
                }
            }
            if (changed) {
                String updated = model.toString();
                mPanelModels.put(panelId, updated);
                if (panelId.equals(mActivePanel)) {
                    mLastModelJson = updated;
                }
            }
        } catch (Exception ignored) {}
    }

    public synchronized void setMusicVolume(int volumePercent) {
        mLastMusicVolumePct = Math.max(0, Math.min(100, volumePercent));
        updatePanelSliderValueLocked("music", "music.volume", mLastMusicVolumePct);
        updatePanelSliderValueLocked("mixer", "mixer.music", mLastMusicVolumePct);
    }

    public synchronized void syncMusicAudioControls(boolean muted, int volumePercent) {
        mLastMusicMuted = muted;
        setMusicVolume(volumePercent);
        String musicJson = mPanelModels.get("music");
        if (musicJson == null) return;
        try {
            JSONObject model = new JSONObject(musicJson);
            JSONArray buttons = model.optJSONArray("buttons");
            boolean changed = false;
            if (buttons != null) {
                for (int i = 0; i < buttons.length(); i++) {
                    JSONObject b = buttons.optJSONObject(i);
                    if (b != null && ("mute".equals(b.optString("id")) || "music.mute".equals(b.optString("action")))) {
                        if (b.optBoolean("active", false) != muted) {
                            b.put("active", muted);
                            b.put("label", muted ? "Unmute" : "Mute");
                            changed = true;
                        }
                    }
                }
            }
            if (changed) {
                String updated = model.toString();
                mPanelModels.put("music", updated);
                if ("music".equals(mActivePanel)) {
                    mLastModelJson = updated;
                }
            }
            if ("music".equals(mActivePanel)) {
                renderLastKnownModel(false);
            }
        } catch (Exception ignored) {}
    }

    public synchronized void setSfxVolume(int volumePercent) {
        mLastSfxVolumePct = Math.max(0, Math.min(100, volumePercent));
        updatePanelSliderValueLocked("soundboard", "soundboard.volume", mLastSfxVolumePct);
        updatePanelSliderValueLocked("mixer", "mixer.sfx", mLastSfxVolumePct);
    }

    public synchronized void setTtsVolume(int volumePercent) {
        mLastTtsVolumePct = Math.max(0, Math.min(100, volumePercent));
        updatePanelSliderValueLocked("soundboard", "tts.volume", mLastTtsVolumePct);
        updatePanelSliderValueLocked("mixer", "mixer.tts", mLastTtsVolumePct);
    }

    public synchronized void setModeBMicGainSlider(int gainPercent) {
        int clamped = Math.max(0, Math.min(200, gainPercent));
        mNativeModeBMicGain = clamped;
        updatePanelSliderValueLocked("mixer", "mixer.micGain", clamped);
    }

    /** Tutup launcher/panel tanpa menyembunyikan bubble. */
    public synchronized void collapseContent() {
        mChatRefreshPending = false;
        mIsTrackingSlider = false;
        mDeferredRenderAfterDrag = false;
        mDeferredRenderStale = false;
        resetRenderedCache();
        clearMixerViewRefs();
        clearChatViewRefs();
        mNativeMicHasState = false;
        if (mContent == null) {
            mActivePanel = null;
            mToolbarVisible = false;
            updateBubbleVisualStateLocked();
            return;
        }
        mActivePanel = null;
        mToolbarVisible = false;
        if (mToolbar != null) {
            mToolbar.setVisibility(View.GONE);
        }
        if (mPanelContainer != null) {
            mPanelContainer.setVisibility(View.GONE);
            mPanelContainer.removeAllViews();
        }
        mContent.setVisibility(View.GONE);
        updateBubbleVisualStateLocked();
        updateContentWidth();
        notifyPanelChanged(null);
        layoutWindow(true);
    }

    // =========================================================================
    // VIEW CONSTRUCTION (QUICK LAUNCHER + PANELS)
    // =========================================================================

    private void buildContent() {
        if (mContent == null) {
            return;
        }
        mContent.removeAllViews();
        mToolbarTileViews.clear();
        mLauncherStatusDot = null;
        mLauncherStatusText = null;
        mLauncherOverviewSub = null;
        mLauncherChatBadge = null;

        // Compact Modern Quick Launcher Card
        mToolbar = new LinearLayout(mContext);
        mToolbar.setOrientation(LinearLayout.VERTICAL);
        mToolbar.setBackground(rounded(dp(16), C_SURFACE, dp(1), C_BORDER));
        mToolbar.setPadding(dp(10), dp(10), dp(10), dp(10));
        mToolbar.setVisibility(View.GONE);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            mToolbar.setElevation(dp(8));
        }

        // Top launcher identity + live indicator
        LinearLayout topBrand = new LinearLayout(mContext);
        topBrand.setOrientation(LinearLayout.HORIZONTAL);
        topBrand.setGravity(Gravity.CENTER_VERTICAL);
        topBrand.setPadding(dp(2), 0, dp(2), dp(8));

        TextView brandTitle = text("SYNTXRR", 10.5f, C_ACCENT, true);
        brandTitle.setSingleLine(true);
        topBrand.addView(brandTitle, new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

        View dot = new View(mContext);
        GradientDrawable dotDrawable = new GradientDrawable();
        dotDrawable.setShape(GradientDrawable.OVAL);
        dotDrawable.setColor(C_OFF);
        dot.setBackground(dotDrawable);
        LinearLayout.LayoutParams dotLp = new LinearLayout.LayoutParams(dp(7), dp(7));
        topBrand.addView(dot, dotLp);
        mLauncherStatusDot = dot;

        TextView statusTxt = text("Standby", 9.5f, C_TEXT_DIM, false);
        statusTxt.setSingleLine(true);
        statusTxt.setEllipsize(TextUtils.TruncateAt.END);
        LinearLayout.LayoutParams stLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        stLp.setMarginStart(dp(5));
        topBrand.addView(statusTxt, stLp);
        mLauncherStatusText = statusTxt;
        mToolbar.addView(topBrand);

        // Featured LIVE Overview hero tile (>= 48dp touch target)
        LinearLayout overviewTile = new LinearLayout(mContext);
        overviewTile.setOrientation(LinearLayout.HORIZONTAL);
        overviewTile.setGravity(Gravity.CENTER_VERTICAL);
        overviewTile.setMinimumHeight(dp(48));
        overviewTile.setPadding(dp(10), dp(8), dp(10), dp(8));
        overviewTile.setBackground(rounded(dp(12), C_SURFACE_CARD, dp(1), 0x4438BDF8));
        overviewTile.setClickable(true);
        overviewTile.setFocusable(true);
        overviewTile.setContentDescription("LIVE Overview");
        overviewTile.setOnClickListener(v -> openPanel("overview"));

        ImageView ovIcon = vectorIcon(R.drawable.ic_hud_overview, dp(20), C_ACCENT);
        overviewTile.addView(ovIcon);

        LinearLayout ovTextWrap = new LinearLayout(mContext);
        ovTextWrap.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams ovTextLp = new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f);
        ovTextLp.setMarginStart(dp(8));
        TextView ovTitle = text("LIVE Overview", 11.5f, C_TEXT, true);
        ovTitle.setSingleLine(true);
        ovTextWrap.addView(ovTitle);

        TextView ovSub = text("Ringkasan status & statistik", 9.5f, C_TEXT_DIM, false);
        ovSub.setSingleLine(true);
        ovSub.setEllipsize(TextUtils.TruncateAt.END);
        ovTextWrap.addView(ovSub);
        mLauncherOverviewSub = ovSub;

        overviewTile.addView(ovTextWrap, ovTextLp);

        LinearLayout.LayoutParams ovLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        ovLp.bottomMargin = dp(8);
        mToolbarTileViews.put("overview", overviewTile);
        mToolbar.addView(overviewTile, ovLp);

        // 2-column grid of tool panels (Chat, Soundboard, Music, Audio Mixer)
        LinearLayout gridRow1 = new LinearLayout(mContext);
        gridRow1.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams r1Lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        r1Lp.bottomMargin = dp(6);

        LinearLayout gridRow2 = new LinearLayout(mContext);
        gridRow2.setOrientation(LinearLayout.HORIZONTAL);

        for (int i = 0; i < CONFIGURABLE_PANEL_IDS.length; i++) {
            final String panelId = CONFIGURABLE_PANEL_IDS[i];
            View tile = buildLauncherToolTile(panelId, panelShortLabel(panelId), iconResForPanel(panelId));
            LinearLayout.LayoutParams tileLp = new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f);
            if (i % 2 == 1) {
                tileLp.setMarginStart(dp(6));
            }
            mToolbarTileViews.put(panelId, tile);
            if (i < 2) {
                gridRow1.addView(tile, tileLp);
            } else {
                gridRow2.addView(tile, tileLp);
            }
        }
        mToolbar.addView(gridRow1, r1Lp);
        mToolbar.addView(gridRow2);

        applyToolbarPanelVisibilityLocked();
        updateLauncherMetaLocked();

        LinearLayout.LayoutParams toolbarParams = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        mContent.addView(mToolbar, toolbarParams);

        // Active feature panel card
        mPanelContainer = new LinearLayout(mContext);
        mPanelContainer.setOrientation(LinearLayout.VERTICAL);
        mPanelContainer.setBackground(rounded(dp(16), C_SURFACE, dp(1), C_BORDER));
        mPanelContainer.setPadding(
                dp(PANEL_PADDING_DP), dp(PANEL_PADDING_DP),
                dp(PANEL_PADDING_DP), dp(PANEL_PADDING_DP));
        mPanelContainer.setVisibility(View.GONE);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            mPanelContainer.setElevation(dp(8));
        }

        LinearLayout.LayoutParams panelParams = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        mContent.addView(mPanelContainer, panelParams);
    }

    private View buildLauncherToolTile(@NonNull String panelId, @NonNull String label, @DrawableRes int iconRes) {
        LinearLayout tile = new LinearLayout(mContext);
        tile.setOrientation(LinearLayout.VERTICAL);
        tile.setGravity(Gravity.CENTER);
        tile.setMinimumHeight(dp(50));
        tile.setPadding(dp(6), dp(8), dp(6), dp(8));
        tile.setBackground(rounded(dp(12), C_SURFACE_SOFT, dp(1), C_BORDER_SUBTLE));
        tile.setClickable(true);
        tile.setFocusable(true);
        tile.setContentDescription(panelTitle(panelId));
        tile.setOnClickListener(v -> openPanel(panelId));

        FrameLayout iconWrap = new FrameLayout(mContext);
        ImageView icon = vectorIcon(iconRes, dp(18), C_TEXT);
        FrameLayout.LayoutParams iconLp = new FrameLayout.LayoutParams(dp(18), dp(18));
        iconLp.gravity = Gravity.CENTER;
        iconWrap.addView(icon, iconLp);

        if ("chat".equals(panelId)) {
            TextView badge = text("", 8f, C_TEXT, true);
            badge.setGravity(Gravity.CENTER);
            badge.setMinWidth(dp(14));
            badge.setPadding(dp(3), 0, dp(3), 0);
            badge.setBackground(rounded(dp(7), C_ERR, 0, Color.TRANSPARENT));
            badge.setVisibility(View.GONE);
            FrameLayout.LayoutParams bLp = new FrameLayout.LayoutParams(
                    FrameLayout.LayoutParams.WRAP_CONTENT, dp(14));
            bLp.gravity = Gravity.TOP | Gravity.END;
            iconWrap.addView(badge, bLp);
            mLauncherChatBadge = badge;
        }

        tile.addView(iconWrap, new LinearLayout.LayoutParams(dp(32), dp(22)));

        TextView labelView = text(label, 10f, C_TEXT, true);
        labelView.setSingleLine(true);
        labelView.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams lLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lLp.topMargin = dp(3);
        tile.addView(labelView, lLp);
        return tile;
    }

    private synchronized void openPanel(@NonNull String panelId) {
        if ("overview".equals(panelId) && !mIncludeOverview) {
            return;
        }
        mActivePanel = panelId;
        mToolbarVisible = false;
        mChatRefreshPending = false;
        mIsTrackingSlider = false;
        mDeferredRenderAfterDrag = false;
        mDeferredRenderStale = false;
        resetRenderedCache();
        clearMixerViewRefs();
        clearChatViewRefs();
        if (!"mixer".equals(panelId)) {
            mNativeMicHasState = false;
        }
        if ("chat".equals(panelId) && !mNativeChatPaused) {
            mNativeUnreadCount = 0;
            updateNativeChatModelLocked();
            updateNativeOverviewModelLocked();
        }

        if (mToolbar != null) {
            mToolbar.setVisibility(View.GONE);
        }
        if (mPanelContainer != null) {
            mPanelContainer.setVisibility(View.VISIBLE);
            if (!mPanelModels.containsKey(panelId)) {
                showPanelPlaceholder(panelId);
            }
        }
        if (mContent != null) {
            mContent.setVisibility(View.VISIBLE);
            animateContentIn(mPanelContainer);
        }

        updateBubbleVisualStateLocked();
        updateContentWidth();
        notifyPanelChanged(panelId);
        layoutWindow(true);

        renderLastKnownModel(false);
        if (mRoot != null) {
            mRoot.post(this::clampAfterContentChange);
        }
    }

    public synchronized void setIncludeOverview(boolean includeOverview) {
        mIncludeOverview = includeOverview;
        applyToolbarPanelVisibilityLocked();
        if ("overview".equals(mActivePanel) && !mIncludeOverview) {
            collapseContent();
        } else if (mToolbarVisible) {
            layoutWindow(true);
        }
    }

    public synchronized void setEnabledPanels(@Nullable java.util.Collection<String> enabledPanels) {
        mEnabledPanels.clear();
        if (enabledPanels != null) {
            for (String candidate : enabledPanels) {
                for (String valid : CONFIGURABLE_PANEL_IDS) {
                    if (valid.equals(candidate)) {
                        mEnabledPanels.add(valid);
                        break;
                    }
                }
            }
        }
        applyToolbarPanelVisibilityLocked();
        boolean activeAllowed = mActivePanel == null
                || ("overview".equals(mActivePanel) && mIncludeOverview)
                || mEnabledPanels.contains(mActivePanel);
        if (!activeAllowed) {
            collapseContent();
        } else if (mToolbarVisible) {
            if (!mIncludeOverview && mEnabledPanels.isEmpty()) {
                collapseContent();
            } else {
                layoutWindow(true);
            }
        }
    }

    private void applyToolbarPanelVisibilityLocked() {
        View ovTile = mToolbarTileViews.get("overview");
        if (ovTile != null) {
            ovTile.setVisibility(mIncludeOverview ? View.VISIBLE : View.GONE);
        }
        for (String panelId : CONFIGURABLE_PANEL_IDS) {
            View tile = mToolbarTileViews.get(panelId);
            if (tile == null) continue;
            tile.setVisibility(mEnabledPanels.contains(panelId) ? View.VISIBLE : View.GONE);
        }
    }

    private synchronized void showToolbar() {
        if (!mIncludeOverview && mEnabledPanels.isEmpty()) {
            collapseContent();
            return;
        }
        mActivePanel = null;
        mToolbarVisible = true;
        mChatRefreshPending = false;
        mIsTrackingSlider = false;
        mDeferredRenderAfterDrag = false;
        mDeferredRenderStale = false;
        resetRenderedCache();
        clearMixerViewRefs();
        clearChatViewRefs();
        mNativeMicHasState = false;

        if (mPanelContainer != null) {
            mPanelContainer.setVisibility(View.GONE);
            mPanelContainer.removeAllViews();
        }
        if (mToolbar != null) {
            applyToolbarPanelVisibilityLocked();
            updateLauncherMetaLocked();
            mToolbar.setVisibility(View.VISIBLE);
        }
        if (mContent != null) {
            mContent.setVisibility(View.VISIBLE);
            animateContentIn(mToolbar);
        }

        updateBubbleVisualStateLocked();
        updateContentWidth();
        notifyPanelChanged(null);
        layoutWindow(true);
        if (mRoot != null) {
            mRoot.post(this::clampAfterContentChange);
        }
    }

    private void animateContentIn(@Nullable View target) {
        if (target == null) return;
        target.animate().cancel();
        target.setAlpha(0.86f);
        target.setScaleX(0.96f);
        target.setScaleY(0.96f);
        target.animate()
                .alpha(1f)
                .scaleX(1f)
                .scaleY(1f)
                .setDuration(130L)
                .setInterpolator(new DecelerateInterpolator())
                .start();
    }

    private void toggleHud() {
        if (mToolbarVisible || mActivePanel != null) {
            collapseContent();
        } else {
            showToolbar();
        }
        if (mClickListener != null) {
            mClickListener.onHudClick();
        }
    }

    // =========================================================================
    // NATIVE CHAT TAB SWITCHING & PAUSE / JUMP TO LATEST
    // =========================================================================

    private boolean isValidChatTab(@Nullable String tabId) {
        return "chat".equals(tabId)
                || "gift".equals(tabId)
                || "like".equals(tabId)
                || "follow".equals(tabId);
    }

    @NonNull
    private String defaultEmptyTextForTab(@NonNull String tabId) {
        if ("chat".equals(tabId)) {
            return "Belum ada pesan chat masuk.";
        }
        return "Belum ada event " + tabId + ".";
    }

    private void applyTabSelectionToChatModel(@NonNull JSONObject chatModel, @NonNull String tabId) {
        try {
            String previousTab = chatModel.optString("activeTab", "");
            chatModel.put("activeTab", tabId);

            JSONObject rowsByTab = chatModel.optJSONObject("rowsByTab");
            if (rowsByTab != null) {
                JSONArray tabRows = rowsByTab.optJSONArray(tabId);
                chatModel.put("rows", tabRows != null ? tabRows : new JSONArray());
            } else if (!tabId.equals(previousTab)) {
                chatModel.put("rows", new JSONArray());
            }

            JSONObject emptyTextByTab = chatModel.optJSONObject("emptyTextByTab");
            if (emptyTextByTab != null && emptyTextByTab.has(tabId)) {
                chatModel.put("emptyText", emptyTextByTab.optString(tabId, defaultEmptyTextForTab(tabId)));
            } else {
                chatModel.put("emptyText", defaultEmptyTextForTab(tabId));
            }
        } catch (JSONException e) {
            Log.w(TAG, "Gagal menerapkan tab chat " + tabId + ": " + e.getMessage());
        }
    }

    private void applyPendingChatTabIfNeeded(@NonNull JSONObject chatModel) {
        if (mPendingChatTab == null) {
            return;
        }
        String incomingTab = chatModel.optString("activeTab", "");
        long elapsed = SystemClock.uptimeMillis() - mPendingChatTabAtMs;
        if (mPendingChatTab.equals(incomingTab) || elapsed > PENDING_CHAT_TAB_TTL_MS) {
            mPendingChatTab = null;
            mPendingChatTabAtMs = 0L;
            return;
        }
        applyTabSelectionToChatModel(chatModel, mPendingChatTab);
    }

    public synchronized boolean selectChatTab(@Nullable String rawTabId) {
        String tabId = rawTabId != null ? rawTabId.trim() : null;
        if (!isValidChatTab(tabId)) {
            Log.w(TAG, "Tab chat tidak valid diabaikan: " + rawTabId);
            return false;
        }

        mPendingChatTab = tabId;
        mPendingChatTabAtMs = SystemClock.uptimeMillis();
        mNativeChatActiveTab = tabId;

        String chatJson = mPanelModels.get("chat");
        if (chatJson != null) {
            try {
                JSONObject model = new JSONObject(chatJson);
                applyTabSelectionToChatModel(model, tabId);
                String updated = model.toString();
                mPanelModels.put("chat", updated);
                if ("chat".equals(mActivePanel)) {
                    mLastModelJson = updated;
                }
            } catch (JSONException e) {
                Log.w(TAG, "Gagal memperbarui cache tab chat: " + e.getMessage());
            }
        }

        if ("chat".equals(mActivePanel)) {
            renderLastKnownModel(mLastRenderedStale);
        }
        return true;
    }

    public synchronized boolean toggleNativeChatPause() {
        mNativeChatPaused = !mNativeChatPaused;
        mNativePausedSnapshot.clear();
        if (mNativeChatPaused) {
            mNativePausedSnapshot.addAll(mNativeChatEvents);
            mNativePausedUnread = 0;
        } else {
            mNativePausedUnread = 0;
            mNativeUnreadCount = 0;
        }
        updateNativeChatModelLocked();
        updateNativeOverviewModelLocked();
        updateBubbleVisualStateLocked();
        updateLauncherMetaLocked();
        if ("chat".equals(mActivePanel) || "overview".equals(mActivePanel)) {
            renderLastKnownModel(mLastRenderedStale);
        }
        return mNativeChatPaused;
    }

    public synchronized void jumpNativeChatToLatest() {
        mNativeChatPaused = false;
        mNativePausedUnread = 0;
        mNativeUnreadCount = 0;
        mNativePausedSnapshot.clear();
        updateNativeChatModelLocked();
        updateNativeOverviewModelLocked();
        updateBubbleVisualStateLocked();
        updateLauncherMetaLocked();
        if ("chat".equals(mActivePanel)) {
            runOnUiThreadSafe(() -> {
                renderLastKnownModel(mLastRenderedStale);
                if (mChatScrollView != null) {
                    mChatScrollView.scrollTo(0, 0);
                }
            });
        }
    }

    // =========================================================================
    // NATIVE-FIRST TIKTOK LIVE & MODE B STATE SYNCHRONIZATION
    // =========================================================================

    public void updateNativeModeBState(@Nullable ModeBStreamStatusSnapshot snapshot) {
        if (snapshot == null) {
            return;
        }
        final boolean isSessionActive = "starting".equals(snapshot.status)
                || "connecting".equals(snapshot.status)
                || "live".equals(snapshot.status)
                || "host_wait".equals(snapshot.status)
                || "reshare_waiting".equals(snapshot.status)
                || "resharing".equals(snapshot.status)
                || "stopping".equals(snapshot.status)
                || snapshot.streaming;
        final boolean shouldRefreshOverview;
        final boolean shouldRefreshMixer;
        synchronized (this) {
            mNativeModeBHasState = true;
            mNativeModeBActive = isSessionActive
                    || "error".equals(snapshot.status)
                    || "capture_lost".equals(snapshot.status);
            mNativeModeBStatus = snapshot.status != null ? snapshot.status : "idle";
            mNativeModeBMessage = snapshot.message != null ? snapshot.message : "";
            mNativeModeBBitrateKbps = snapshot.bitrateKbps;
            mNativeModeBOutputWidth = snapshot.outputWidth;
            mNativeModeBOutputHeight = snapshot.outputHeight;
            mNativeModeBOutputFps = snapshot.outputFps;
            mNativeModeBActiveAudioRoute = snapshot.activeAudioRoute != null
                    ? snapshot.activeAudioRoute : "mix";
            mNativeModeBAudioFallbackActive = snapshot.audioFallbackActive;
            mNativeModeBMicMuted = snapshot.micMuted;
            mNativeModeBMicGain = snapshot.micGain;
            mNativeModeBMicControlSupported = snapshot.micControlSupported;

            updateNativeOverviewModelLocked();
            if (mNativeModeBActive) {
                updateNativeModeBMixerModelLocked();
            }
            updateBubbleVisualStateLocked();
            updateLauncherMetaLocked();
            shouldRefreshOverview = mIsAttached && "overview".equals(mActivePanel);
            shouldRefreshMixer = mIsAttached && "mixer".equals(mActivePanel);
        }
        if (shouldRefreshOverview || shouldRefreshMixer) {
            runOnUiThreadSafe(() -> renderLastKnownModel(false));
        }
    }

    public void updateNativeTikTokState(@Nullable JSONObject stateJson) {
        if (stateJson == null) {
            return;
        }
        final String state = stateJson.optString("state", "disconnected");
        final String transport = stateJson.optString("transport", mNativeTikTokTransport);
        final String roomStatus = stateJson.optString("roomStatus", mNativeTikTokRoomStatus);
        final String username = stateJson.optString("username", mNativeTikTokUsername);
        final long viewerCount = Math.max(0L, stateJson.optLong("viewerCount", mNativeTikTokViewerCount));
        final long totalLikeCount = Math.max(0L, stateJson.optLong("totalLikeCount", mNativeTikTokTotalLikes));
        final String msg = stateJson.optString("message", "");
        final boolean active;
        final String statusText;
        final String statusTone;

        switch (state) {
            case "connected_direct":
                active = true;
                statusText = "Terhubung (Direct)";
                statusTone = "ok";
                break;
            case "connected_euler":
                active = true;
                statusText = "Terhubung (Euler)";
                statusTone = "ok";
                break;
            case "resolving_room":
            case "connecting_direct":
            case "connecting_euler":
            case "reconnecting":
                active = true;
                statusText = "Menghubungkan";
                statusTone = "warn";
                break;
            case "waiting_for_live":
                active = true;
                statusText = "Menunggu LIVE";
                statusTone = "warn";
                break;
            case "error":
                active = false;
                statusText = "Gagal terhubung";
                statusTone = "off";
                break;
            case "disconnected":
            default:
                active = false;
                statusText = "Belum terhubung";
                statusTone = "off";
                break;
        }

        final boolean shouldRefreshChat;
        final boolean shouldRefreshOverview;
        synchronized (this) {
            mNativeTikTokHasState = true;
            mNativeTikTokActive = active;
            mNativeTikTokState = state;
            mNativeTikTokTransport = transport;
            mNativeTikTokRoomStatus = roomStatus;
            if (!TextUtils.isEmpty(username)) {
                mNativeTikTokUsername = username;
            }
            mNativeTikTokViewerCount = viewerCount;
            mNativeTikTokTotalLikes = totalLikeCount;
            mNativeTikTokErrorMessage = "error".equals(state) ? msg : "";
            mNativeTikTokStatusText = statusText;
            mNativeTikTokStatusTone = statusTone;
            updateNativeChatModelLocked();
            updateNativeOverviewModelLocked();
            updateBubbleVisualStateLocked();
            updateLauncherMetaLocked();
            shouldRefreshChat = mIsAttached && "chat".equals(mActivePanel);
            shouldRefreshOverview = mIsAttached && "overview".equals(mActivePanel);
        }

        if (shouldRefreshChat) {
            scheduleNativeChatRefresh();
        } else if (shouldRefreshOverview) {
            runOnUiThreadSafe(() -> renderLastKnownModel(false));
        }
    }

    public void pushNativeTikTokEvent(@Nullable JSONObject eventJson) {
        if (eventJson == null) {
            return;
        }
        final String method = eventJson.optString("method", "").trim();
        if (method.isEmpty()) {
            return;
        }

        final String msgId = eventJson.optString("msgId", "").trim();
        final String tab;
        final String username;
        final String detail;
        final String dedupKey;

        if ("WebcastChatMessage".equals(method) || "WebcastEmoteChatMessage".equals(method)) {
            detail = normalizeSingleLine(eventJson.optString("content", ""), 280);
            username = resolveNativeEventUsername(eventJson);
            if (detail.isEmpty() || username.isEmpty()) {
                return;
            }
            tab = "chat";
            dedupKey = !msgId.isEmpty() ? "chat:" + msgId : "";
        } else if ("WebcastGiftMessage".equals(method)) {
            String giftId = eventJson.optString("giftId", "").trim();
            String giftName = normalizeSingleLine(eventJson.optString("giftName", ""), 80);
            if (giftName.isEmpty() && !giftId.isEmpty()) {
                giftName = "Gift #" + giftId;
            }
            if (giftName.isEmpty()) {
                return;
            }
            long repeatCount = Math.max(1L, eventJson.optLong("repeatCount", 1L));
            String sender = resolveNativeEventUsername(eventJson);
            username = sender.isEmpty() ? "Penonton LIVE" : sender;
            detail = repeatCount > 1L
                    ? ("mengirim " + repeatCount + "x " + giftName)
                    : ("mengirim " + giftName);
            tab = "gift";
            dedupKey = !msgId.isEmpty()
                    ? ("gift:" + msgId + ":" + (!giftId.isEmpty() ? giftId : giftName) + ":" + repeatCount)
                    : "";
        } else if ("WebcastLikeMessage".equals(method)) {
            long likeCount = Math.max(0L, eventJson.optLong("likeCount", 0L));
            long totalLikeCount = Math.max(0L, eventJson.optLong("totalLikeCount", 0L));
            if (likeCount <= 0L && totalLikeCount <= 0L) {
                return;
            }
            String sender = resolveNativeEventUsername(eventJson);
            username = sender.isEmpty() ? "Penonton LIVE" : sender;
            detail = likeCount > 0L
                    ? ("mengirim " + likeCount + " tap layar")
                    : ("total " + totalLikeCount + " like");
            tab = "like";
            dedupKey = !msgId.isEmpty()
                    ? ("like:" + msgId + ":" + likeCount + ":" + totalLikeCount)
                    : "";
        } else if ("WebcastSocialMessage".equals(method)) {
            long action = eventJson.optLong("action", 0L);
            String displayKey = eventJson.optString("displayKey", "").trim().toLowerCase(Locale.ROOT);
            if (action != 1L && !displayKey.contains("follow")) {
                return;
            }
            String sender = resolveNativeEventUsername(eventJson);
            username = sender.isEmpty() ? "Penonton LIVE" : sender;
            detail = "mulai mengikuti siaran Anda";
            tab = "follow";
            dedupKey = !msgId.isEmpty() ? "follow:" + msgId : "";
        } else {
            return;
        }

        long rawTs = eventJson.optLong("createTime", 0L);
        long tsMs = rawTs <= 0L
                ? System.currentTimeMillis()
                : (rawTs < 1_000_000_000_000L ? rawTs * 1000L : rawTs);

        final boolean shouldRefreshChat;
        final boolean shouldRefreshOverview;
        synchronized (this) {
            if (!dedupKey.isEmpty()) {
                if (mNativeDedupKeys.contains(dedupKey)) {
                    return;
                }
                mNativeDedupKeys.add(dedupKey);
                while (mNativeDedupKeys.size() > NATIVE_DEDUP_LIMIT) {
                    java.util.Iterator<String> it = mNativeDedupKeys.iterator();
                    if (it.hasNext()) {
                        it.next();
                        it.remove();
                    } else {
                        break;
                    }
                }
            }

            if (eventJson.has("viewerCount")) {
                long v = eventJson.optLong("viewerCount", -1L);
                if (v >= 0L) mNativeTikTokViewerCount = v;
            }
            if (eventJson.has("totalLikeCount")) {
                long l = eventJson.optLong("totalLikeCount", -1L);
                if (l > mNativeTikTokTotalLikes) mNativeTikTokTotalLikes = l;
            }

            String trailing = mNativeTimeFormat.format(new Date(tsMs));
            mNativeChatEvents.addFirst(new NativeChatEntry(tab, username, detail, tsMs > 0 ? trailing : ""));
            while (mNativeChatEvents.size() > NATIVE_CHAT_BUFFER_LIMIT) {
                mNativeChatEvents.removeLast();
            }
            mNativeLastActivitySummary = username + ": " + detail;

            if (mNativeChatPaused) {
                mNativePausedUnread = Math.min(999, mNativePausedUnread + 1);
                mNativeUnreadCount = Math.min(999, mNativeUnreadCount + 1);
            } else if (!"chat".equals(mActivePanel)) {
                mNativeUnreadCount = Math.min(999, mNativeUnreadCount + 1);
            }

            updateNativeChatModelLocked();
            updateNativeOverviewModelLocked();
            updateBubbleVisualStateLocked();
            updateLauncherMetaLocked();
            shouldRefreshChat = mIsAttached && "chat".equals(mActivePanel);
            shouldRefreshOverview = mIsAttached && "overview".equals(mActivePanel);
        }

        if (shouldRefreshChat) {
            scheduleNativeChatRefresh();
        } else if (shouldRefreshOverview) {
            runOnUiThreadSafe(() -> renderLastKnownModel(false));
        }
    }

    public void clearNativeTikTokSession(final boolean resetModel) {
        final boolean shouldRefresh;
        synchronized (this) {
            mNativeChatEvents.clear();
            mNativePausedSnapshot.clear();
            mNativeDedupKeys.clear();
            mNativeTikTokHasState = false;
            mNativeTikTokActive = false;
            mNativeTikTokState = "disconnected";
            mNativeTikTokRoomStatus = "unknown";
            mNativeTikTokViewerCount = 0L;
            mNativeTikTokTotalLikes = 0L;
            mNativeTikTokErrorMessage = "";
            mNativeTikTokStatusText = "Belum terhubung";
            mNativeTikTokStatusTone = "off";
            mNativeChatPaused = false;
            mNativePausedUnread = 0;
            mNativeUnreadCount = 0;
            mNativeLastActivitySummary = null;
            if (resetModel) {
                updateNativeChatModelLocked();
                updateNativeOverviewModelLocked();
                updateBubbleVisualStateLocked();
                updateLauncherMetaLocked();
            }
            shouldRefresh = resetModel && mIsAttached
                    && ("chat".equals(mActivePanel) || "overview".equals(mActivePanel));
        }

        if (shouldRefresh) {
            runOnUiThreadSafe(() -> renderLastKnownModel(false));
        }
    }

    private void syncNativeActiveTabFromModelLocked(@NonNull JSONObject chatModel) {
        if (mPendingChatTab != null) {
            return;
        }
        String tab = chatModel.optString("activeTab", "");
        if (isValidChatTab(tab)) {
            mNativeChatActiveTab = tab;
        }
    }

    private void canonicalizeChatModelWithNativeLocked(@NonNull JSONObject chatModel) {
        try {
            int displayUnread = mNativeChatPaused ? mNativePausedUnread : mNativeUnreadCount;
            JSONObject status = new JSONObject();
            if (mNativeChatPaused) {
                status.put("text", displayUnread > 0 ? "Dijeda · " + displayUnread + " baru" : "Dijeda");
                status.put("tone", "warn");
            } else {
                status.put("text", mNativeTikTokStatusText);
                status.put("tone", mNativeTikTokStatusTone);
            }
            chatModel.put("status", status);
            chatModel.put("paused", mNativeChatPaused);
            chatModel.put("unreadCount", displayUnread);
            chatModel.put("subtitle", displayUnread > 0
                    ? (displayUnread + " event belum dibaca")
                    : "Stream event real-time");

            LinkedList<NativeChatEntry> sourceList = mNativeChatPaused
                    ? mNativePausedSnapshot
                    : mNativeChatEvents;
            String activeTab = isValidChatTab(mNativeChatActiveTab) ? mNativeChatActiveTab : "chat";
            JSONObject rowsByTab = buildRowsByTabFromListLocked(sourceList);
            chatModel.put("activeTab", activeTab);
            chatModel.put("rowsByTab", rowsByTab);
            chatModel.put("tabCounts", buildTabCountsFromRowsByTab(rowsByTab));
            JSONArray activeRows = rowsByTab.optJSONArray(activeTab);
            chatModel.put("rows", activeRows != null ? activeRows : new JSONArray());
            chatModel.put("buttons", buildChatControlButtonsLocked(displayUnread));
        } catch (JSONException e) {
            Log.w(TAG, "Gagal menyelaraskan model chat native: " + e.getMessage());
        }
    }

    @NonNull
    private JSONArray buildChatControlButtonsLocked(int displayUnread) throws JSONException {
        JSONArray buttons = new JSONArray();
        JSONObject pauseBtn = new JSONObject();
        pauseBtn.put("id", "pause");
        pauseBtn.put("label", mNativeChatPaused ? "Lanjutkan" : "Jeda");
        pauseBtn.put("action", "chat.pause");
        pauseBtn.put("active", mNativeChatPaused);
        buttons.put(pauseBtn);

        JSONObject latestBtn = new JSONObject();
        latestBtn.put("id", "latest");
        latestBtn.put("label", displayUnread > 0 ? "Terbaru (+" + displayUnread + ")" : "Ke Terbaru");
        latestBtn.put("action", "chat.latest");
        latestBtn.put("active", displayUnread > 0);
        buttons.put(latestBtn);
        return buttons;
    }

    @NonNull
    private static JSONObject buildTabCountsFromRowsByTab(@NonNull JSONObject rowsByTab) throws JSONException {
        JSONObject counts = new JSONObject();
        String[] tIds = {"chat", "gift", "like", "follow"};
        for (String id : tIds) {
            JSONArray arr = rowsByTab.optJSONArray(id);
            counts.put(id, arr != null ? arr.length() : 0);
        }
        return counts;
    }

    private void updateNativeChatModelLocked() {
        try {
            JSONObject model;
            String existing = mPanelModels.get("chat");
            if (existing != null) {
                model = new JSONObject(existing);
            } else {
                model = new JSONObject();
                model.put("panel", "chat");
                model.put("title", "Live Chat");
            }

            int displayUnread = mNativeChatPaused ? mNativePausedUnread : mNativeUnreadCount;
            JSONObject status = new JSONObject();
            if (mNativeChatPaused) {
                status.put("text", displayUnread > 0 ? "Dijeda · " + displayUnread + " baru" : "Dijeda");
                status.put("tone", "warn");
            } else {
                status.put("text", mNativeTikTokStatusText);
                status.put("tone", mNativeTikTokStatusTone);
            }
            model.put("status", status);
            model.put("paused", mNativeChatPaused);
            model.put("unreadCount", displayUnread);
            model.put("subtitle", displayUnread > 0
                    ? (displayUnread + " event belum dibaca")
                    : "Stream event real-time");

            String[] tIds = {"chat", "gift", "like", "follow"};
            String[] tLabels = {"Chat", "Gift", "Like", "Follow"};
            JSONArray tabs = new JSONArray();
            JSONObject emptyTextByTab = new JSONObject();
            for (int i = 0; i < tIds.length; i++) {
                JSONObject t = new JSONObject();
                t.put("id", tIds[i]);
                t.put("label", tLabels[i]);
                tabs.put(t);
                emptyTextByTab.put(tIds[i], defaultEmptyTextForTab(tIds[i]));
            }
            model.put("tabs", tabs);
            model.put("emptyTextByTab", emptyTextByTab);

            LinkedList<NativeChatEntry> sourceList = mNativeChatPaused
                    ? mNativePausedSnapshot
                    : mNativeChatEvents;
            String activeTab = mPendingChatTab != null && isValidChatTab(mPendingChatTab)
                    ? mPendingChatTab
                    : (isValidChatTab(mNativeChatActiveTab) ? mNativeChatActiveTab : "chat");
            JSONObject rowsByTab = buildRowsByTabFromListLocked(sourceList);
            model.put("activeTab", activeTab);
            model.put("rowsByTab", rowsByTab);
            model.put("tabCounts", buildTabCountsFromRowsByTab(rowsByTab));
            JSONArray activeRows = rowsByTab.optJSONArray(activeTab);
            model.put("rows", activeRows != null ? activeRows : new JSONArray());
            model.put("buttons", buildChatControlButtonsLocked(displayUnread));
            model.put("listHeightDp", 176);
            model.put("emptyText", emptyTextByTab.optString(activeTab, defaultEmptyTextForTab(activeTab)));

            String updatedJson = model.toString();
            mPanelModels.put("chat", updatedJson);
            if ("chat".equals(mActivePanel)) {
                mLastModelJson = updatedJson;
            }
        } catch (JSONException e) {
            Log.w(TAG, "Gagal memperbarui model chat native: " + e.getMessage());
        }
    }

    @NonNull
    private JSONObject buildRowsByTabFromListLocked(@NonNull LinkedList<NativeChatEntry> sourceList) throws JSONException {
        JSONObject rowsByTab = new JSONObject();
        JSONArray chatRows = new JSONArray();
        JSONArray giftRows = new JSONArray();
        JSONArray likeRows = new JSONArray();
        JSONArray followRows = new JSONArray();

        for (NativeChatEntry entry : sourceList) {
            JSONObject row = new JSONObject();
            row.put("label", entry.username);
            row.put("sub", entry.detail);
            row.put("trailing", entry.trailing);

            switch (entry.tab) {
                case "gift":
                    giftRows.put(row);
                    break;
                case "like":
                    likeRows.put(row);
                    break;
                case "follow":
                    followRows.put(row);
                    break;
                case "chat":
                default:
                    chatRows.put(row);
                    break;
            }
        }

        rowsByTab.put("chat", chatRows);
        rowsByTab.put("gift", giftRows);
        rowsByTab.put("like", likeRows);
        rowsByTab.put("follow", followRows);
        return rowsByTab;
    }

    private void updateNativeOverviewModelLocked() {
        try {
            JSONObject ov = new JSONObject();
            ov.put("panel", "overview");
            ov.put("title", "LIVE Overview");

            if (mNativeModeBHasState && mNativeModeBActive) {
                canonicalizeOverviewModelForModeBLocked(ov);
            } else {
                canonicalizeOverviewModelForModeALocked(ov);
            }

            // Default quick-jump buttons if JS hasn't pushed any
            if (!ov.has("buttons")) {
                ov.put("buttons", buildDefaultOverviewJumpButtonsLocked());
            }

            String json = ov.toString();
            mPanelModels.put("overview", json);
            if ("overview".equals(mActivePanel)) {
                mLastModelJson = json;
            }
        } catch (JSONException e) {
            Log.w(TAG, "Gagal membangun model Overview native: " + e.getMessage());
        }
    }

    private JSONArray buildDefaultOverviewJumpButtonsLocked() throws JSONException {
        JSONArray btns = new JSONArray();
        if (mEnabledPanels.contains("chat")) {
            JSONObject b = new JSONObject();
            b.put("id", "chat");
            b.put("label", mNativeUnreadCount > 0 ? "Chat (" + mNativeUnreadCount + ")" : "Chat");
            b.put("action", "hud.openPanel");
            b.put("active", mNativeUnreadCount > 0);
            btns.put(b);
        }
        if (mEnabledPanels.contains("soundboard")) {
            JSONObject b = new JSONObject();
            b.put("id", "soundboard");
            b.put("label", "Sound");
            b.put("action", "hud.openPanel");
            btns.put(b);
        }
        if (mEnabledPanels.contains("music")) {
            JSONObject b = new JSONObject();
            b.put("id", "music");
            b.put("label", "Music");
            b.put("action", "hud.openPanel");
            btns.put(b);
        }
        if (mEnabledPanels.contains("mixer")) {
            JSONObject b = new JSONObject();
            b.put("id", "mixer");
            b.put("label", "Mixer");
            b.put("action", "hud.openPanel");
            btns.put(b);
        }
        return btns;
    }

    private void canonicalizeOverviewModelForModeALocked(@NonNull JSONObject ov) throws JSONException {
        boolean isConn = "connected_direct".equals(mNativeTikTokState)
                || "connected_euler".equals(mNativeTikTokState);
        boolean isRoomLive = isConn && "live".equals(mNativeTikTokRoomStatus);
        boolean isConnecting = "resolving_room".equals(mNativeTikTokState)
                || "connecting_direct".equals(mNativeTikTokState)
                || "connecting_euler".equals(mNativeTikTokState)
                || "reconnecting".equals(mNativeTikTokState);

        String stText;
        String stTone;
        String transportLabel;
        if (isRoomLive) {
            stText = "Sedang LIVE";
            stTone = "ok";
            transportLabel = "connected_euler".equals(mNativeTikTokState) ? "Euler Stream" : "Direct WebSocket";
        } else if (isConn) {
            stText = "ended".equals(mNativeTikTokRoomStatus) ? "LIVE Berakhir" : "Koneksi Siap · Belum LIVE";
            stTone = "ended".equals(mNativeTikTokRoomStatus) ? "off" : "warn";
            transportLabel = "connected_euler".equals(mNativeTikTokState) ? "Euler Stream" : "Direct WebSocket";
        } else if (isConnecting) {
            stText = "Menghubungkan";
            stTone = "warn";
            transportLabel = mNativeTikTokTransport;
        } else if ("waiting_for_live".equals(mNativeTikTokState)) {
            stText = "Menunggu Room LIVE";
            stTone = "warn";
            transportLabel = mNativeTikTokTransport;
        } else if ("error".equals(mNativeTikTokState)) {
            stText = "Koneksi Gagal";
            stTone = "off";
            transportLabel = "Terputus";
        } else {
            stText = "Standby";
            stTone = "off";
            transportLabel = "Belum terhubung";
        }

        ov.put("mode", "mode_a");
        ov.put("subtitle", !mNativeTikTokUsername.isEmpty()
                ? "Mode A · @" + mNativeTikTokUsername.replaceAll("^@+", "")
                : "Mode A · TikTok Companion");

        JSONObject status = new JSONObject();
        status.put("text", stText);
        status.put("tone", stTone);
        ov.put("status", status);

        if ("error".equals(mNativeTikTokState) && !mNativeTikTokErrorMessage.isEmpty()) {
            JSONObject alert = new JSONObject();
            alert.put("text", mNativeTikTokErrorMessage);
            alert.put("tone", "off");
            ov.put("alert", alert);
        }

        int chatC = 0, giftC = 0, likeC = 0, followC = 0;
        for (NativeChatEntry e : mNativeChatEvents) {
            if ("gift".equals(e.tab)) giftC++;
            else if ("like".equals(e.tab)) likeC++;
            else if ("follow".equals(e.tab)) followC++;
            else chatC++;
        }

        JSONArray metrics = new JSONArray();
        metrics.put(metricObj("Penonton",
                (isRoomLive || mNativeTikTokViewerCount > 0) ? String.valueOf(mNativeTikTokViewerCount) : "—",
                isRoomLive ? "ok" : ""));
        metrics.put(metricObj("Total Like",
                (isRoomLive || mNativeTikTokTotalLikes > 0) ? String.valueOf(mNativeTikTokTotalLikes) : "—",
                ""));
        metrics.put(metricObj("Event Masuk",
                mNativeUnreadCount > 0 ? mNativeChatEvents.size() + " (" + mNativeUnreadCount + " baru)" : String.valueOf(mNativeChatEvents.size()),
                mNativeUnreadCount > 0 ? "warn" : ""));
        metrics.put(metricObj("Volume",
                "M:" + mLastMusicVolumePct + "% S:" + mLastSfxVolumePct + "%",
                ""));
        ov.put("metrics", metrics);

        JSONArray sections = new JSONArray();
        JSONObject sec1 = new JSONObject();
        sec1.put("title", "Koneksi & Aktivitas");
        JSONArray items = new JSONArray();
        items.put(sectionItemObj("Target Room", !mNativeTikTokUsername.isEmpty()
                ? "@" + mNativeTikTokUsername.replaceAll("^@+", "") : "Belum diisi", isRoomLive ? "ok" : ""));
        items.put(sectionItemObj("Transport", transportLabel, isConn ? "ok" : isConnecting ? "warn" : "off"));
        items.put(sectionItemObj("Ringkasan", "Chat " + chatC + " · Gift " + giftC + " · Like " + likeC + " · Follow " + followC, ""));
        if (mNativeLastActivitySummary != null && !mNativeLastActivitySummary.isEmpty()) {
            items.put(sectionItemObj("Terbaru", mNativeLastActivitySummary, ""));
        }
        sec1.put("items", items);
        sections.put(sec1);
        ov.put("sections", sections);
        ov.put("buttons", buildDefaultOverviewJumpButtonsLocked());
    }

    private void canonicalizeOverviewModelForModeBLocked(@NonNull JSONObject ov) throws JSONException {
        String st = mNativeModeBStatus;
        String stText;
        String stShort;
        String stTone;
        if ("live".equals(st)) {
            stText = "RTMP LIVE";
            stShort = "LIVE";
            stTone = "ok";
        } else if ("connecting".equals(st) || "starting".equals(st)) {
            stText = "Menghubungkan RTMP";
            stShort = "Connecting";
            stTone = "warn";
        } else if ("reshare_waiting".equals(st) || "resharing".equals(st)) {
            stText = "Reshare Layar";
            stShort = "Reshare";
            stTone = "warn";
        } else if ("host_wait".equals(st)) {
            stText = "Host Wait / Jeda";
            stShort = "Jeda";
            stTone = "warn";
        } else if ("stopping".equals(st)) {
            stText = "Menghentikan...";
            stShort = "Stopping";
            stTone = "warn";
        } else if ("capture_lost".equals(st) || "error".equals(st)) {
            stText = "capture_lost".equals(st) ? "Capture Terputus" : "Encoder Error";
            stShort = "capture_lost".equals(st) ? "Terputus" : "Error";
            stTone = "off";
        } else {
            stText = "Encoder Standby";
            stShort = "Standby";
            stTone = "off";
        }

        String routeLabel = "internal".equals(mNativeModeBActiveAudioRoute)
                ? "Internal Saja"
                : ("microphone".equals(mNativeModeBActiveAudioRoute) ? "Mikrofon Saja" : "Mix (Mic + Internal)");
        boolean micSupported = !"internal".equals(mNativeModeBActiveAudioRoute)
                && (mNativeModeBMicControlSupported || "microphone".equals(mNativeModeBActiveAudioRoute)
                || "mix".equals(mNativeModeBActiveAudioRoute));

        ov.put("mode", "mode_b");
        ov.put("subtitle", "Mode B · RTMP Encoder");
        JSONObject status = new JSONObject();
        status.put("text", stText);
        status.put("tone", stTone);
        ov.put("status", status);

        if ("error".equals(st) || "capture_lost".equals(st)) {
            JSONObject alert = new JSONObject();
            alert.put("text", !mNativeModeBMessage.isEmpty()
                    ? mNativeModeBMessage
                    : "Periksa koneksi RTMP atau bagikan ulang layar.");
            alert.put("tone", "off");
            ov.put("alert", alert);
        }

        String videoText = (mNativeModeBOutputWidth > 0 && mNativeModeBOutputHeight > 0)
                ? (mNativeModeBOutputWidth + "x" + mNativeModeBOutputHeight
                + (mNativeModeBOutputFps > 0 ? " · " + mNativeModeBOutputFps + "fps" : ""))
                : (mNativeModeBOutputFps > 0 ? mNativeModeBOutputFps + " fps" : "—");

        JSONArray metrics = new JSONArray();
        metrics.put(metricObj("Encoder", stShort, stTone));
        metrics.put(metricObj("Bitrate", mNativeModeBBitrateKbps > 0 ? mNativeModeBBitrateKbps + " kbps" : "—",
                mNativeModeBBitrateKbps > 0 ? "ok" : ""));
        metrics.put(metricObj("Video Out", videoText, ""));
        metrics.put(metricObj("Audio Route", routeLabel, mNativeModeBAudioFallbackActive ? "warn" : "ok"));
        ov.put("metrics", metrics);

        JSONArray sections = new JSONArray();
        JSONObject sec1 = new JSONObject();
        sec1.put("title", "Status Encoder & Audio");
        JSONArray items = new JSONArray();
        items.put(sectionItemObj("Rute Audio", mNativeModeBAudioFallbackActive
                ? routeLabel + " (Fallback)" : routeLabel, mNativeModeBAudioFallbackActive ? "warn" : "ok"));
        items.put(sectionItemObj("Mikrofon", micSupported
                ? ((mNativeModeBMicMuted ? "Mute" : "Aktif") + " · Gain " + mNativeModeBMicGain + "%")
                : "Nonaktif (Internal Saja)", micSupported ? (mNativeModeBMicMuted ? "warn" : "ok") : "off"));
        sec1.put("items", items);
        sections.put(sec1);
        ov.put("sections", sections);

        JSONArray btns = buildDefaultOverviewJumpButtonsLocked();
        if (micSupported) {
            JSONObject micBtn = new JSONObject();
            micBtn.put("id", "mic_mute");
            micBtn.put("label", mNativeModeBMicMuted ? "Unmute Mic" : "Mute Mic");
            micBtn.put("action", "mic.mute");
            micBtn.put("active", mNativeModeBMicMuted);
            btns.put(micBtn);
        }
        ov.put("buttons", btns);
    }

    private void updateNativeModeBMixerModelLocked() {
        try {
            JSONObject mixer;
            String existing = mPanelModels.get("mixer");
            mixer = existing != null ? new JSONObject(existing) : new JSONObject();
            canonicalizeMixerModelForModeBLocked(mixer);
            String json = mixer.toString();
            mPanelModels.put("mixer", json);
            if ("mixer".equals(mActivePanel)) {
                mLastModelJson = json;
            }
        } catch (JSONException ignored) {
        }
    }

    private void canonicalizeMixerModelForModeBLocked(@NonNull JSONObject mixer) throws JSONException {
        boolean isInternal = "internal".equals(mNativeModeBActiveAudioRoute);
        boolean micSupported = !isInternal && (mNativeModeBMicControlSupported
                || "microphone".equals(mNativeModeBActiveAudioRoute)
                || "mix".equals(mNativeModeBActiveAudioRoute));
        String routeLabel = isInternal ? "Internal Saja"
                : ("microphone".equals(mNativeModeBActiveAudioRoute) ? "Mikrofon Saja" : "Mix (Mic + Internal)");

        mixer.put("panel", "mixer");
        mixer.put("title", "Audio Mixer");
        mixer.put("subtitle", "Mode B · " + routeLabel);
        mixer.put("mode", "mode_b");
        mixer.put("routeLabel", routeLabel);
        mixer.put("micControlSupported", micSupported);

        JSONObject status = new JSONObject();
        if (isInternal) {
            status.put("text", "Internal Saja");
            status.put("tone", "ok");
        } else if (mNativeModeBMicMuted) {
            status.put("text", "Mic Mute");
            status.put("tone", "warn");
        } else {
            status.put("text", "Mic " + mNativeModeBMicGain + "%");
            status.put("tone", "ok");
        }
        mixer.put("status", status);

        JSONObject meter = new JSONObject();
        meter.put("label", "Level mic (encoder)");
        meter.put("value", 0);
        meter.put("muted", mNativeModeBMicMuted);
        meter.put("available", false);
        mixer.put("meter", meter);

        JSONArray buttons = new JSONArray();
        if (micSupported) {
            JSONObject b = new JSONObject();
            b.put("id", "mic_mute");
            b.put("label", mNativeModeBMicMuted ? "Unmute Mic" : "Mute Mic");
            b.put("action", "mic.mute");
            b.put("active", mNativeModeBMicMuted);
            buttons.put(b);
        }
        mixer.put("buttons", buttons);

        JSONArray sliders = new JSONArray();
        sliders.put(sliderObj("mixer_music", "Musik", mLastMusicVolumePct, 100, "mixer.music"));
        sliders.put(sliderObj("mixer_sfx", "Soundboard", mLastSfxVolumePct, 100, "mixer.sfx"));
        sliders.put(sliderObj("mixer_tts", "TTS Donasi", mLastTtsVolumePct, 100, "mixer.tts"));
        if (micSupported) {
            sliders.put(sliderObj("mixer_mic_gain", "Gain Mic (0-200%)", mNativeModeBMicGain, 200, "mixer.micGain"));
        }
        mixer.put("sliders", sliders);

        JSONArray rows = new JSONArray();
        JSONObject routeRow = new JSONObject();
        routeRow.put("label", mNativeModeBAudioFallbackActive
                ? ("Rute Audio: " + routeLabel + " (Fallback)")
                : ("Rute Audio: " + routeLabel));
        routeRow.put("sub", "mix".equals(mNativeModeBActiveAudioRoute)
                ? "Mute & gain hanya mengatur mikrofon; audio internal tetap penuh."
                : isInternal
                ? "Mode internal hanya menangkap audio perangkat; kontrol mic dinonaktifkan."
                : "Mute & gain mengatur input mikrofon encoder Mode B.");
        rows.put(routeRow);
        mixer.put("rows", rows);
    }

    private static JSONObject metricObj(String label, String value, String tone) throws JSONException {
        JSONObject o = new JSONObject();
        o.put("label", label);
        o.put("value", value);
        if (tone != null && !tone.isEmpty()) o.put("tone", tone);
        return o;
    }

    private static JSONObject sectionItemObj(String label, String value, String tone) throws JSONException {
        JSONObject o = new JSONObject();
        o.put("label", label);
        o.put("value", value);
        if (tone != null && !tone.isEmpty()) o.put("tone", tone);
        return o;
    }

    private static JSONObject sliderObj(String id, String label, int val, int max, String action) throws JSONException {
        JSONObject s = new JSONObject();
        s.put("id", id);
        s.put("label", label);
        s.put("value", val);
        s.put("max", max);
        s.put("action", action);
        return s;
    }

    private void updateBubbleVisualStateLocked() {
        runOnUiThreadSafe(() -> {
            int ringColor = C_ACCENT_BLUE;
            int dotColor = C_OFF;

            boolean hasError = (mNativeModeBActive && ("error".equals(mNativeModeBStatus) || "capture_lost".equals(mNativeModeBStatus)))
                    || ("error".equals(mNativeTikTokState));
            boolean isLive = (mNativeModeBActive && "live".equals(mNativeModeBStatus))
                    || (mNativeTikTokHasState
                    && ("connected_direct".equals(mNativeTikTokState) || "connected_euler".equals(mNativeTikTokState))
                    && "live".equals(mNativeTikTokRoomStatus));
            boolean isWarm = (mNativeModeBActive && ("starting".equals(mNativeModeBStatus)
                    || "connecting".equals(mNativeModeBStatus)
                    || "reshare_waiting".equals(mNativeModeBStatus)
                    || "resharing".equals(mNativeModeBStatus)
                    || "host_wait".equals(mNativeModeBStatus)))
                    || (mNativeTikTokHasState && mNativeTikTokActive && !isLive);

            if (hasError) {
                ringColor = C_ERR;
                dotColor = C_ERR;
            } else if (isLive) {
                ringColor = C_OK;
                dotColor = C_OK;
            } else if (isWarm) {
                ringColor = C_WARN;
                dotColor = C_WARN;
            } else if (mToolbarVisible || mActivePanel != null) {
                ringColor = C_ACCENT;
            }

            if (mBubble != null) {
                GradientDrawable circle = new GradientDrawable();
                circle.setShape(GradientDrawable.OVAL);
                circle.setColor(0xEE0F172A);
                circle.setStroke(Math.max(2, dp(2.2f)), ringColor);
                mBubble.setBackground(circle);
            }
            if (mBubbleStateDot != null) {
                GradientDrawable dotBg = new GradientDrawable();
                dotBg.setShape(GradientDrawable.OVAL);
                dotBg.setColor(dotColor);
                dotBg.setStroke(Math.max(1, dp(1.5f)), 0xFF0B1120);
                mBubbleStateDot.setBackground(dotBg);
            }
            if (mBubbleUnreadBadge != null) {
                if (mNativeUnreadCount > 0) {
                    mBubbleUnreadBadge.setText(mNativeUnreadCount > 99 ? "99+" : String.valueOf(mNativeUnreadCount));
                    GradientDrawable badgeBg = new GradientDrawable();
                    badgeBg.setShape(GradientDrawable.RECTANGLE);
                    badgeBg.setCornerRadius(dp(8));
                    badgeBg.setColor(C_ERR);
                    badgeBg.setStroke(Math.max(1, dp(1.2f)), 0xFFFFFFFF);
                    mBubbleUnreadBadge.setBackground(badgeBg);
                    mBubbleUnreadBadge.setVisibility(View.VISIBLE);
                } else {
                    mBubbleUnreadBadge.setVisibility(View.GONE);
                }
            }
        });
    }

    private void updateLauncherMetaLocked() {
        runOnUiThreadSafe(() -> {
            if (mLauncherStatusDot != null) {
                int c = C_OFF;
                String st = "Standby";
                String sub = "Ketuk untuk ringkasan LIVE";
                if (mNativeModeBActive) {
                    if ("live".equals(mNativeModeBStatus)) {
                        c = C_OK;
                        st = "RTMP LIVE";
                        sub = mNativeModeBBitrateKbps > 0 ? (mNativeModeBBitrateKbps + " kbps · Mode B") : "Encoder aktif";
                    } else if ("error".equals(mNativeModeBStatus) || "capture_lost".equals(mNativeModeBStatus)) {
                        c = C_ERR;
                        st = "Perhatian";
                        sub = "Encoder Mode B terganggu";
                    } else {
                        c = C_WARN;
                        st = "Mode B";
                        sub = "Menghubungkan / Siaga";
                    }
                } else if (mNativeTikTokHasState) {
                    boolean conn = "connected_direct".equals(mNativeTikTokState)
                            || "connected_euler".equals(mNativeTikTokState);
                    if (conn && "live".equals(mNativeTikTokRoomStatus)) {
                        c = C_OK;
                        st = "LIVE Aktif";
                        sub = mNativeTikTokViewerCount + " penonton · @" + mNativeTikTokUsername.replaceAll("^@+", "");
                    } else if ("error".equals(mNativeTikTokState)) {
                        c = C_ERR;
                        st = "Error";
                        sub = "Koneksi TikTok bermasalah";
                    } else if (mNativeTikTokActive) {
                        c = C_WARN;
                        st = "Siaga";
                        sub = "Koneksi siap · belum LIVE";
                    }
                }
                GradientDrawable gd = new GradientDrawable();
                gd.setShape(GradientDrawable.OVAL);
                gd.setColor(c);
                mLauncherStatusDot.setBackground(gd);
                if (mLauncherStatusText != null) mLauncherStatusText.setText(st);
                if (mLauncherOverviewSub != null) mLauncherOverviewSub.setText(sub);
            }
            if (mLauncherChatBadge != null) {
                if (mNativeUnreadCount > 0) {
                    mLauncherChatBadge.setText(mNativeUnreadCount > 99 ? "99+" : String.valueOf(mNativeUnreadCount));
                    mLauncherChatBadge.setVisibility(View.VISIBLE);
                } else {
                    mLauncherChatBadge.setVisibility(View.GONE);
                }
            }
        });
    }

    @NonNull
    private static String normalizeSingleLine(@Nullable String value, int maxLen) {
        if (value == null) {
            return "";
        }
        String collapsed = value.trim().replaceAll("\\s+", " ");
        return collapsed.length() <= maxLen ? collapsed : collapsed.substring(0, maxLen);
    }

    @NonNull
    private static String resolveNativeEventUsername(@NonNull JSONObject raw) {
        String handle = normalizeSingleLine(raw.optString("username", ""), 64);
        if (!handle.isEmpty()) {
            return handle;
        }
        String nick = normalizeSingleLine(raw.optString("nickname", ""), 64);
        if (!nick.isEmpty()) {
            return nick;
        }
        String uid = normalizeSingleLine(raw.optString("userId", ""), 32);
        return !uid.isEmpty() ? ("user_" + uid) : "";
    }

    private void resetRenderedCache() {
        mLastRenderedPanelId = null;
        mLastRenderedModelJson = null;
        mLastRenderedStale = false;
    }

    private void clearMixerViewRefs() {
        mMixerStatusDotDrawable = null;
        mMixerStatusText = null;
        mMixerMeterValueView = null;
        mMixerMeterBar = null;
        mMixerMuteButton = null;
        mMixerReasonView = null;
        mMixerLastBarColor = 0;
    }

    private void clearChatViewRefs() {
        mChatStatusDotDrawable = null;
        mChatStatusText = null;
        mChatPauseButton = null;
        mChatLatestButton = null;
        mChatTabViews.clear();
        mChatScrollView = null;
        mChatListContainer = null;
        mChatEmptyView = null;
        mChatRenderedActiveTab = null;
    }

    private boolean hasValidChatViewRefs() {
        return mChatScrollView != null && mChatListContainer != null && mChatEmptyView != null;
    }

    private void scheduleNativeChatRefresh() {
        synchronized (this) {
            if (mChatRefreshPending || !mIsAttached || !"chat".equals(mActivePanel)) {
                return;
            }
            mChatRefreshPending = true;
        }
        runOnUiThreadSafe(() -> {
            synchronized (FloatingHudManager.this) {
                mChatRefreshPending = false;
            }
            renderLastKnownModel(false);
        });
    }

    private void canonicalizeMixerModelForNative(@NonNull JSONObject mixerModel) {
        try {
            JSONObject status = new JSONObject();
            status.put("text", "Monitor dijeda");
            status.put("tone", "off");
            mixerModel.put("status", status);

            JSONObject existingMeter = mixerModel.optJSONObject("meter");
            String meterLabel = existingMeter != null ? existingMeter.optString("label", "Level monitor mic") : "Level monitor mic";
            JSONObject meter = new JSONObject();
            meter.put("label", meterLabel);
            meter.put("value", 0);
            meter.put("muted", false);
            meter.put("available", false);
            mixerModel.put("meter", meter);

            JSONArray buttons = mixerModel.optJSONArray("buttons");
            if (buttons != null) {
                for (int i = 0; i < buttons.length(); i++) {
                    JSONObject b = buttons.optJSONObject(i);
                    if (b != null && "mic.mute".equals(b.optString("action"))) {
                        b.put("label", "Mute monitor");
                        b.put("active", false);
                    }
                }
            }
            mixerModel.put("rows", new JSONArray());
        } catch (JSONException ignored) {
        }
    }

    public void updateMixerMicState(
            final boolean available,
            final boolean muted,
            final int level,
            @NonNull final String statusText,
            @NonNull final String statusTone,
            @Nullable final String reason) {
        final int clampedLevel = Math.max(0, Math.min(100, level));
        runOnUiThreadSafe(() -> {
            synchronized (FloatingHudManager.this) {
                if (!"mixer".equals(mActivePanel) || !mIsAttached || mPanelContainer == null) {
                    return;
                }
                mNativeMicHasState = true;
                mNativeMicAvailable = available;
                mNativeMicMuted = muted;
                mNativeMicLevel = clampedLevel;
                mNativeMicStatusText = statusText;
                mNativeMicStatusTone = statusTone;
                mNativeMicReason = reason;

                if (mMixerStatusText == null
                        && mMixerMeterBar == null
                        && mMixerMeterValueView == null
                        && mMixerMuteButton == null
                        && mMixerReasonView == null) {
                    return;
                }
                applyNativeMicStateToViewsLocked();
            }
        });
    }

    private void applyNativeMicStateToViewsLocked() {
        if (mMixerStatusDotDrawable != null) {
            mMixerStatusDotDrawable.setColor(toneColor(mNativeMicStatusTone));
        }
        if (mMixerStatusText != null) {
            mMixerStatusText.setText(mNativeMicStatusText);
        }
        if (mMixerMuteButton != null) {
            String muteLabel = resolveMixerMuteButtonLabel(mNativeMicMuted);
            mMixerMuteButton.setText(muteLabel);
            mMixerMuteButton.setContentDescription(muteLabel);
            mMixerMuteButton.setTextColor(mNativeMicMuted ? C_TEXT : C_TEXT_DIM);
            mMixerMuteButton.setBackground(rounded(
                    dp(10),
                    mNativeMicMuted ? C_ACCENT_BLUE : C_SURFACE_SOFT,
                    dp(1),
                    mNativeMicMuted ? C_ACCENT : C_BORDER_SUBTLE));
        }
        if (mMixerMeterValueView != null) {
            String stateText = !mNativeMicAvailable
                    ? "Tidak tersedia"
                    : (mNativeMicMuted ? "Mute" : mNativeMicLevel + "%");
            int stateColor = !mNativeMicAvailable ? C_OFF : (mNativeMicMuted ? C_WARN : C_ACCENT);
            mMixerMeterValueView.setText(stateText);
            mMixerMeterValueView.setTextColor(stateColor);
        }
        if (mMixerMeterBar != null) {
            mMixerMeterBar.setProgress(mNativeMicMuted || !mNativeMicAvailable ? 0 : mNativeMicLevel);
            int barColor = (mNativeMicMuted || !mNativeMicAvailable) ? C_OFF : C_ACCENT;
            if (mMixerLastBarColor != barColor && mMixerMeterBar.getProgressDrawable() != null) {
                mMixerMeterBar.getProgressDrawable().setColorFilter(barColor, PorterDuff.Mode.SRC_IN);
                mMixerLastBarColor = barColor;
            }
        }
        if (mMixerReasonView != null) {
            boolean wasVisible = mMixerReasonView.getVisibility() == View.VISIBLE;
            boolean hasReason = !TextUtils.isEmpty(mNativeMicReason);
            mMixerReasonView.setText(hasReason ? mNativeMicReason : "");
            mMixerReasonView.setVisibility(hasReason ? View.VISIBLE : View.GONE);
            if (wasVisible != hasReason) {
                layoutWindow(true);
                if (mRoot != null) {
                    mRoot.post(this::clampAfterContentChange);
                }
            }
        }
    }

    private String resolveMixerMuteButtonLabel(boolean muted) {
        if (mNativeModeBActive || (mNativeMicStatusText != null && mNativeMicStatusText.startsWith("Mode B"))) {
            return muted ? "Unmute Mic" : "Mute Mic";
        }
        return muted ? "Unmute monitor" : "Mute monitor";
    }

    private void runOnUiThreadSafe(@NonNull Runnable task) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            task.run();
        } else {
            mMainHandler.post(task);
        }
    }

    private void showPanelPlaceholder(@NonNull String panelId) {
        if (mPanelContainer == null) {
            return;
        }
        resetRenderedCache();
        clearMixerViewRefs();
        clearChatViewRefs();
        mPanelContainer.removeAllViews();
        mPanelContainer.addView(buildPanelSwitcherBar(panelId));
        mPanelContainer.addView(buildHeader(panelTitle(panelId), null, "Menunggu aplikasi", "warn", false, false));
        mPanelContainer.addView(buildEmpty("Data panel dimuat saat aplikasi aktif."));
    }

    public void renderLastKnownModel(final boolean markStale) {
        runOnUiThreadSafe(() -> {
            synchronized (FloatingHudManager.this) {
                if (mActivePanel == null || !mIsAttached || mPanelContainer == null) {
                    return;
                }
                if (mIsTrackingSlider) {
                    mDeferredRenderAfterDrag = true;
                    mDeferredRenderStale = markStale;
                    return;
                }
                final String activePanel = mActivePanel;
                String cachedJson = mPanelModels.get(activePanel);
                if (cachedJson == null) {
                    cachedJson = mLastModelJson;
                }
                if (cachedJson == null) {
                    return;
                }
                if (activePanel.equals(mLastRenderedPanelId)
                        && markStale == mLastRenderedStale
                        && cachedJson.equals(mLastRenderedModelJson)
                        && mPanelContainer.getChildCount() > 0) {
                    return;
                }
                try {
                    JSONObject cached = new JSONObject(cachedJson);
                    if (!activePanel.equals(cached.optString("panel"))) {
                        return;
                    }
                    if ("chat".equals(activePanel)
                            && activePanel.equals(mLastRenderedPanelId)
                            && hasValidChatViewRefs()) {
                        updateChatPanelInPlaceLocked(cached, markStale);
                        mLastRenderedModelJson = cachedJson;
                        mLastRenderedStale = markStale;
                        return;
                    }
                    renderModel(cached, markStale);
                    mLastRenderedPanelId = activePanel;
                    mLastRenderedModelJson = cachedJson;
                    mLastRenderedStale = markStale;
                    layoutWindow(true);
                    if (mRoot != null) {
                        mRoot.post(this::clampAfterContentChange);
                    }
                } catch (JSONException ignored) {
                }
            }
        });
    }

    private void updateChatPanelInPlaceLocked(@NonNull JSONObject model, boolean stale) {
        JSONObject status = model.optJSONObject("status");
        String statusText = status != null ? status.optString("text", "") : "";
        String tone = status != null ? status.optString("tone", "off") : "off";
        boolean paused = model.optBoolean("paused", mNativeChatPaused);
        int unread = model.optInt("unreadCount", mNativeChatPaused ? mNativePausedUnread : mNativeUnreadCount);

        if (mNativeTikTokHasState) {
            if (paused) {
                statusText = unread > 0 ? "Dijeda · " + unread + " baru" : "Dijeda";
                tone = "warn";
            } else if (stale && !mNativeTikTokActive) {
                statusText = "Status terakhir";
                tone = "warn";
            } else {
                statusText = mNativeTikTokStatusText;
                tone = mNativeTikTokStatusTone;
            }
        } else if (stale && !paused) {
            statusText = "Status terakhir";
            tone = "warn";
        }
        if (mChatStatusDotDrawable != null) {
            mChatStatusDotDrawable.setColor(toneColor(tone));
        }
        if (mChatStatusText != null) {
            mChatStatusText.setText(statusText);
        }
        if (mChatPauseButton != null) {
            mChatPauseButton.setText(paused ? "Lanjutkan" : "Jeda");
            mChatPauseButton.setTextColor(paused ? C_TEXT : C_TEXT_DIM);
            mChatPauseButton.setBackground(rounded(dp(10),
                    paused ? C_ACCENT_BLUE : C_SURFACE_SOFT,
                    dp(1), paused ? C_ACCENT : C_BORDER_SUBTLE));
        }
        if (mChatLatestButton != null) {
            mChatLatestButton.setText(unread > 0 ? "Terbaru (+" + unread + ")" : "Ke Terbaru");
            mChatLatestButton.setTextColor(unread > 0 ? C_TEXT : C_TEXT_DIM);
            mChatLatestButton.setBackground(rounded(dp(10),
                    unread > 0 ? C_WARN : C_SURFACE_SOFT,
                    dp(1), unread > 0 ? C_WARN : C_BORDER_SUBTLE));
        }

        String activeTab = model.optString("activeTab", "chat");
        JSONObject tabCounts = model.optJSONObject("tabCounts");
        for (java.util.Map.Entry<String, TextView> entry : mChatTabViews.entrySet()) {
            String tabId = entry.getKey();
            boolean active = tabId.equals(activeTab);
            TextView chip = entry.getValue();
            int count = tabCounts != null ? tabCounts.optInt(tabId, 0) : 0;
            String baseLabel = capitalizeShort(tabId);
            chip.setText(count > 0 ? (baseLabel + " (" + Math.min(99, count) + ")") : baseLabel);
            chip.setTextColor(active ? C_TEXT : C_TEXT_DIM);
            chip.setTypeface(Typeface.DEFAULT, active ? Typeface.BOLD : Typeface.NORMAL);
            chip.setBackground(rounded(dp(10), active ? C_ACCENT_BLUE : C_SURFACE_SOFT, 0, Color.TRANSPARENT));
        }

        JSONArray rows = model.optJSONArray("rows");
        int rowCount = rows != null ? rows.length() : 0;
        if (mChatListContainer != null) {
            mChatListContainer.removeAllViews();
            for (int i = 0; i < rowCount; i++) {
                JSONObject row = rows.optJSONObject(i);
                if (row != null) {
                    mChatListContainer.addView(buildRow(row));
                }
            }
        }
        if (mChatScrollView != null) {
            mChatScrollView.setVisibility(rowCount > 0 ? View.VISIBLE : View.GONE);
            if (!activeTab.equals(mChatRenderedActiveTab)) {
                mChatRenderedActiveTab = activeTab;
                mChatScrollView.scrollTo(0, 0);
            }
        }
        if (mChatEmptyView != null) {
            mChatEmptyView.setText(model.optString("emptyText", "Belum ada data."));
            mChatEmptyView.setVisibility(rowCount > 0 ? View.GONE : View.VISIBLE);
        }
    }

    private void renderModel(@NonNull JSONObject model, boolean stale) {
        if (mPanelContainer == null) {
            return;
        }

        mBindingModel = true;
        try {
            clearMixerViewRefs();
            clearChatViewRefs();
            mPanelContainer.removeAllViews();

            final String panelId = model.optString("panel", "");
            final boolean isOverviewPanel = "overview".equals(panelId);
            final boolean isMixerPanel = "mixer".equals(panelId);
            final boolean isChatPanel = "chat".equals(panelId);
            final boolean isMusicPanel = "music".equals(panelId);
            final boolean isSoundboardPanel = "soundboard".equals(panelId);

            // Top persistent 1-tap panel switcher strip + Back-to-Launcher
            mPanelContainer.addView(buildPanelSwitcherBar(panelId));

            String title = model.optString("title", "SYNTXRR");
            String subtitle = model.optString("subtitle", "");
            JSONObject status = model.optJSONObject("status");
            String statusText = status != null ? status.optString("text", "") : "";
            String tone = status != null ? status.optString("tone", "off") : "off";
            if (isMixerPanel && mNativeMicHasState && !mNativeModeBActive) {
                statusText = mNativeMicStatusText;
                tone = mNativeMicStatusTone;
            } else if (isChatPanel && mNativeTikTokHasState) {
                boolean paused = model.optBoolean("paused", mNativeChatPaused);
                int unread = model.optInt("unreadCount", mNativeChatPaused ? mNativePausedUnread : mNativeUnreadCount);
                if (paused) {
                    statusText = unread > 0 ? "Dijeda · " + unread + " baru" : "Dijeda";
                    tone = "warn";
                } else if (stale && !mNativeTikTokActive) {
                    statusText = "Status terakhir";
                    tone = "warn";
                } else {
                    statusText = mNativeTikTokStatusText;
                    tone = mNativeTikTokStatusTone;
                }
            } else if (stale && (isChatPanel || isOverviewPanel) && !mNativeTikTokActive && !mNativeModeBActive) {
                statusText = "Status terakhir";
                tone = "warn";
            }

            mPanelContainer.addView(buildHeader(title, subtitle, statusText, tone, isMixerPanel, isChatPanel));

            // Optional alert banner (error or caution)
            JSONObject alert = model.optJSONObject("alert");
            if (alert != null && !TextUtils.isEmpty(alert.optString("text", ""))) {
                mPanelContainer.addView(buildAlertBanner(
                        alert.optString("text", ""),
                        alert.optString("tone", "warn")));
            }

            // Metrics 2x2 Grid (Overview)
            JSONArray metrics = model.optJSONArray("metrics");
            if (metrics != null && metrics.length() > 0) {
                mPanelContainer.addView(buildMetricsGrid(metrics));
            }

            // Structured Sections (Overview)
            JSONArray sections = model.optJSONArray("sections");
            if (sections != null && sections.length() > 0) {
                for (int i = 0; i < sections.length(); i++) {
                    JSONObject sec = sections.optJSONObject(i);
                    if (sec != null) {
                        mPanelContainer.addView(buildSectionCard(sec));
                    }
                }
            }

            // Tabs (Chat)
            JSONArray tabs = model.optJSONArray("tabs");
            String activeTab = model.optString("activeTab", "");
            if (tabs != null && tabs.length() > 0) {
                mPanelContainer.addView(buildTabs(tabs, activeTab, model.optJSONObject("tabCounts"), isChatPanel));
            }
            if (isChatPanel) {
                mChatRenderedActiveTab = activeTab;
            }

            boolean hasBody = (metrics != null && metrics.length() > 0)
                    || (sections != null && sections.length() > 0);

            if (isMusicPanel) {
                // Dedicated Music Layout: Now Playing Hero -> Error Banner (above) -> 4-icon Transport -> Volume Slider -> Upcoming Queue
                JSONArray rows = model.optJSONArray("rows");
                if (rows != null && rows.length() > 0) {
                    JSONObject nowRow = rows.optJSONObject(0);
                    if (nowRow != null) {
                        mPanelContainer.addView(buildMusicHeroCard(nowRow, tone));
                        hasBody = true;
                    }
                }
                JSONArray buttons = model.optJSONArray("buttons");
                if (buttons != null && buttons.length() > 0) {
                    mPanelContainer.addView(buildMusicTransportBar(buttons));
                    hasBody = true;
                }
                JSONArray sliders = model.optJSONArray("sliders");
                if (sliders != null) {
                    for (int i = 0; i < sliders.length(); i++) {
                        JSONObject slider = sliders.optJSONObject(i);
                        if (slider != null) {
                            mPanelContainer.addView(buildSlider(slider));
                            hasBody = true;
                        }
                    }
                }
                if (rows != null && rows.length() > 1) {
                    TextView qTitle = text("Antrean Berikutnya", 9.5f, C_TEXT_DIM, true);
                    qTitle.setPadding(dp(2), dp(6), dp(2), dp(3));
                    mPanelContainer.addView(qTitle);

                    LinearLayout qList = new LinearLayout(mContext);
                    qList.setOrientation(LinearLayout.VERTICAL);
                    for (int i = 1; i < rows.length(); i++) {
                        JSONObject r = rows.optJSONObject(i);
                        if (r != null) qList.addView(buildRow(r));
                    }
                    ScrollView scroll = new ScrollView(mContext);
                    scroll.setVerticalScrollBarEnabled(true);
                    scroll.addView(qList, new FrameLayout.LayoutParams(
                            FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT));
                    int listMaxPx = maxAvailablePanelBodyHeightPx(model.optInt("listHeightDp", 104));
                    LinearLayout.LayoutParams sLp = new LinearLayout.LayoutParams(
                            LinearLayout.LayoutParams.MATCH_PARENT, Math.min(dp(104), listMaxPx));
                    mPanelContainer.addView(scroll, sLp);
                }
            } else {
                // Standard / Overview / Chat / Soundboard / Mixer body
                JSONArray buttons = model.optJSONArray("buttons");
                if (buttons != null && buttons.length() > 0) {
                    if (isOverviewPanel && buttons.length() > 2) {
                        mPanelContainer.addView(buildOverviewQuickActionsGrid(buttons));
                    } else {
                        mPanelContainer.addView(buildButtons(buttons, isMixerPanel, isChatPanel));
                    }
                    hasBody = true;
                }

                JSONObject grid = model.optJSONObject("grid");
                if (grid != null) {
                    View gridView = buildGrid(grid, isSoundboardPanel);
                    if (gridView != null) {
                        mPanelContainer.addView(gridView);
                        hasBody = true;
                    }
                }

                JSONArray sliders = model.optJSONArray("sliders");
                if (sliders != null && sliders.length() > 0) {
                    for (int i = 0; i < sliders.length(); i++) {
                        JSONObject slider = sliders.optJSONObject(i);
                        if (slider != null) {
                            mPanelContainer.addView(buildSlider(slider));
                            hasBody = true;
                        }
                    }
                }

                JSONObject meter = model.optJSONObject("meter");
                boolean showMeter = meter != null && (!isMixerPanel || !"mode_b".equals(model.optString("mode", "")));
                if (showMeter) {
                    mPanelContainer.addView(buildMeter(meter, isMixerPanel));
                    hasBody = true;
                }

                JSONArray rows = (isMixerPanel && mNativeMicHasState && !mNativeModeBActive)
                        ? null
                        : model.optJSONArray("rows");
                int rowCount = rows != null ? rows.length() : 0;
                if (isChatPanel || rowCount > 0) {
                    LinearLayout list = new LinearLayout(mContext);
                    list.setOrientation(LinearLayout.VERTICAL);
                    for (int i = 0; i < rowCount; i++) {
                        JSONObject row = rows.optJSONObject(i);
                        if (row != null) {
                            list.addView(buildRow(row));
                        }
                    }

                    ScrollView scroll = new ScrollView(mContext);
                    scroll.setVerticalScrollBarEnabled(true);
                    scroll.setClipToPadding(false);
                    scroll.addView(list, new FrameLayout.LayoutParams(
                            FrameLayout.LayoutParams.MATCH_PARENT,
                            FrameLayout.LayoutParams.WRAP_CONTENT));

                    int preferredH = model.optInt("listHeightDp", isChatPanel ? 176 : 0);
                    int cappedH = preferredH > 0 ? maxAvailablePanelBodyHeightPx(preferredH) : 0;
                    LinearLayout.LayoutParams scrollParams = new LinearLayout.LayoutParams(
                            LinearLayout.LayoutParams.MATCH_PARENT,
                            cappedH > 0 ? cappedH : LinearLayout.LayoutParams.WRAP_CONTENT);
                    scrollParams.topMargin = dp(4);
                    scroll.setVisibility(rowCount > 0 ? View.VISIBLE : View.GONE);
                    mPanelContainer.addView(scroll, scrollParams);

                    if (isChatPanel) {
                        mChatScrollView = scroll;
                        mChatListContainer = list;

                        int emptyH = cappedH > 0 ? cappedH : dp(156);
                        TextView emptyView = buildEmpty(model.optString("emptyText", "Belum ada data."));
                        emptyView.setMinimumHeight(emptyH);
                        emptyView.setGravity(Gravity.CENTER);
                        emptyView.setVisibility(rowCount > 0 ? View.GONE : View.VISIBLE);
                        LinearLayout.LayoutParams emptyParams = new LinearLayout.LayoutParams(
                                LinearLayout.LayoutParams.MATCH_PARENT, emptyH);
                        emptyParams.topMargin = dp(4);
                        mPanelContainer.addView(emptyView, emptyParams);
                        mChatEmptyView = emptyView;
                    }
                    hasBody = true;
                }
            }

            if (isMixerPanel) {
                TextView reasonView = text(
                        mNativeMicHasState && !TextUtils.isEmpty(mNativeMicReason) ? mNativeMicReason : "",
                        9.5f, C_TEXT_DIM, false);
                reasonView.setPadding(dp(8), dp(6), dp(8), dp(6));
                reasonView.setMaxLines(3);
                reasonView.setEllipsize(TextUtils.TruncateAt.END);
                reasonView.setBackground(rounded(dp(10), C_SURFACE_SOFT, 0, Color.TRANSPARENT));
                LinearLayout.LayoutParams reasonParams = new LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
                reasonParams.topMargin = dp(6);
                reasonView.setLayoutParams(reasonParams);
                reasonView.setVisibility(
                        mNativeMicHasState && !TextUtils.isEmpty(mNativeMicReason)
                                ? View.VISIBLE
                                : View.GONE);
                mMixerReasonView = reasonView;
                mPanelContainer.addView(reasonView);
            }

            if (!hasBody) {
                mPanelContainer.addView(buildEmpty(model.optString("emptyText", "Belum ada data.")));
            }
        } finally {
            mBindingModel = false;
        }
    }

    private View buildPanelSwitcherBar(@NonNull String activePanelId) {
        HorizontalScrollView scroll = new HorizontalScrollView(mContext);
        scroll.setHorizontalScrollBarEnabled(false);
        LinearLayout.LayoutParams sLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        sLp.bottomMargin = dp(8);
        scroll.setLayoutParams(sLp);

        LinearLayout bar = new LinearLayout(mContext);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);

        // Launcher button
        LinearLayout launcherBtn = new LinearLayout(mContext);
        launcherBtn.setOrientation(LinearLayout.HORIZONTAL);
        launcherBtn.setGravity(Gravity.CENTER);
        launcherBtn.setMinimumWidth(dp(40));
        launcherBtn.setMinimumHeight(dp(38));
        launcherBtn.setPadding(dp(8), dp(4), dp(8), dp(4));
        launcherBtn.setBackground(rounded(dp(10), C_SURFACE_SOFT, dp(1), C_BORDER_SUBTLE));
        launcherBtn.setContentDescription("Menu Utama HUD");
        launcherBtn.setOnClickListener(v -> showToolbar());
        launcherBtn.addView(vectorIcon(R.drawable.ic_hud_apps, dp(16), C_TEXT_DIM));
        bar.addView(launcherBtn);

        for (int i = 0; i < PANEL_IDS.length; i++) {
            final String pId = PANEL_IDS[i];
            if ("overview".equals(pId) && !mIncludeOverview) continue;
            if (!"overview".equals(pId) && !mEnabledPanels.contains(pId)) continue;

            boolean isActive = pId.equals(activePanelId);
            LinearLayout chip = new LinearLayout(mContext);
            chip.setOrientation(LinearLayout.HORIZONTAL);
            chip.setGravity(Gravity.CENTER);
            chip.setMinimumHeight(dp(38));
            chip.setPadding(dp(8), dp(4), dp(9), dp(4));
            chip.setBackground(rounded(dp(10),
                    isActive ? C_ACCENT_BLUE : C_SURFACE_SOFT,
                    dp(1), isActive ? C_ACCENT : C_BORDER_SUBTLE));
            chip.setContentDescription(PANEL_LABELS[i]);
            chip.setOnClickListener(v -> {
                if (!pId.equals(mActivePanel)) {
                    openPanel(pId);
                    emitCommand("hud.openPanel", pId, 0);
                }
            });

            chip.addView(vectorIcon(iconResForPanel(pId), dp(14), isActive ? C_TEXT : C_TEXT_DIM));
            TextView lbl = text(PANEL_SHORT_LABELS[i], 10f, isActive ? C_TEXT : C_TEXT_DIM, isActive);
            lbl.setSingleLine(true);
            LinearLayout.LayoutParams lLp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
            lLp.setMarginStart(dp(4));
            chip.addView(lbl, lLp);

            LinearLayout.LayoutParams chipLp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
            chipLp.setMarginStart(dp(5));
            bar.addView(chip, chipLp);
        }

        scroll.addView(bar, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT));
        return scroll;
    }

    private View buildHeader(
            String title,
            @Nullable String subtitle,
            String statusText,
            String tone,
            boolean captureMixerRefs,
            boolean captureChatRefs) {
        LinearLayout wrap = new LinearLayout(mContext);
        wrap.setOrientation(LinearLayout.VERTICAL);
        wrap.setPadding(dp(2), 0, dp(2), dp(8));

        LinearLayout header = new LinearLayout(mContext);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);

        TextView titleView = text(title, 13f, C_TEXT, true);
        titleView.setSingleLine(true);
        titleView.setEllipsize(TextUtils.TruncateAt.END);
        header.addView(titleView, new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

        LinearLayout pill = new LinearLayout(mContext);
        pill.setOrientation(LinearLayout.HORIZONTAL);
        pill.setGravity(Gravity.CENTER_VERTICAL);
        pill.setPadding(dp(7), dp(3), dp(7), dp(3));
        pill.setBackground(rounded(dp(10), C_SURFACE_SOFT, 0, Color.TRANSPARENT));

        View dot = new View(mContext);
        GradientDrawable dotDrawable = new GradientDrawable();
        dotDrawable.setShape(GradientDrawable.OVAL);
        dotDrawable.setColor(toneColor(tone));
        dot.setBackground(dotDrawable);
        LinearLayout.LayoutParams dotParams = new LinearLayout.LayoutParams(dp(7), dp(7));
        pill.addView(dot, dotParams);

        if (captureMixerRefs) {
            mMixerStatusDotDrawable = dotDrawable;
        } else if (captureChatRefs) {
            mChatStatusDotDrawable = dotDrawable;
        }

        if (!statusText.isEmpty() || captureMixerRefs || captureChatRefs) {
            TextView statusView = text(statusText, 9.5f, C_TEXT, true);
            statusView.setSingleLine(true);
            statusView.setEllipsize(TextUtils.TruncateAt.END);
            LinearLayout.LayoutParams statusParams =
                    new LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT,
                            LinearLayout.LayoutParams.WRAP_CONTENT);
            statusParams.setMarginStart(dp(5));
            pill.addView(statusView, statusParams);
            if (captureMixerRefs) {
                mMixerStatusText = statusView;
            } else if (captureChatRefs) {
                mChatStatusText = statusView;
            }
        }
        LinearLayout.LayoutParams pillLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        pillLp.setMarginStart(dp(6));
        header.addView(pill, pillLp);
        wrap.addView(header);

        if (subtitle != null && !subtitle.isEmpty()) {
            TextView subView = text(subtitle, 9.5f, C_TEXT_DIM, false);
            subView.setSingleLine(true);
            subView.setEllipsize(TextUtils.TruncateAt.END);
            LinearLayout.LayoutParams sLp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
            sLp.topMargin = dp(2);
            wrap.addView(subView, sLp);
        }
        return wrap;
    }

    private View buildAlertBanner(@NonNull String message, @NonNull String tone) {
        int bg = "off".equals(tone) ? 0x33EF4444 : 0x33F59E0B;
        int border = "off".equals(tone) ? 0x88EF4444 : 0x88F59E0B;
        TextView alert = text(message, 10f, C_TEXT, false);
        alert.setPadding(dp(9), dp(7), dp(9), dp(7));
        alert.setMaxLines(3);
        alert.setEllipsize(TextUtils.TruncateAt.END);
        alert.setBackground(rounded(dp(10), bg, dp(1), border));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = dp(7);
        alert.setLayoutParams(lp);
        return alert;
    }

    private View buildMetricsGrid(@NonNull JSONArray metrics) {
        LinearLayout wrap = new LinearLayout(mContext);
        wrap.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams wrapLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        wrapLp.bottomMargin = dp(6);
        wrap.setLayoutParams(wrapLp);

        LinearLayout row = null;
        for (int i = 0; i < metrics.length(); i++) {
            if (i % 2 == 0) {
                row = new LinearLayout(mContext);
                row.setOrientation(LinearLayout.HORIZONTAL);
                LinearLayout.LayoutParams rLp = new LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
                if (i > 0) rLp.topMargin = dp(6);
                wrap.addView(row, rLp);
            }
            JSONObject m = metrics.optJSONObject(i);
            if (m == null || row == null) continue;

            LinearLayout card = new LinearLayout(mContext);
            card.setOrientation(LinearLayout.VERTICAL);
            card.setPadding(dp(9), dp(7), dp(9), dp(7));
            card.setBackground(rounded(dp(11), C_SURFACE_CARD, dp(1), C_BORDER_SUBTLE));

            TextView lbl = text(m.optString("label", ""), 9f, C_TEXT_DIM, false);
            lbl.setSingleLine(true);
            card.addView(lbl);

            String tone = m.optString("tone", "");
            int valColor = tone.isEmpty() ? C_TEXT : toneColor(tone);
            TextView val = text(m.optString("value", "—"), 12f, valColor, true);
            val.setSingleLine(true);
            val.setEllipsize(TextUtils.TruncateAt.END);
            LinearLayout.LayoutParams vLp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
            vLp.topMargin = dp(2);
            card.addView(val, vLp);

            LinearLayout.LayoutParams cLp = new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f);
            if (i % 2 == 1) cLp.setMarginStart(dp(6));
            row.addView(card, cLp);
        }
        return wrap;
    }

    private View buildSectionCard(@NonNull JSONObject section) {
        LinearLayout card = new LinearLayout(mContext);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(9), dp(7), dp(9), dp(7));
        card.setBackground(rounded(dp(11), C_SURFACE_SOFT, dp(1), C_BORDER_SUBTLE));
        LinearLayout.LayoutParams cLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        cLp.bottomMargin = dp(6);
        card.setLayoutParams(cLp);

        String title = section.optString("title", "");
        if (!title.isEmpty()) {
            TextView t = text(title, 9.5f, C_ACCENT, true);
            t.setPadding(0, 0, 0, dp(4));
            card.addView(t);
        }

        JSONArray items = section.optJSONArray("items");
        if (items != null) {
            for (int i = 0; i < items.length(); i++) {
                JSONObject it = items.optJSONObject(i);
                if (it == null) continue;
                LinearLayout line = new LinearLayout(mContext);
                line.setOrientation(LinearLayout.HORIZONTAL);
                line.setGravity(Gravity.CENTER_VERTICAL);
                if (i > 0) {
                    LinearLayout.LayoutParams lLp = new LinearLayout.LayoutParams(
                            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
                    lLp.topMargin = dp(3);
                    line.setLayoutParams(lLp);
                }

                TextView k = text(it.optString("label", ""), 9.5f, C_TEXT_DIM, false);
                k.setSingleLine(true);
                line.addView(k, new LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT));

                String tStr = it.optString("tone", "");
                int vColor = tStr.isEmpty() ? C_TEXT : toneColor(tStr);
                TextView v = text(it.optString("value", ""), 10f, vColor, true);
                v.setGravity(Gravity.END);
                v.setMaxLines(2);
                v.setEllipsize(TextUtils.TruncateAt.END);
                LinearLayout.LayoutParams vLp = new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f);
                vLp.setMarginStart(dp(8));
                line.addView(v, vLp);
                card.addView(line);
            }
        }
        return card;
    }

    private View buildOverviewQuickActionsGrid(@NonNull JSONArray buttons) {
        LinearLayout wrap = new LinearLayout(mContext);
        wrap.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams wrapLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        wrapLp.topMargin = dp(2);
        wrap.setLayoutParams(wrapLp);

        LinearLayout row = null;
        int cols = 2;
        for (int i = 0; i < buttons.length(); i++) {
            if (i % cols == 0) {
                row = new LinearLayout(mContext);
                row.setOrientation(LinearLayout.HORIZONTAL);
                LinearLayout.LayoutParams rLp = new LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
                if (i > 0) rLp.topMargin = dp(5);
                wrap.addView(row, rLp);
            }
            JSONObject button = buttons.optJSONObject(i);
            if (button == null || row == null) continue;

            final String action = button.optString("action", "");
            final String id = button.optString("id", "");
            boolean active = button.optBoolean("active", false);
            String label = button.optString("label", "");

            LinearLayout btn = new LinearLayout(mContext);
            btn.setOrientation(LinearLayout.HORIZONTAL);
            btn.setGravity(Gravity.CENTER);
            btn.setMinimumHeight(dp(44));
            btn.setPadding(dp(8), dp(6), dp(8), dp(6));
            btn.setBackground(rounded(dp(10),
                    active ? C_ACCENT_BLUE : C_SURFACE_CARD,
                    dp(1), active ? C_ACCENT : C_BORDER_SUBTLE));

            if ("hud.openPanel".equals(action)) {
                btn.addView(vectorIcon(iconResForPanel(id), dp(14), active ? C_TEXT : C_ACCENT));
            } else if ("mic.mute".equals(action)) {
                btn.addView(vectorIcon(active ? R.drawable.ic_hud_mic_off : R.drawable.ic_hud_mic,
                        dp(14), C_TEXT));
            } else if ("music.toggle".equals(action)) {
                btn.addView(vectorIcon(active ? R.drawable.ic_hud_pause : R.drawable.ic_hud_play,
                        dp(14), C_TEXT));
            }

            TextView tv = text(label, 10.5f, C_TEXT, true);
            tv.setSingleLine(true);
            tv.setEllipsize(TextUtils.TruncateAt.END);
            LinearLayout.LayoutParams tLp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
            tLp.setMarginStart(dp(5));
            btn.addView(tv, tLp);

            btn.setClickable(true);
            btn.setFocusable(true);
            btn.setContentDescription(label);
            btn.setOnClickListener(v -> handleActionTrigger(action, id));

            LinearLayout.LayoutParams bLp = new LinearLayout.LayoutParams(0, dp(44), 1f);
            if (i % cols != 0) bLp.setMarginStart(dp(5));
            row.addView(btn, bLp);
        }
        return wrap;
    }

    private View buildMusicHeroCard(@NonNull JSONObject row, @NonNull String tone) {
        LinearLayout card = new LinearLayout(mContext);
        card.setOrientation(LinearLayout.HORIZONTAL);
        card.setGravity(Gravity.CENTER_VERTICAL);
        card.setPadding(dp(10), dp(9), dp(10), dp(9));
        card.setBackground(rounded(dp(12), C_SURFACE_CARD, dp(1), C_BORDER_SUBTLE));
        LinearLayout.LayoutParams cLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        cLp.bottomMargin = dp(8);
        card.setLayoutParams(cLp);

        FrameLayout art = new FrameLayout(mContext);
        art.setBackground(rounded(dp(10), 0x3338BDF8, 0, Color.TRANSPARENT));
        ImageView note = vectorIcon(R.drawable.ic_hud_music, dp(20), "ok".equals(tone) ? C_OK : C_ACCENT);
        FrameLayout.LayoutParams nLp = new FrameLayout.LayoutParams(dp(20), dp(20));
        nLp.gravity = Gravity.CENTER;
        art.addView(note, nLp);
        card.addView(art, new LinearLayout.LayoutParams(dp(38), dp(38)));

        LinearLayout info = new LinearLayout(mContext);
        info.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams iLp = new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f);
        iLp.setMarginStart(dp(9));

        TextView title = text(row.optString("label", "Tidak ada lagu aktif"), 11.5f, C_TEXT, true);
        title.setMaxLines(2);
        title.setEllipsize(TextUtils.TruncateAt.END);
        info.addView(title);

        String sub = row.optString("sub", "");
        if (!sub.isEmpty()) {
            TextView subV = text(sub, 9.5f, C_TEXT_DIM, false);
            subV.setMaxLines(2);
            subV.setEllipsize(TextUtils.TruncateAt.END);
            LinearLayout.LayoutParams sLp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
            sLp.topMargin = dp(2);
            info.addView(subV, sLp);
        }
        card.addView(info, iLp);
        return card;
    }

    private View buildMusicTransportBar(@NonNull JSONArray buttons) {
        // Map buttons by id so visual order is [Prev] [Play/Pause] [Next] [Mute]
        JSONObject prev = findButtonById(buttons, "prev");
        JSONObject play = findButtonById(buttons, "play");
        JSONObject next = findButtonById(buttons, "next");
        JSONObject mute = findButtonById(buttons, "mute");
        JSONObject[] ordered = {prev, play, next, mute};

        LinearLayout row = new LinearLayout(mContext);
        row.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams rLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        rLp.bottomMargin = dp(8);
        row.setLayoutParams(rLp);

        boolean first = true;
        for (JSONObject b : ordered) {
            if (b == null) continue;
            final String action = b.optString("action", "");
            final String id = b.optString("id", "");
            final boolean active = b.optBoolean("active", false);
            final String label = b.optString("label", "");

            LinearLayout btn = new LinearLayout(mContext);
            btn.setOrientation(LinearLayout.VERTICAL);
            btn.setGravity(Gravity.CENTER);
            btn.setMinimumHeight(dp(46));
            btn.setPadding(dp(4), dp(5), dp(4), dp(5));

            boolean isPrimaryPlay = "play".equals(id);
            int bgColor = isPrimaryPlay
                    ? (active ? C_ACCENT_BLUE : C_SURFACE_CARD)
                    : (active && "mute".equals(id) ? 0x66EF4444 : C_SURFACE_SOFT);
            int borderColor = isPrimaryPlay && active ? C_ACCENT
                    : (active && "mute".equals(id) ? C_ERR : C_BORDER_SUBTLE);
            btn.setBackground(rounded(dp(11), bgColor, dp(1), borderColor));

            @DrawableRes int iconRes = R.drawable.ic_hud_play;
            if ("prev".equals(id)) iconRes = R.drawable.ic_hud_prev;
            else if ("next".equals(id)) iconRes = R.drawable.ic_hud_next;
            else if ("play".equals(id)) iconRes = active ? R.drawable.ic_hud_pause : R.drawable.ic_hud_play;
            else if ("mute".equals(id)) iconRes = active ? R.drawable.ic_hud_mute : R.drawable.ic_hud_unmute;

            btn.addView(vectorIcon(iconRes, dp(16), C_TEXT));
            TextView lbl = text(label, 9f, active ? C_TEXT : C_TEXT_DIM, true);
            lbl.setSingleLine(true);
            LinearLayout.LayoutParams tLp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
            tLp.topMargin = dp(2);
            btn.addView(lbl, tLp);

            btn.setClickable(true);
            btn.setFocusable(true);
            btn.setContentDescription(label);
            btn.setOnClickListener(v -> emitCommand(action, id, 0));

            LinearLayout.LayoutParams bLp = new LinearLayout.LayoutParams(0, dp(46), 1f);
            if (!first) bLp.setMarginStart(dp(5));
            first = false;
            row.addView(btn, bLp);
        }
        return row;
    }

    @Nullable
    private static JSONObject findButtonById(@NonNull JSONArray buttons, @NonNull String targetId) {
        for (int i = 0; i < buttons.length(); i++) {
            JSONObject b = buttons.optJSONObject(i);
            if (b != null && targetId.equals(b.optString("id", ""))) {
                return b;
            }
        }
        return null;
    }

    private View buildTabs(JSONArray tabs, String activeTab, @Nullable JSONObject tabCounts, boolean captureChatRefs) {
        if (captureChatRefs) {
            mChatTabViews.clear();
        }
        int count = tabs.length();
        LinearLayout row = new LinearLayout(mContext);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setPadding(0, 0, 0, dp(5));

        boolean fitEqually = count > 0 && count <= 4;
        for (int i = 0; i < count; i++) {
            JSONObject tab = tabs.optJSONObject(i);
            if (tab == null) {
                continue;
            }
            final String id = tab.optString("id", "");
            String label = tab.optString("label", id);
            int tabCount = tabCounts != null ? tabCounts.optInt(id, 0) : 0;
            String chipText = tabCount > 0 ? (label + " (" + Math.min(99, tabCount) + ")") : label;
            boolean active = id.equals(activeTab);

            TextView chip = text(chipText, 9.5f, active ? C_TEXT : C_TEXT_DIM, active);
            chip.setGravity(Gravity.CENTER);
            chip.setSingleLine(true);
            chip.setEllipsize(TextUtils.TruncateAt.END);
            chip.setMinHeight(dp(44));
            chip.setPadding(dp(4), 0, dp(4), 0);
            chip.setBackground(rounded(dp(10), active ? C_ACCENT_BLUE : C_SURFACE_SOFT, 0, Color.TRANSPARENT));
            chip.setContentDescription(label);
            chip.setClickable(true);
            chip.setFocusable(true);
            chip.setOnClickListener(v -> emitCommand("chat.tab", id, 0));

            if (captureChatRefs && !id.isEmpty()) {
                mChatTabViews.put(id, chip);
            }

            LinearLayout.LayoutParams chipParams;
            if (fitEqually) {
                chipParams = new LinearLayout.LayoutParams(0, dp(44), 1f);
            } else {
                chip.setMinWidth(dp(44));
                chip.setPadding(dp(10), 0, dp(10), 0);
                chipParams = new LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.WRAP_CONTENT, dp(44));
            }
            if (row.getChildCount() > 0) {
                chipParams.setMarginStart(dp(4));
            }
            row.addView(chip, chipParams);
        }

        if (fitEqually) {
            row.setLayoutParams(new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT));
            return row;
        }

        HorizontalScrollView scroll = new HorizontalScrollView(mContext);
        scroll.setHorizontalScrollBarEnabled(false);
        scroll.setClipToPadding(false);
        scroll.addView(row, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT,
                FrameLayout.LayoutParams.WRAP_CONTENT));
        return scroll;
    }

    private View buildRow(JSONObject row) {
        LinearLayout item = new LinearLayout(mContext);
        item.setOrientation(LinearLayout.VERTICAL);
        item.setPadding(dp(9), dp(7), dp(9), dp(7));
        item.setBackground(rounded(dp(10), C_SURFACE_SOFT, 0, Color.TRANSPARENT));

        LinearLayout.LayoutParams itemParams = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        itemParams.bottomMargin = dp(4);
        item.setLayoutParams(itemParams);

        LinearLayout topRow = new LinearLayout(mContext);
        topRow.setOrientation(LinearLayout.HORIZONTAL);
        topRow.setGravity(Gravity.CENTER_VERTICAL);

        TextView label = text(row.optString("label", ""), 11f, C_TEXT, true);
        label.setSingleLine(true);
        label.setEllipsize(TextUtils.TruncateAt.END);
        topRow.addView(label, new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

        String trailing = row.optString("trailing", "");
        if (!trailing.isEmpty()) {
            TextView trailingView = text(trailing, 9.5f, C_ACCENT, true);
            LinearLayout.LayoutParams trailingParams =
                    new LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT,
                            LinearLayout.LayoutParams.WRAP_CONTENT);
            trailingParams.setMarginStart(dp(6));
            topRow.addView(trailingView, trailingParams);
        }
        item.addView(topRow);

        String sub = row.optString("sub", "");
        if (!sub.isEmpty()) {
            TextView subView = text(sub, 9.5f, C_TEXT_DIM, false);
            subView.setMaxLines(2);
            subView.setEllipsize(TextUtils.TruncateAt.END);
            LinearLayout.LayoutParams sLp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
            sLp.topMargin = dp(2);
            item.addView(subView, sLp);
        }

        final String action = row.optString("action", "");
        final String id = row.optString("id", "");
        if (!action.isEmpty() && !"noop".equals(action)) {
            item.setClickable(true);
            item.setFocusable(true);
            item.setOnClickListener(v -> handleActionTrigger(action, id));
        }
        return item;
    }

    private View buildButtons(JSONArray buttons, boolean captureMixerRefs, boolean captureChatRefs) {
        LinearLayout row = new LinearLayout(mContext);
        row.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams rowParams = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        rowParams.bottomMargin = dp(6);
        row.setLayoutParams(rowParams);

        int count = buttons.length();
        for (int i = 0; i < count; i++) {
            JSONObject button = buttons.optJSONObject(i);
            if (button == null) {
                continue;
            }
            final String action = button.optString("action", "");
            final String id = button.optString("id", "");
            boolean active = button.optBoolean("active", false);
            String label = button.optString("label", "");
            if (captureMixerRefs && "mic.mute".equals(action) && mNativeMicHasState && !mNativeModeBActive) {
                active = mNativeMicMuted;
                label = resolveMixerMuteButtonLabel(mNativeMicMuted);
            }

            int bgColor = active ? C_ACCENT_BLUE : C_SURFACE_SOFT;
            int borderColor = active ? C_ACCENT : C_BORDER_SUBTLE;
            if (captureChatRefs && "chat.latest".equals(action) && active) {
                bgColor = C_WARN;
                borderColor = C_WARN;
            }

            TextView view = text(label, 10.5f, active ? C_TEXT : C_TEXT_DIM, true);
            view.setGravity(Gravity.CENTER);
            view.setSingleLine(true);
            view.setEllipsize(TextUtils.TruncateAt.END);
            view.setMinHeight(dp(44));
            view.setContentDescription(label);
            view.setBackground(rounded(dp(10), bgColor, dp(1), borderColor));

            LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(0, dp(44), 1f);
            if (i > 0) {
                params.setMarginStart(dp(5));
            }
            if (!action.isEmpty() && !"noop".equals(action)) {
                view.setClickable(true);
                view.setFocusable(true);
                view.setOnClickListener(v -> handleActionTrigger(action, id));
            }
            if (captureMixerRefs && "mic.mute".equals(action)) {
                mMixerMuteButton = view;
            }
            if (captureChatRefs) {
                if ("chat.pause".equals(action)) mChatPauseButton = view;
                else if ("chat.latest".equals(action)) mChatLatestButton = view;
            }
            row.addView(view, params);
        }
        return row;
    }

    private void handleActionTrigger(@NonNull String action, @Nullable String id) {
        if ("hud.openPanel".equals(action) && id != null && !id.isEmpty()) {
            openPanel(id);
            emitCommand(action, id, 0);
            return;
        }
        if ("chat.pause".equals(action)) {
            boolean paused = toggleNativeChatPause();
            emitCommand(action, id, paused ? 1 : 0);
            return;
        }
        if ("chat.latest".equals(action)) {
            jumpNativeChatToLatest();
            emitCommand(action, id, 0);
            return;
        }
        emitCommand(action, id, 0);
    }

    @Nullable
    private View buildGrid(JSONObject grid, boolean isSoundboardPanel) {
        JSONArray items = grid.optJSONArray("items");
        if (items == null || items.length() == 0) {
            return null;
        }

        int columns = isSoundboardPanel
                ? Math.max(2, Math.min(3, grid.optInt("columns", 3)))
                : Math.max(1, Math.min(4, grid.optInt("columns", 3)));
        int innerWidth = panelWidthPx() - dp(PANEL_PADDING_DP) * 2;
        int gap = dp(6);
        int cellW = Math.max(dp(46), (innerWidth - gap * (columns - 1)) / columns);
        int cellH = isSoundboardPanel ? Math.max(dp(48), Math.min(dp(58), cellW)) : cellW;

        LinearLayout wrap = new LinearLayout(mContext);
        wrap.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams wrapParams = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        wrapParams.bottomMargin = dp(6);
        wrap.setLayoutParams(wrapParams);

        LinearLayout row = null;
        for (int i = 0; i < items.length(); i++) {
            if (i % columns == 0) {
                row = new LinearLayout(mContext);
                row.setOrientation(LinearLayout.HORIZONTAL);
                LinearLayout.LayoutParams rowParams = new LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.MATCH_PARENT,
                        LinearLayout.LayoutParams.WRAP_CONTENT);
                if (i > 0) rowParams.topMargin = gap;
                wrap.addView(row, rowParams);
            }

            JSONObject item = items.optJSONObject(i);
            if (item == null || row == null) {
                continue;
            }

            final String action = item.optString("action", "");
            final String id = item.optString("id", "");
            boolean active = item.optBoolean("active", false);
            String label = item.optString("label", "");

            TextView cell = text(label, 10f, C_TEXT, active);
            cell.setGravity(Gravity.CENTER);
            cell.setMaxLines(2);
            cell.setEllipsize(TextUtils.TruncateAt.END);
            cell.setPadding(dp(5), dp(4), dp(5), dp(4));
            cell.setMinHeight(cellH);
            cell.setContentDescription(label);
            cell.setBackground(rounded(dp(11),
                    active ? C_ACCENT_BLUE : C_SURFACE_CARD,
                    dp(1), active ? C_ACCENT : C_BORDER_SUBTLE));

            LinearLayout.LayoutParams cellParams = new LinearLayout.LayoutParams(0, cellH, 1f);
            if (i % columns != 0) {
                cellParams.setMarginStart(gap);
            }
            if (!action.isEmpty() && !"noop".equals(action)) {
                cell.setClickable(true);
                cell.setFocusable(true);
                cell.setOnClickListener(v -> emitCommand(action, id, 0));
            }
            row.addView(cell, cellParams);
        }
        return wrap;
    }

    private View buildSlider(JSONObject slider) {
        LinearLayout wrap = new LinearLayout(mContext);
        wrap.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams wrapParams = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        wrapParams.topMargin = dp(4);
        wrap.setLayoutParams(wrapParams);

        final String action = slider.optString("action", "");
        final String id = slider.optString("id", "");
        int max = Math.max(1, slider.optInt("max", 100));
        int value = Math.max(0, Math.min(max, slider.optInt("value", 0)));

        LinearLayout labelRow = new LinearLayout(mContext);
        labelRow.setOrientation(LinearLayout.HORIZONTAL);
        labelRow.setGravity(Gravity.CENTER_VERTICAL);

        TextView label = text(slider.optString("label", ""), 10f, C_TEXT_DIM, false);
        label.setSingleLine(true);
        labelRow.addView(label, new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

        TextView valueView = text(value + "%", 10f, C_ACCENT, true);
        labelRow.addView(valueView);
        wrap.addView(labelRow);

        SeekBar seekBar = new SeekBar(mContext);
        seekBar.setMax(max);
        seekBar.setProgress(value);
        seekBar.setMinimumHeight(dp(34));
        if (seekBar.getProgressDrawable() != null) {
            seekBar.getProgressDrawable().setColorFilter(C_ACCENT_BLUE, PorterDuff.Mode.SRC_IN);
        }
        if (seekBar.getThumb() != null) {
            seekBar.getThumb().setColorFilter(C_ACCENT, PorterDuff.Mode.SRC_IN);
        }
        seekBar.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override
            public void onProgressChanged(SeekBar bar, int progress, boolean fromUser) {
                valueView.setText(progress + "%");
                if (fromUser && !mBindingModel) {
                    emitCommand(action, id, progress);
                }
            }

            @Override
            public void onStartTrackingTouch(SeekBar bar) {
                synchronized (FloatingHudManager.this) {
                    mIsTrackingSlider = true;
                }
            }

            @Override
            public void onStopTrackingTouch(SeekBar bar) {
                final boolean shouldFlush;
                final boolean flushStale;
                synchronized (FloatingHudManager.this) {
                    mIsTrackingSlider = false;
                    shouldFlush = mDeferredRenderAfterDrag;
                    flushStale = mDeferredRenderStale;
                    mDeferredRenderAfterDrag = false;
                    mDeferredRenderStale = false;
                }
                if (shouldFlush) {
                    renderLastKnownModel(flushStale);
                }
            }
        });
        wrap.addView(seekBar, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));
        return wrap;
    }

    private View buildMeter(JSONObject meter, boolean captureMixerRefs) {
        LinearLayout wrap = new LinearLayout(mContext);
        wrap.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams wrapParams = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        wrapParams.topMargin = dp(4);
        wrap.setLayoutParams(wrapParams);

        String label = meter.optString("label", "Level monitor mic");
        boolean muted = meter.optBoolean("muted", false);
        boolean available = meter.optBoolean("available", true);
        int value = Math.max(0, Math.min(100, meter.optInt("value", 0)));
        if (captureMixerRefs && mNativeMicHasState) {
            muted = mNativeMicMuted;
            available = mNativeMicAvailable;
            value = mNativeMicLevel;
        }

        LinearLayout labelRow = new LinearLayout(mContext);
        labelRow.setOrientation(LinearLayout.HORIZONTAL);
        labelRow.setGravity(Gravity.CENTER_VERTICAL);

        TextView labelView = text(label, 10.5f, C_TEXT_DIM, false);
        labelView.setSingleLine(true);
        labelRow.addView(labelView, new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

        String stateText = !available ? "Tidak tersedia" : (muted ? "Mute" : value + "%");
        int stateColor = !available ? C_OFF : (muted ? C_WARN : C_ACCENT);
        TextView stateView = text(stateText, 9.5f, stateColor, true);
        labelRow.addView(stateView);
        wrap.addView(labelRow);

        ProgressBar bar = new ProgressBar(mContext, null, android.R.attr.progressBarStyleHorizontal);
        bar.setMax(100);
        bar.setProgress(muted || !available ? 0 : value);
        int barColor = muted || !available ? C_OFF : C_ACCENT;
        if (bar.getProgressDrawable() != null) {
            bar.getProgressDrawable().setColorFilter(barColor, PorterDuff.Mode.SRC_IN);
        }
        wrap.addView(bar, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, dp(6)));

        if (captureMixerRefs) {
            mMixerMeterValueView = stateView;
            mMixerMeterBar = bar;
            mMixerLastBarColor = barColor;
        }
        return wrap;
    }

    private TextView buildEmpty(String message) {
        TextView empty = text(message, 10.5f, C_TEXT_DIM, false);
        empty.setGravity(Gravity.CENTER);
        empty.setPadding(dp(8), dp(14), dp(8), dp(14));
        return empty;
    }

    // =========================================================================
    // GEOMETRY / POSITIONING / SAFE AREA CLAMPING
    // =========================================================================

    private void updateBubbleGeometry(int sizeDp, int opacityPercent, boolean alignLeft) {
        DisplayMetrics metrics = mContext.getResources().getDisplayMetrics();
        int clampedSizeDp = Math.min(BUBBLE_MAX_DP, Math.max(BUBBLE_MIN_DP, sizeDp));
        mSizePx = (int) (clampedSizeDp * metrics.density);
        mOpacityPercent = Math.min(100, Math.max(30, opacityPercent));
        mAlignLeft = alignLeft;

        if (mBubble != null) {
            ViewGroup.LayoutParams bubbleParams = mBubble.getLayoutParams();
            if (bubbleParams != null) {
                bubbleParams.width = mSizePx;
                bubbleParams.height = mSizePx;
                mBubble.setLayoutParams(bubbleParams);
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                mBubble.setElevation(dp(8));
            }
            mBubble.setAlpha(mOpacityPercent / 100f);

            View icon = mBubble.findViewById(R.id.floating_hud_icon);
            if (icon != null) {
                ViewGroup.LayoutParams iconParams = icon.getLayoutParams();
                if (iconParams != null) {
                    int iconSize = Math.max(dp(18), Math.round(mSizePx * 0.56f));
                    iconParams.width = iconSize;
                    iconParams.height = iconSize;
                    icon.setLayoutParams(iconParams);
                }
            }
        }

        if (mRoot != null) {
            mRoot.setAlpha(1f);
        }
    }

    private void applySideOrder() {
        if (mRoot == null || mBubble == null || mContent == null) {
            return;
        }

        boolean bubbleFirst = mAlignLeft;
        if (bubbleFirst != mAppliedLeftOrder || mRoot.getChildCount() != 2) {
            mRoot.removeAllViews();
            if (bubbleFirst) {
                mRoot.addView(mBubble);
                mRoot.addView(mContent);
            } else {
                mRoot.addView(mContent);
                mRoot.addView(mBubble);
            }
            mAppliedLeftOrder = bubbleFirst;
        }

        ViewGroup.LayoutParams raw = mContent.getLayoutParams();
        if (raw instanceof LinearLayout.LayoutParams) {
            LinearLayout.LayoutParams lp = (LinearLayout.LayoutParams) raw;
            lp.setMarginStart(bubbleFirst ? dp(GAP_DP) : 0);
            lp.setMarginEnd(bubbleFirst ? 0 : dp(GAP_DP));
            mContent.setLayoutParams(lp);
        }
    }

    private void updateContentWidth() {
        if (mContent == null) {
            return;
        }
        ViewGroup.LayoutParams raw = mContent.getLayoutParams();
        if (raw instanceof LinearLayout.LayoutParams) {
            LinearLayout.LayoutParams lp = (LinearLayout.LayoutParams) raw;
            lp.width = contentWidthPx();
            lp.height = LinearLayout.LayoutParams.WRAP_CONTENT;
            mContent.setLayoutParams(lp);
        }
    }

    private boolean isLandscapeOrientation() {
        return mContext.getResources().getConfiguration().orientation == Configuration.ORIENTATION_LANDSCAPE
                || mScreenW > mScreenH;
    }

    private int safeAvailableContentWidthPx(int minDp, int preferredDp) {
        int usableScreen = Math.max(dp(minDp),
                mScreenW - mLeftInsetPx - mRightInsetPx - mSizePx - dp(GAP_DP + 16));
        return Math.min(dp(preferredDp), usableScreen);
    }

    private int panelWidthPx() {
        int preferred = isLandscapeOrientation() ? PANEL_WIDTH_LANDSCAPE_DP : PANEL_WIDTH_PORTRAIT_DP;
        return safeAvailableContentWidthPx(216, preferred);
    }

    private int contentWidthPx() {
        if (mActivePanel != null) {
            return panelWidthPx();
        }
        if (mToolbarVisible) {
            return safeAvailableContentWidthPx(176, LAUNCHER_WIDTH_DP);
        }
        return 0;
    }

    private int maxAvailablePanelBodyHeightPx(int preferredDp) {
        int safeH = Math.max(dp(120), mScreenH - mTopInsetPx - mBottomInsetPx - dp(196));
        return Math.min(dp(preferredDp), safeH);
    }

    private int windowWidthPx() {
        int content = contentWidthPx();
        return mSizePx + (content > 0 ? content + dp(GAP_DP) : 0);
    }

    private void layoutWindow(boolean keepBubbleAnchor) {
        if (mParams == null || mRoot == null) {
            return;
        }

        refreshBounds();

        int windowW = windowWidthPx();
        int minX = mLeftInsetPx;
        int maxX = Math.max(minX, mScreenW - mRightInsetPx - windowW);

        int anchorX;
        if (keepBubbleAnchor && mBubbleScreenX >= 0) {
            anchorX = mBubbleScreenX;
        } else {
            anchorX = mAlignLeft
                    ? Math.max(minX, dp(16))
                    : Math.max(minX, mScreenW - mRightInsetPx - mSizePx - dp(16));
        }

        int x = mAlignLeft ? anchorX : anchorX - (windowW - mSizePx);
        mParams.x = Math.min(Math.max(x, minX), maxX);
        mBubbleScreenX = mAlignLeft ? mParams.x : mParams.x + (windowW - mSizePx);

        int anchorY = mBubbleScreenY >= 0 ? mBubbleScreenY : Math.max(mTopInsetPx, dp(120));
        int contentH = mContent != null && mContent.getVisibility() == View.VISIBLE
                ? mContent.getHeight() : 0;
        int neededH = Math.max(mSizePx, contentH);
        int maxY = Math.max(mTopInsetPx, mScreenH - mBottomInsetPx - neededH);
        mParams.y = Math.min(Math.max(anchorY, mTopInsetPx), maxY);
        mBubbleScreenY = mParams.y;

        updateViewLayoutSafe();
    }

    private void clampAfterContentChange() {
        if (!mIsAttached || mParams == null || mRoot == null || mWindowManager == null) {
            return;
        }
        refreshBounds();

        int contentH = mContent != null && mContent.getVisibility() == View.VISIBLE
                ? mContent.getHeight() : 0;
        int neededH = Math.max(mSizePx, contentH);
        int maxY = Math.max(mTopInsetPx, mScreenH - mBottomInsetPx - neededH);

        int windowW = windowWidthPx();
        int minX = mLeftInsetPx;
        int maxX = Math.max(minX, mScreenW - mRightInsetPx - windowW);

        int newY = Math.min(Math.max(mParams.y, mTopInsetPx), maxY);
        int newX = Math.min(Math.max(mParams.x, minX), maxX);

        if (newX != mParams.x || newY != mParams.y) {
            mParams.x = newX;
            mParams.y = newY;
            mBubbleScreenX = mAlignLeft ? newX : newX + (windowW - mSizePx);
            mBubbleScreenY = newY;
            updateViewLayoutSafe();
        }
    }

    private void updateViewLayoutSafe() {
        if (!mIsAttached || mRoot == null || mParams == null || mWindowManager == null) {
            return;
        }
        try {
            mWindowManager.updateViewLayout(mRoot, mParams);
        } catch (IllegalArgumentException e) {
            Log.w(TAG, "updateViewLayout gagal: " + e.getMessage());
        }
    }

    private void refreshBounds() {
        DisplayMetrics metrics = mContext.getResources().getDisplayMetrics();
        int width = metrics.widthPixels;
        int height = metrics.heightPixels;
        int top = 0;
        int bottom = 0;
        int left = 0;
        int right = 0;

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && mWindowManager != null) {
            try {
                WindowMetrics windowMetrics = mWindowManager.getCurrentWindowMetrics();
                Rect bounds = windowMetrics.getBounds();
                width = bounds.width();
                height = bounds.height();
                WindowInsets insets = windowMetrics.getWindowInsets();
                android.graphics.Insets bars = insets.getInsetsIgnoringVisibility(
                        WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                top = bars.top;
                bottom = bars.bottom;
                left = bars.left;
                right = bars.right;
            } catch (Exception e) {
                Log.w(TAG, "Tidak dapat membaca window metrics: " + e.getMessage());
            }
        }

        if (top == 0) {
            int statusBarId = mContext.getResources()
                    .getIdentifier("status_bar_height", "dimen", "android");
            if (statusBarId > 0) {
                top = mContext.getResources().getDimensionPixelSize(statusBarId);
            }
        }

        mScreenW = width;
        mScreenH = height;
        mTopInsetPx = top + dp(4);
        mBottomInsetPx = bottom + dp(4);
        mLeftInsetPx = left + dp(4);
        mRightInsetPx = right + dp(4);
    }

    // =========================================================================
    // TOUCH HANDLING
    // =========================================================================

    private int clickThresholdPx() {
        return Math.max(CLICK_THRESHOLD_PX, dp(7));
    }

    private void setupBubbleTouch() {
        if (mBubble == null || mParams == null) {
            return;
        }
        final View bubble = mBubble;
        bubble.setOnTouchListener((v, event) -> {
            if (mParams == null || !mIsAttached) {
                return false;
            }

            int threshold = clickThresholdPx();
            switch (event.getActionMasked()) {
                case MotionEvent.ACTION_DOWN:
                    mDownRawX = event.getRawX();
                    mDownRawY = event.getRawY();
                    mDownBubbleX = mBubbleScreenX;
                    mDownBubbleY = mBubbleScreenY;
                    mHasDragged = false;
                    return true;

                case MotionEvent.ACTION_MOVE: {
                    int dx = (int) (event.getRawX() - mDownRawX);
                    int dy = (int) (event.getRawY() - mDownRawY);

                    if (!mHasDragged && (Math.abs(dx) > threshold || Math.abs(dy) > threshold)) {
                        mHasDragged = true;
                    }
                    if (mHasDragged) {
                        mBubbleScreenX = mDownBubbleX + dx;
                        mBubbleScreenY = mDownBubbleY + dy;
                        layoutWindow(true);
                    }
                    return true;
                }

                case MotionEvent.ACTION_UP: {
                    float totalX = Math.abs(event.getRawX() - mDownRawX);
                    float totalY = Math.abs(event.getRawY() - mDownRawY);

                    if (!mHasDragged && totalX < threshold && totalY < threshold) {
                        v.performClick();
                        toggleHud();
                    } else {
                        updateSideFromBubblePosition();
                    }
                    return true;
                }

                case MotionEvent.ACTION_CANCEL:
                    if (mHasDragged) {
                        updateSideFromBubblePosition();
                    }
                    mHasDragged = false;
                    return true;

                default:
                    return false;
            }
        });

        bubble.setOnClickListener(v -> {
            // Handled via OnTouchListener
        });
    }

    private void updateSideFromBubblePosition() {
        refreshBounds();
        boolean shouldAlignLeft = (mBubbleScreenX + mSizePx / 2) < (mScreenW / 2);
        if (shouldAlignLeft != mAlignLeft) {
            mAlignLeft = shouldAlignLeft;
            applySideOrder();
        }
        layoutWindow(true);
        if (mRoot != null) {
            mRoot.post(this::clampAfterContentChange);
        }
    }

    // =========================================================================
    // SCREEN LOCK / SERVICE RECOVERY
    // =========================================================================

    private void handleScreenOff() {
        if (!mWantedVisible) {
            return;
        }
        collapseContent();
        removeWindowOnly();
    }

    private void handleScreenOn() {
        if (!mWantedVisible || mIsAttached) {
            return;
        }
        if (reattachWindow()) {
            updateBubbleVisualStateLocked();
            layoutWindow(true);
            Log.i(TAG, "HUD dipulihkan setelah layar aktif kembali.");
        }
    }

    private void registerScreenReceiver() {
        if (mScreenReceiverRegistered) {
            return;
        }
        try {
            IntentFilter filter = new IntentFilter();
            filter.addAction(Intent.ACTION_SCREEN_OFF);
            filter.addAction(Intent.ACTION_SCREEN_ON);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                mContext.registerReceiver(mScreenReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
            } else {
                mContext.registerReceiver(mScreenReceiver, filter);
            }
            mScreenReceiverRegistered = true;
        } catch (Exception e) {
            Log.w(TAG, "Gagal mendaftarkan receiver status layar: " + e.getMessage());
        }
    }

    private void unregisterScreenReceiver() {
        if (!mScreenReceiverRegistered) {
            return;
        }
        try {
            mContext.unregisterReceiver(mScreenReceiver);
        } catch (Exception e) {
            Log.w(TAG, "Gagal melepas receiver status layar: " + e.getMessage());
        } finally {
            mScreenReceiverRegistered = false;
        }
    }

    private void removeWindowOnly() {
        if (!mIsAttached || mRoot == null || mWindowManager == null) {
            return;
        }
        try {
            mWindowManager.removeView(mRoot);
        } catch (IllegalArgumentException e) {
            Log.w(TAG, "HUD sudah terlepas saat removeView: " + e.getMessage());
        } catch (Exception e) {
            Log.e(TAG, "Gagal melepas HUD: " + e.getMessage(), e);
        } finally {
            mIsAttached = false;
            mIsTrackingSlider = false;
            mDeferredRenderAfterDrag = false;
            mDeferredRenderStale = false;
        }
    }

    private boolean reattachWindow() {
        if (mIsAttached || mRoot == null || mParams == null || mWindowManager == null) {
            return false;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(mContext)) {
            Log.w(TAG, "Tidak dapat memasang ulang HUD: izin overlay dicabut.");
            return false;
        }
        try {
            mWindowManager.addView(mRoot, mParams);
            mIsAttached = true;
            registerScreenReceiver();
            return true;
        } catch (Exception e) {
            Log.w(TAG, "Gagal memasang ulang HUD: " + e.getMessage());
            return false;
        }
    }

    // =========================================================================
    // HELPERS
    // =========================================================================

    private void emitCommand(@NonNull String action, @Nullable String id, int value) {
        if (mActionListener != null) {
            mActionListener.onHudCommand(action, id, value);
        }
    }

    private void notifyPanelChanged(@Nullable String panel) {
        if (mActionListener != null) {
            mActionListener.onHudPanelChanged(panel);
        }
    }

    @DrawableRes
    private int iconResForPanel(@Nullable String panelId) {
        if ("overview".equals(panelId)) return R.drawable.ic_hud_overview;
        if ("chat".equals(panelId)) return R.drawable.ic_hud_chat;
        if ("soundboard".equals(panelId)) return R.drawable.ic_hud_soundboard;
        if ("music".equals(panelId)) return R.drawable.ic_hud_music;
        if ("mixer".equals(panelId)) return R.drawable.ic_hud_mixer;
        return R.drawable.ic_hud_apps;
    }

    private String panelShortLabel(@NonNull String panelId) {
        for (int i = 0; i < PANEL_IDS.length; i++) {
            if (PANEL_IDS[i].equals(panelId)) {
                return PANEL_SHORT_LABELS[i];
            }
        }
        return panelId;
    }

    private String panelTitle(@NonNull String panelId) {
        for (int i = 0; i < PANEL_IDS.length; i++) {
            if (PANEL_IDS[i].equals(panelId)) {
                return PANEL_LABELS[i];
            }
        }
        return "SYNTXRR";
    }

    private static String capitalizeShort(@NonNull String tabId) {
        if ("chat".equals(tabId)) return "Chat";
        if ("gift".equals(tabId)) return "Gift";
        if ("like".equals(tabId)) return "Like";
        if ("follow".equals(tabId)) return "Follow";
        return tabId;
    }

    private int toneColor(String tone) {
        if ("ok".equals(tone)) {
            return C_OK;
        }
        if ("warn".equals(tone)) {
            return C_WARN;
        }
        if ("err".equals(tone)) {
            return C_ERR;
        }
        return C_OFF;
    }

    private ImageView vectorIcon(@DrawableRes int resId, int sizePx, int tintColor) {
        ImageView iv = new ImageView(mContext);
        iv.setImageResource(resId);
        iv.setColorFilter(tintColor, PorterDuff.Mode.SRC_IN);
        iv.setScaleType(ImageView.ScaleType.FIT_CENTER);
        iv.setLayoutParams(new LinearLayout.LayoutParams(sizePx, sizePx));
        return iv;
    }

    private TextView text(String value, float sizeSp, int color, boolean bold) {
        TextView view = new TextView(mContext);
        view.setText(value);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, sizeSp);
        view.setTextColor(color);
        if (bold) {
            view.setTypeface(view.getTypeface(), Typeface.BOLD);
        }
        return view;
    }

    private GradientDrawable rounded(int radiusPx, int fillColor, int strokePx, int strokeColor) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setShape(GradientDrawable.RECTANGLE);
        drawable.setCornerRadius(radiusPx);
        drawable.setColor(fillColor);
        if (strokePx > 0) {
            drawable.setStroke(strokePx, strokeColor);
        }
        return drawable;
    }

    private int dp(float value) {
        return Math.round(value * mContext.getResources().getDisplayMetrics().density);
    }

    public synchronized void destroy() {
        mWantedVisible = false;
        mChatRefreshPending = false;
        mIsTrackingSlider = false;
        mDeferredRenderAfterDrag = false;
        mDeferredRenderStale = false;
        mMainHandler.removeCallbacksAndMessages(null);
        mPendingChatTab = null;
        mPendingChatTabAtMs = 0L;
        clearNativeTikTokSession(false);
        resetRenderedCache();
        clearMixerViewRefs();
        clearChatViewRefs();
        mNativeMicHasState = false;
        mNativeModeBHasState = false;
        mNativeModeBActive = false;
        unregisterScreenReceiver();
        hideHud();
        mClickListener = null;
        mActionListener = null;
        mRoot = null;
        mBubble = null;
        mBubbleStateDot = null;
        mBubbleUnreadBadge = null;
        mContent = null;
        mToolbar = null;
        mToolbarTileViews.clear();
        mLauncherStatusDot = null;
        mLauncherStatusText = null;
        mLauncherOverviewSub = null;
        mLauncherChatBadge = null;
        mPanelContainer = null;
        mParams = null;
        mWindowManager = null;
    }
}
