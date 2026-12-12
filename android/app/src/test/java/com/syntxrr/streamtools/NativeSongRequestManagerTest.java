package com.syntxrr.streamtools;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.File;
import java.io.IOException;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Deterministic JUnit regression suite for NativeSongRequestManager:
 *  - P0 catalog error propagation vs normal 404/410 absence vs partial candidate isolation
 *  - PDM / NC / ND / <45s remote track policy enforcement
 *  - Background chat deduplication, host-only skip verification, auto-advance & fallback recovery
 *  - P1 confined local audio staging (native-local://<key>), <45s local exemption, path traversal rejection
 *  - Guarding JS resync against overwriting dirty native state
 */
public class NativeSongRequestManagerTest {

    @Rule
    public TemporaryFolder tempFolder = new TemporaryFolder();

    private File stagedAudioDir;
    private FakeHttpJsonTransport httpTransport;
    private FakeMusicPlayerGateway playerGateway;
    private FakeLiveRoomContext roomContext;
    private AtomicBoolean jsInteractive;
    private NativeSongRequestManager manager;

    @Before
    public void setUp() throws IOException {
        stagedAudioDir = tempFolder.newFolder("song_request_audio");
        httpTransport = new FakeHttpJsonTransport();
        playerGateway = new FakeMusicPlayerGateway();
        roomContext = new FakeLiveRoomContext(true, "host_uid_999", "room_777");
        jsInteractive = new AtomicBoolean(false);
        manager = new NativeSongRequestManager(
                stagedAudioDir,
                httpTransport,
                playerGateway,
                Runnable::run,
                Runnable::run,
                jsInteractive::get
        );
    }

    @Test
    public void archiveSearch200AndMetadata503ReportsServiceFailure() throws Exception {
        syncCatalogFlags(false, false, true);
        httpTransport.enqueueSearchResponse(
                archiveSearchJson(doc("ia-fail-1", "Ambient Horizon", "Artist One", "https://creativecommons.org/licenses/by/4.0/"))
        );
        httpTransport.whenUrlContains("/metadata/ia-fail-1", new HttpResult(503, null));

        NativeSongRequestManager.CatalogSearchResult result =
                manager.searchCatalogCandidates("ambient horizon", "Viewer", "v1", 5);

        assertTrue(result.items.isEmpty());
        assertEquals(1, result.providerFailures.size());
        assertEquals(503, result.providerFailures.get(0).httpStatus);
        assertTrue(result.providerFailures.get(0).retryableServiceFailure);
    }

    @Test
    public void archiveMetadata429AndSocketTimeoutReportedAsProviderFailure() throws Exception {
        syncCatalogFlags(false, false, true);
        httpTransport.enqueueSearchResponse(
                archiveSearchJson(
                        doc("ia-rate-1", "Night Breeze", "Creator A", "https://creativecommons.org/publicdomain/zero/1.0/"),
                        doc("ia-time-2", "Night Breeze Two", "Creator B", "https://creativecommons.org/licenses/by/4.0/")
                )
        );
        httpTransport.whenUrlContains("/metadata/ia-rate-1", new HttpResult(429, null));
        httpTransport.whenUrlContains("/metadata/ia-time-2", HttpResult.timeout());

        NativeSongRequestManager.CatalogSearchResult result =
                manager.searchCatalogCandidates("night breeze", "Viewer", "v2", 5);

        assertTrue(result.items.isEmpty());
        assertEquals(1, result.providerFailures.size());
        assertEquals(429, result.providerFailures.get(0).httpStatus);
        assertTrue(result.providerFailures.get(0).retryableServiceFailure);
    }

    @Test
    public void archivePartialCandidateFailureStillReturnsHealthyCandidate() throws Exception {
        syncCatalogFlags(false, false, true);
        httpTransport.enqueueSearchResponse(
                archiveSearchJson(
                        doc("ia-bad", "Cloud Drift", "Artist Bad", "https://creativecommons.org/licenses/by/4.0/"),
                        doc("ia-good", "Cloud Drift", "Artist Good", "https://creativecommons.org/licenses/by/4.0/")
                )
        );
        httpTransport.whenUrlContains("/metadata/ia-bad", new HttpResult(503, null));
        httpTransport.whenUrlContains(
                "/metadata/ia-good",
                new HttpResult(200, archiveMetadataJson(
                        "Cloud Drift",
                        "Artist Good",
                        "https://creativecommons.org/licenses/by/4.0/",
                        "track.mp3",
                        130
                ))
        );

        NativeSongRequestManager.CatalogSearchResult result =
                manager.searchCatalogCandidates("cloud drift", "Viewer", "v3", 5);

        assertEquals(1, result.items.size());
        assertEquals("ia-good", result.items.get(0).providerTrackId);
        assertEquals("internet_archive", result.items.get(0).provider);
        assertTrue(result.providerFailures.isEmpty());
    }

    @Test
    public void allCandidatesFailingReportsProviderFailureAndDoesNotBurnCooldown() throws Exception {
        syncCatalogFlags(false, false, true);
        httpTransport.enqueueSearchResponse(
                archiveSearchJson(
                        doc("ia-down", "Solar Echo", "Artist Solar", "https://creativecommons.org/licenses/by/4.0/")
                )
        );
        httpTransport.whenUrlContains("/metadata/ia-down", new HttpResult(503, null));

        NativeSongRequestManager.CommandDecision first = manager.handleChatEventInBackground(
                chatEvent(1L, 101L, "viewer_a", "ViewerA", "!play solar echo"),
                roomContext,
                null
        );
        assertEquals("processed_by_native_song_request", first.stage);
        String status = manager.getLastNativeStatusForTesting().toLowerCase();
        assertTrue("Expected sanitized provider error, got: " + status,
                status.contains("layanan katalog") && status.contains("503"));
        assertFalse("Must not misreport as not found", status.contains("tidak ditemukan"));

        // Immediate retry after provider outage must NOT be blocked by user cooldown
        httpTransport.enqueueSearchResponse(
                archiveSearchJson(
                        doc("ia-up", "Solar Echo", "Artist Solar", "https://creativecommons.org/licenses/by/4.0/")
                )
        );
        httpTransport.whenUrlContains(
                "/metadata/ia-up",
                new HttpResult(200, archiveMetadataJson(
                        "Solar Echo",
                        "Artist Solar",
                        "https://creativecommons.org/licenses/by/4.0/",
                        "solar.mp3",
                        120
                ))
        );

        NativeSongRequestManager.CommandDecision retry = manager.handleChatEventInBackground(
                chatEvent(1L, 102L, "viewer_a", "ViewerA", "!play solar echo"),
                roomContext,
                null
        );
        assertEquals("processed_by_native_song_request", retry.stage);
        assertNotNull(manager.getCurrentTrackForTesting());
        assertEquals("ia-up", manager.getCurrentTrackForTesting().providerTrackId);
    }

    @Test
    public void archiveMetadata404And410TreatedAsNormalAbsence() throws Exception {
        syncCatalogFlags(false, false, true);
        httpTransport.enqueueSearchResponse(
                archiveSearchJson(
                        doc("ia-404", "Missing Track", "Artist M", "https://creativecommons.org/licenses/by/4.0/"),
                        doc("ia-410", "Gone Track", "Artist G", "https://creativecommons.org/licenses/by/4.0/")
                )
        );
        httpTransport.whenUrlContains("/metadata/ia-404", new HttpResult(404, null));
        httpTransport.whenUrlContains("/metadata/ia-410", new HttpResult(410, null));

        NativeSongRequestManager.CatalogSearchResult result =
                manager.searchCatalogCandidates("missing track", "Viewer", "v4", 5);

        assertTrue(result.items.isEmpty());
        assertTrue("404/410 must not be recorded as service failure", result.providerFailures.isEmpty());

        httpTransport.enqueueSearchResponse(
                archiveSearchJson(doc("ia-404", "Missing Track", "Artist M", "https://creativecommons.org/licenses/by/4.0/"))
        );
        httpTransport.whenUrlContains("/metadata/ia-404", new HttpResult(404, null));
        manager.handleChatEventInBackground(
                chatEvent(1L, 103L, "viewer_b", "ViewerB", "!play missing track"),
                roomContext,
                null
        );
        assertTrue(manager.getLastNativeStatusForTesting().toLowerCase().contains("tidak ditemukan"));
    }

    @Test
    public void pdmNcNdAndShortRemoteTracksRemainRejected() throws Exception {
        syncCatalogFlags(false, false, true);
        httpTransport.enqueueSearchResponse(
                archiveSearchJson(
                        doc("ia-pdm", "PDM Track", "Artist P", "https://creativecommons.org/publicdomain/mark/1.0/"),
                        doc("ia-nc", "NC Track", "Artist N", "https://creativecommons.org/licenses/by-nc/4.0/"),
                        doc("ia-short", "Short Track", "Artist S", "https://creativecommons.org/licenses/by/4.0/")
                )
        );
        httpTransport.whenUrlContains(
                "/metadata/ia-pdm",
                new HttpResult(200, archiveMetadataJson(
                        "PDM Track",
                        "Artist P",
                        "https://creativecommons.org/publicdomain/mark/1.0/",
                        "pdm.mp3",
                        150
                ))
        );
        httpTransport.whenUrlContains(
                "/metadata/ia-nc",
                new HttpResult(200, archiveMetadataJson(
                        "NC Track",
                        "Artist N",
                        "https://creativecommons.org/licenses/by-nc/4.0/",
                        "nc.mp3",
                        150
                ))
        );
        httpTransport.whenUrlContains(
                "/metadata/ia-short",
                new HttpResult(200, archiveMetadataJson(
                        "Short Track",
                        "Artist S",
                        "https://creativecommons.org/licenses/by/4.0/",
                        "short.mp3",
                        30
                ))
        );

        NativeSongRequestManager.CatalogSearchResult result =
                manager.searchCatalogCandidates("track", "Viewer", "v5", 5);

        assertTrue(result.items.isEmpty());
        assertTrue(result.providerFailures.isEmpty());
    }

    @Test
    public void playCommandDeduplicatesByNativeSessionAndSequence() throws Exception {
        syncCatalogFlags(false, false, true);
        httpTransport.enqueueSearchResponse(
                archiveSearchJson(doc("ia-dedup", "Ocean Pulse", "Artist O", "https://creativecommons.org/licenses/by/4.0/"))
        );
        httpTransport.whenUrlContains(
                "/metadata/ia-dedup",
                new HttpResult(200, archiveMetadataJson(
                        "Ocean Pulse",
                        "Artist O",
                        "https://creativecommons.org/licenses/by/4.0/",
                        "ocean.mp3",
                        180
                ))
        );

        JSONObject event = chatEvent(9L, 55L, "viewer_dedup", "DedupUser", "!play ocean pulse");
        NativeSongRequestManager.CommandDecision first = manager.handleChatEventInBackground(event, roomContext, null);
        NativeSongRequestManager.CommandDecision duplicate = manager.handleChatEventInBackground(event, roomContext, null);

        assertEquals("processed_by_native_song_request", first.stage);
        assertEquals("native_sr_duplicate", duplicate.stage);
        assertEquals(1, playerGateway.playInvocations.size());
        assertTrue(manager.getQueueSnapshotForTesting().isEmpty());
    }

    @Test
    public void nonHostCannotExecuteNextOrSkipCommand() throws Exception {
        seedActiveAndQueuedRemoteTracks();

        NativeSongRequestManager.CommandDecision nextDenied = manager.handleChatEventInBackground(
                chatEvent(1L, 201L, "viewer_999", "RandomViewer", "!next"),
                roomContext,
                null
        );
        NativeSongRequestManager.CommandDecision skipDenied = manager.handleChatEventInBackground(
                chatEvent(1L, 202L, "viewer_999", "RandomViewer", "!skip"),
                roomContext,
                null
        );

        assertEquals("native_sr_skip_denied_non_host", nextDenied.stage);
        assertEquals("native_sr_skip_denied_non_host", skipDenied.stage);
        assertNotNull(manager.getCurrentTrackForTesting());
        assertEquals("t_active", manager.getCurrentTrackForTesting().id);
        assertEquals(1, manager.getQueueSnapshotForTesting().size());
    }

    @Test
    public void verifiedHostWithMatchingUserIdAndRoomIdCanExecuteNextAndSkip() throws Exception {
        seedActiveAndQueuedRemoteTracks();

        JSONObject hostSkip = chatEvent(1L, 301L, "host_uid_999", "Host", "!skip");
        hostSkip.put("roomId", "room_777");
        NativeSongRequestManager.CommandDecision decision =
                manager.handleChatEventInBackground(hostSkip, roomContext, null);

        assertEquals("native_sr_skip_host", decision.stage);
        assertNotNull(manager.getCurrentTrackForTesting());
        assertEquals("t_queued", manager.getCurrentTrackForTesting().id);
        assertTrue(manager.getQueueSnapshotForTesting().isEmpty());
    }

    @Test
    public void trackCompletionAutoAdvancesToNextQueuedTrack() throws Exception {
        seedActiveAndQueuedRemoteTracks();
        assertEquals("t_active", manager.getCurrentTrackForTesting().id);

        playerGateway.emitCompleted("t_active");

        assertNotNull(manager.getCurrentTrackForTesting());
        assertEquals("t_queued", manager.getCurrentTrackForTesting().id);
        assertTrue(manager.getQueueSnapshotForTesting().isEmpty());
        assertEquals("t_queued", playerGateway.lastPlay().trackId);
    }

    @Test
    public void singleTrackFailureTriggersFallbackWithoutWipingRemainingQueue() throws Exception {
        syncCatalogFlags(false, false, true);
        // Primary track search returns two Audio candidates (Audius + Archive) so fallback exists
        syncCatalogFlags(true, false, true);
        httpTransport.whenUrlContains("https://api.audius.co", new HttpResult(200, audiusDiscoveryJson("https://dn-fake.audius.local")));
        httpTransport.whenUrlContains(
                "/v1/tracks/search",
                new HttpResult(200, audiusSearchJson("aud-1", "Sunrise Loop", "Artist Audius", 160, "cc-by"))
        );
        httpTransport.enqueueSearchResponse(
                archiveSearchJson(doc("ia-fb-2", "Sunrise Loop Alt", "Artist Archive", "https://creativecommons.org/licenses/by/4.0/"))
        );
        httpTransport.whenUrlContains(
                "/metadata/ia-fb-2",
                new HttpResult(200, archiveMetadataJson(
                        "Sunrise Loop Alt",
                        "Artist Archive",
                        "https://creativecommons.org/licenses/by/4.0/",
                        "sunrise-alt.mp3",
                        145
                ))
        );

        manager.handleChatEventInBackground(
                chatEvent(2L, 1L, "u1", "UserOne", "!play sunrise loop"),
                roomContext,
                null
        );
        assertNotNull(manager.getCurrentTrackForTesting());
        String failingTrackId = manager.getCurrentTrackForTesting().id;

        // Add another viewer track behind it in queue
        httpTransport.whenUrlContains("/v1/tracks/search", new HttpResult(200, new JSONObject().put("data", new JSONArray())));
        httpTransport.enqueueSearchResponse(
                archiveSearchJson(doc("ia-keep-3", "Second Song", "Artist Two", "https://creativecommons.org/licenses/by/4.0/"))
        );
        httpTransport.whenUrlContains(
                "/metadata/ia-keep-3",
                new HttpResult(200, archiveMetadataJson(
                        "Second Song",
                        "Artist Two",
                        "https://creativecommons.org/licenses/by/4.0/",
                        "second.mp3",
                        170
                ))
        );
        manager.handleChatEventInBackground(
                chatEvent(2L, 2L, "u2", "UserTwo", "!play second song"),
                roomContext,
                null
        );
        assertEquals(1, manager.getQueueSnapshotForTesting().size());

        // Primary fails during prepare -> should switch to fallback, NOT wipe "Second Song"
        playerGateway.emitError(failingTrackId, "Stream HTTP 500");

        assertNotNull(manager.getCurrentTrackForTesting());
        assertEquals("ia-fb-2", manager.getCurrentTrackForTesting().providerTrackId);
        assertEquals(1, manager.getQueueSnapshotForTesting().size());
        assertEquals("ia-keep-3", manager.getQueueSnapshotForTesting().get(0).providerTrackId);
    }

    @Test
    public void syncedLocalTrackPlaysUnder45sAfterBackgroundAndUnsafePathsAreRejected() throws Exception {
        byte[] dummyAudio = "ID3-dummy-audio-bytes".getBytes(StandardCharsets.UTF_8);
        NativeSongRequestManager.LocalStagingResult stageRes =
                manager.stageLocalAudioBytes("studio_local_short_1", dummyAudio, "audio/mpeg", "jingle.mp3");
        assertTrue(stageRes.staged);
        assertEquals("native-local://studio_local_short_1", stageRes.nativeUri);

        // Reject unsafe traversal / arbitrary file:// paths while accepting staged short (<45s) local asset
        JSONObject syncPayload = new JSONObject();
        syncPayload.put("enabled", true);
        JSONArray queueArr = new JSONArray();

        JSONObject safeLocal = new JSONObject();
        safeLocal.put("id", "sr_local_1");
        safeLocal.put("title", "Short Intro Loop");
        safeLocal.put("artist", "Streamer");
        safeLocal.put("provider", "local_authorized");
        safeLocal.put("sourceType", "authorized_local_asset");
        safeLocal.put("url", "native-local://studio_local_short_1");
        safeLocal.put("localAssetId", "local_short_1");
        safeLocal.put("localAssetKey", "studio_local_short_1");
        safeLocal.put("mimeType", "audio/mpeg");
        safeLocal.put("durationSec", 18); // <45s exempt for authorized local asset
        queueArr.put(safeLocal);

        JSONObject traversalEntry = new JSONObject();
        traversalEntry.put("id", "sr_evil_1");
        traversalEntry.put("title", "Traversal");
        traversalEntry.put("url", "native-local://../secrets");
        traversalEntry.put("sourceType", "authorized_local_asset");
        queueArr.put(traversalEntry);

        JSONObject fileSchemeEntry = new JSONObject();
        fileSchemeEntry.put("id", "sr_evil_2");
        fileSchemeEntry.put("title", "File Scheme");
        fileSchemeEntry.put("url", "file:///data/data/com.syntxrr.streamtools/files/private.mp3");
        fileSchemeEntry.put("sourceType", "remote_url");
        queueArr.put(fileSchemeEntry);

        syncPayload.put("currentTrack", buildRemoteTrackJson("t_intro", "Remote Intro", "https://cdn.example.com/intro.mp3", 120));
        syncPayload.put("queue", queueArr);
        manager.syncFromJs(syncPayload);

        assertEquals(1, manager.getQueueSnapshotForTesting().size());
        assertEquals("sr_local_1", manager.getQueueSnapshotForTesting().get(0).id);

        // Background transitions: WebView non-interactive; remote finishes -> local short track plays cleanly
        jsInteractive.set(false);
        playerGateway.emitCompleted("t_intro");

        PlayCall played = playerGateway.lastPlay();
        assertEquals("sr_local_1", played.trackId);
        assertEquals(0L, played.minimumDurationMs);
        assertTrue(played.sourceUri.startsWith(stagedAudioDir.getAbsolutePath()));
        assertTrue(new File(played.sourceUri).exists());
    }

    @Test
    public void jsResyncDoesNotOverwriteActiveDirtyNativeState() throws Exception {
        seedActiveAndQueuedRemoteTracks();

        // Background skip makes native state dirty
        JSONObject hostSkip = chatEvent(1L, 401L, "host_uid_999", "Host", "!skip");
        hostSkip.put("roomId", "room_777");
        manager.handleChatEventInBackground(hostSkip, roomContext, null);
        assertTrue(manager.isDirtyForTesting());
        assertEquals("t_queued", manager.getCurrentTrackForTesting().id);

        // Stale JS sync payload tries to push old currentTrack + old queue + muted change
        JSONObject staleJsSync = new JSONObject();
        staleJsSync.put("enabled", true);
        staleJsSync.put("muted", true);
        staleJsSync.put("currentTrack", buildRemoteTrackJson("t_stale", "Stale Track", "https://cdn.example.com/stale.mp3", 150));
        staleJsSync.put("queue", new JSONArray().put(buildRemoteTrackJson("t_stale_q", "Stale Q", "https://cdn.example.com/sq.mp3", 150)));
        manager.syncFromJs(staleJsSync);

        // Native dirty state must be preserved until reconciled via exportAndResetDirtyState()
        assertNotNull(manager.getCurrentTrackForTesting());
        assertEquals("t_queued", manager.getCurrentTrackForTesting().id);
        assertTrue(manager.getQueueSnapshotForTesting().isEmpty());

        JSONObject exported = manager.exportAndResetDirtyState();
        assertTrue(exported.getBoolean("dirty"));
        assertFalse(exported.getBoolean("muted"));
        assertEquals("t_queued", exported.getJSONObject("currentTrack").getString("id"));
        assertFalse(manager.isDirtyForTesting());
    }

    // =========================================================================
    // TEST HELPERS & DETERMINISTIC FAKES
    // =========================================================================

    private void syncCatalogFlags(boolean audius, boolean wikimedia, boolean archive) throws JSONException {
        JSONObject cfg = new JSONObject();
        cfg.put("enabled", true);
        cfg.put("maxQueueSize", 5);
        cfg.put("cooldownSec", 15);
        cfg.put("enableAudiusCatalog", audius);
        cfg.put("enableWikimediaCatalog", wikimedia);
        cfg.put("enableOpenCcCatalog", archive);
        manager.syncFromJs(cfg);
    }

    private void seedActiveAndQueuedRemoteTracks() throws JSONException {
        JSONObject sync = new JSONObject();
        sync.put("enabled", true);
        sync.put("maxQueueSize", 5);
        sync.put("cooldownSec", 15);
        sync.put("muted", false);
        sync.put("volumeUnit", 0.85);
        sync.put("currentTrack", buildRemoteTrackJson("t_active", "Active Song", "https://cdn.example.com/active.mp3", 150));
        sync.put("queue", new JSONArray().put(
                buildRemoteTrackJson("t_queued", "Next Queued Song", "https://cdn.example.com/next.mp3", 160)
        ));
        manager.syncFromJs(sync);
    }

    private static JSONObject buildRemoteTrackJson(String id, String title, String url, long durSec) throws JSONException {
        JSONObject obj = new JSONObject();
        obj.put("id", id);
        obj.put("title", title);
        obj.put("artist", "Artist");
        obj.put("provider", "internet_archive");
        obj.put("providerTrackId", id);
        obj.put("sourceType", "remote_url");
        obj.put("url", url);
        obj.put("mimeType", "audio/mpeg");
        obj.put("durationSec", durSec);
        obj.put("requester", "Viewer");
        obj.put("licenseType", "CC BY 4.0");
        return obj;
    }

    private static JSONObject chatEvent(
            long sessionId,
            long sequence,
            String userId,
            String nickname,
            String content
    ) throws JSONException {
        JSONObject ev = new JSONObject();
        ev.put("method", "WebcastChatMessage");
        ev.put("nativeSessionId", sessionId);
        ev.put("nativeSequence", sequence);
        ev.put("userId", userId);
        ev.put("nickname", nickname);
        ev.put("username", nickname.toLowerCase());
        ev.put("content", content);
        return ev;
    }

    private static JSONObject doc(String identifier, String title, String creator, String licenseUrl) throws JSONException {
        JSONObject d = new JSONObject();
        d.put("identifier", identifier);
        d.put("title", title);
        d.put("creator", creator);
        d.put("licenseurl", licenseUrl);
        return d;
    }

    private static JSONObject archiveSearchJson(JSONObject... docs) throws JSONException {
        JSONArray arr = new JSONArray();
        for (JSONObject d : docs) {
            arr.put(d);
        }
        return new JSONObject().put("response", new JSONObject().put("docs", arr));
    }

    private static JSONObject archiveMetadataJson(
            String title,
            String creator,
            String licenseUrl,
            String fileName,
            long durationSec
    ) throws JSONException {
        JSONObject metadata = new JSONObject()
                .put("title", title)
                .put("creator", creator)
                .put("licenseurl", licenseUrl);
        JSONObject fileObj = new JSONObject()
                .put("name", fileName)
                .put("length", durationSec);
        return new JSONObject()
                .put("metadata", metadata)
                .put("files", new JSONArray().put(fileObj));
    }

    private static JSONObject audiusDiscoveryJson(String origin) throws JSONException {
        return new JSONObject().put("data", new JSONArray().put(origin));
    }

    private static JSONObject audiusSearchJson(
            String id,
            String title,
            String artist,
            long durationSec,
            String licenseText
    ) throws JSONException {
        JSONObject track = new JSONObject()
                .put("id", id)
                .put("title", title)
                .put("is_delete", false)
                .put("is_streamable", true)
                .put("is_stream_gated", false)
                .put("duration", durationSec)
                .put("license", licenseText)
                .put("user", new JSONObject().put("name", artist))
                .put("access", new JSONObject().put("stream", true));
        return new JSONObject().put("data", new JSONArray().put(track));
    }

    private static final class HttpResult {
        final int statusCode;
        @Nullable
        final JSONObject body;
        final boolean timeout;

        HttpResult(int statusCode, @Nullable JSONObject body) {
            this.statusCode = statusCode;
            this.body = body;
            this.timeout = false;
        }

        private HttpResult(int statusCode, @Nullable JSONObject body, boolean timeout) {
            this.statusCode = statusCode;
            this.body = body;
            this.timeout = timeout;
        }

        static HttpResult timeout() {
            return new HttpResult(0, null, true);
        }
    }

    private static final class FakeHttpJsonTransport implements NativeSongRequestManager.HttpJsonTransport {
        private final List<JSONObject> queuedSearchResponses = new ArrayList<>();
        private final Map<String, HttpResult> urlRules = new LinkedHashMap<>();

        void enqueueSearchResponse(@NonNull JSONObject body) {
            queuedSearchResponses.add(body);
        }

        void whenUrlContains(@NonNull String fragment, @NonNull HttpResult result) {
            urlRules.put(fragment, result);
        }

        @Override
        @NonNull
        public NativeSongRequestManager.HttpJsonResponse getJson(@NonNull String urlString) throws IOException {
            if (urlString.contains("advancedsearch.php") && !queuedSearchResponses.isEmpty()) {
                return new NativeSongRequestManager.HttpJsonResponse(200, queuedSearchResponses.remove(0));
            }
            for (Map.Entry<String, HttpResult> entry : urlRules.entrySet()) {
                if (urlString.contains(entry.getKey())) {
                    HttpResult res = entry.getValue();
                    if (res.timeout) {
                        throw new SocketTimeoutException("Simulated timeout for " + urlString);
                    }
                    return new NativeSongRequestManager.HttpJsonResponse(res.statusCode, res.body);
                }
            }
            return new NativeSongRequestManager.HttpJsonResponse(404, null);
        }
    }

    private static final class PlayCall {
        final String trackId;
        final String sourceUri;
        final float volume;
        final long minimumDurationMs;

        PlayCall(String trackId, String sourceUri, float volume, long minimumDurationMs) {
            this.trackId = trackId;
            this.sourceUri = sourceUri;
            this.volume = volume;
            this.minimumDurationMs = minimumDurationMs;
        }
    }

    private static final class FakeMusicPlayerGateway implements NativeSongRequestManager.MusicPlayerGateway {
        final List<PlayCall> playInvocations = new ArrayList<>();
        @Nullable
        private NativeMusicPlayer.OnMusicEventListener listener;
        @Nullable
        private NativeMusicPlayer.MusicSnapshot status;
        private boolean muted = false;
        private float volume = 0.85f;

        @Override
        public void setBackgroundEventListener(@Nullable NativeMusicPlayer.OnMusicEventListener listener) {
            this.listener = listener;
        }

        @Override
        public boolean playUri(
                @NonNull String trackId,
                @NonNull String title,
                @NonNull String artist,
                @NonNull String sourceUri,
                float volume,
                long minimumDurationMs
        ) {
            playInvocations.add(new PlayCall(trackId, sourceUri, volume, minimumDurationMs));
            status = new NativeMusicPlayer.MusicSnapshot(trackId, title, artist, "playing", true, 0L, 120_000L, null);
            return true;
        }

        @Override
        public void stop() {
            status = new NativeMusicPlayer.MusicSnapshot("", "", "", "stopped", false, 0L, 0L, null);
        }

        @Override
        @Nullable
        public NativeMusicPlayer.MusicSnapshot getStatus() {
            return status;
        }

        @Override
        public boolean isMuted() {
            return muted;
        }

        @Override
        public float getVolume() {
            return volume;
        }

        @NonNull
        PlayCall lastPlay() {
            return playInvocations.get(playInvocations.size() - 1);
        }

        void emitCompleted(@NonNull String trackId) {
            status = new NativeMusicPlayer.MusicSnapshot(trackId, "", "", "completed", false, 120_000L, 120_000L, null);
            if (listener != null) {
                listener.onMusicState(trackId, "completed", false, 120_000L, 120_000L, null);
            }
        }

        void emitError(@NonNull String trackId, @NonNull String errorMessage) {
            status = new NativeMusicPlayer.MusicSnapshot(trackId, "", "", "error", false, 0L, 0L, errorMessage);
            if (listener != null) {
                listener.onMusicState(trackId, "error", false, 0L, 0L, errorMessage);
            }
        }
    }

    private static final class FakeLiveRoomContext implements NativeSongRequestManager.LiveRoomContext {
        private final boolean connected;
        private final String ownerUserId;
        private final String roomId;

        FakeLiveRoomContext(boolean connected, String ownerUserId, String roomId) {
            this.connected = connected;
            this.ownerUserId = ownerUserId;
            this.roomId = roomId;
        }

        @Override
        public boolean isLiveConnected() {
            return connected;
        }

        @Override
        @NonNull
        public String getRoomOwnerUserId() {
            return ownerUserId;
        }

        @Override
        @NonNull
        public String getRoomId() {
            return roomId;
        }
    }
}
