package com.syntxrr.streamtools;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Test;

import java.nio.charset.StandardCharsets;
import java.security.KeyPair;
import java.security.SecureRandom;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.Assert.*;

public class StreamDeckLanServerTest {

    private StreamDeckLanServer server;

    @After
    public void tearDown() {
        if (server != null) {
            server.stop();
            server = null;
        }
    }

    @Test
    public void enforcesEncryptedHandshakeCommandAllowlistReplayProtectionAndRevocation() throws Exception {
        server = new StreamDeckLanServer();
        AtomicInteger remoteCount = new AtomicInteger(0);

        JSONObject hostInfo = server.start(
                0,
                "Test Android Host",
                "127.0.0.1",
                new StreamDeckLanServer.Listener() {
                    @Override
                    public JSONObject onCommand(JSONObject packet) throws Exception {
                        JSONObject ack = new JSONObject();
                        ack.put("messageId", packet.optString("messageId"));
                        ack.put("status", "SUCCESS");
                        ack.put("timestamp", System.currentTimeMillis());
                        return ack;
                    }

                    @Override
                    public void onRemoteDevicesChanged(JSONArray devices) {
                        remoteCount.set(devices.length());
                    }
                }
        );

        int port = hostInfo.getInt("port");
        String pin = hostInfo.getString("pairingPin");
        String hostFingerprint = hostInfo.getString("hostFingerprint");
        assertTrue("Expected bound ephemeral TCP port", port > 0);
        assertEquals(6, pin.length());
        assertFalse("Expected non-empty ECDH host fingerprint", hostFingerprint.isEmpty());
        assertTrue(hostInfo.getBoolean("encryptionActive"));
        assertEquals(StreamDeckLanCrypto.PROTOCOL_VERSION, hostInfo.getString("securityProtocol"));

        // 1. Cleartext legacy GET /api/deck/telemetry and cleartext pairing must be rejected (426)
        StreamDeckLanServer.HttpClientResponse cleartextTelem = StreamDeckLanServer.sendRawLanHttpRequest(
                "127.0.0.1", port, "GET", "/api/deck/telemetry", null, null
        );
        assertEquals(426, cleartextTelem.statusCode);

        StreamDeckLanServer.HttpClientResponse cleartextPair = StreamDeckLanServer.sendRawLanHttpRequest(
                "127.0.0.1",
                port,
                "POST",
                "/api/deck/pair",
                null,
                new JSONObject().put("pin", pin).put("deviceName", "Cleartext Client").toString()
        );
        assertEquals(426, cleartextPair.statusCode);

        // 2. Unauthenticated POST /api/deck/telemetry & command must be rejected with 401
        StreamDeckLanServer.HttpClientResponse unauth = StreamDeckLanServer.sendRawLanHttpRequest(
                "127.0.0.1", port, "POST", "/api/deck/telemetry", null, "{}"
        );
        assertEquals(401, unauth.statusCode);

        // 3. Missing or mismatched host fingerprint must fail MitM verification before pairing
        boolean missingFingerprintRejected = false;
        try {
            StreamDeckLanServer.pairEncryptedClient(
                    "127.0.0.1", port, pin, "   ", "dev_no_fp", "No Fingerprint"
            );
        } catch (SecurityException expected) {
            missingFingerprintRejected = true;
        }
        assertTrue("Expected blank fingerprint to fail before pairing", missingFingerprintRejected);

        boolean fingerprintRejected = false;
        try {
            StreamDeckLanServer.pairEncryptedClient(
                    "127.0.0.1", port, pin, "wrong_fingerprint_value", "dev_mitm", "Bad MitM"
            );
        } catch (SecurityException expected) {
            fingerprintRejected = true;
        }
        assertTrue("Expected fingerprint mismatch to fail before sending pairing packet", fingerprintRejected);

        // 4. Wrong PIN fails with 401 and triggers IP rate-limit lockout (429) on 5th failed attempt
        for (int i = 0; i < 5; i++) {
            StreamDeckLanServer.PairingOutcome badPair = StreamDeckLanServer.pairEncryptedClient(
                    "127.0.0.1", port, "000000", hostFingerprint, "dev_bad_" + i, "Bad Phone"
            );
            assertFalse(badPair.success);
            assertEquals(401, badPair.httpStatus);
        }
        StreamDeckLanServer.PairingOutcome rateLimited = StreamDeckLanServer.pairEncryptedClient(
                "127.0.0.1", port, pin, hostFingerprint, "dev_blocked", "Rate Limited"
        );
        assertFalse(rateLimited.success);
        assertEquals(429, rateLimited.httpStatus);

        // Restart cleanly to clear IP lockout before verifying full authenticated session lifecycle
        hostInfo = server.start(
                0,
                "Test Android Host",
                "127.0.0.1",
                new StreamDeckLanServer.Listener() {
                    @Override
                    public JSONObject onCommand(JSONObject packet) throws Exception {
                        JSONObject ack = new JSONObject();
                        ack.put("messageId", packet.optString("messageId"));
                        ack.put("status", "SUCCESS");
                        ack.put("timestamp", System.currentTimeMillis());
                        return ack;
                    }

                    @Override
                    public void onRemoteDevicesChanged(JSONArray devices) {
                        remoteCount.set(devices.length());
                    }
                }
        );
        port = hostInfo.getInt("port");
        pin = hostInfo.getString("pairingPin");
        hostFingerprint = hostInfo.getString("hostFingerprint");

        // 5. Valid encrypted pairing issues verified E2EE session
        StreamDeckLanServer.PairingOutcome goodPair = StreamDeckLanServer.pairEncryptedClient(
                "127.0.0.1", port, pin, hostFingerprint, "dev_remote_1", "Second Phone"
        );
        assertEquals(200, goodPair.httpStatus);
        assertTrue(goodPair.success);
        assertNotNull(goodPair.session);
        assertEquals(1, remoteCount.get());
        assertTrue(goodPair.payload.getBoolean("fingerprintVerified"));

        StreamDeckLanServer.LanClientSession client = goodPair.session;

        // 6. Encrypted command execution succeeds with verified encrypted ACK
        JSONObject cmdOk = client.sendCommand(new JSONObject()
                .put("messageId", "msg_e2ee_1")
                .put("command", "toggle_live"));
        assertEquals(200, cmdOk.getInt("httpStatus"));
        assertEquals("SUCCESS", cmdOk.getString("status"));

        // 7. Duplicate messageId is rejected as replay (409)
        JSONObject replayMsgId = client.sendCommand(new JSONObject()
                .put("messageId", "msg_e2ee_1")
                .put("command", "mute_mic"));
        assertEquals(409, replayMsgId.getInt("httpStatus"));

        // 8. Disallowed start_live command is rejected by allowlist (403 REJECTED encrypted ACK)
        JSONObject cmdDenied = client.sendCommand(new JSONObject()
                .put("messageId", "msg_e2ee_2")
                .put("command", "start_live"));
        assertEquals(403, cmdDenied.getInt("httpStatus"));
        assertEquals("REJECTED", cmdDenied.getString("status"));

        // 9. Encrypted telemetry update is delivered cleanly
        server.updateTelemetry(new JSONObject().put("isStreaming", true).put("fps", 60));
        JSONObject telem = client.pollTelemetry();
        assertEquals(200, telem.getInt("httpStatus"));
        assertTrue(telem.getJSONObject("telemetry").getBoolean("isStreaming"));

        // 10. Revocation immediately invalidates the encrypted session token
        assertTrue(server.revokeDevice("dev_remote_1"));
        assertEquals(0, remoteCount.get());
        JSONObject afterRevoke = client.pollTelemetry();
        assertEquals(401, afterRevoke.getInt("httpStatus"));
    }

    @Test
    public void enforcesReplayProtectionAndSessionExpiryAndTamperDetection() throws Exception {
        server = new StreamDeckLanServer(250L, 400L);
        JSONObject hostInfo = server.start(
                0,
                "Expiry Test Host",
                "127.0.0.1",
                new StreamDeckLanServer.Listener() {
                    @Override
                    public JSONObject onCommand(JSONObject packet) {
                        return packet;
                    }

                    @Override
                    public void onRemoteDevicesChanged(JSONArray devices) {
                    }
                }
        );
        int port = hostInfo.getInt("port");
        String pin = hostInfo.getString("pairingPin");
        String hostFp = hostInfo.getString("hostFingerprint");

        // Handshake status gives single-use challengeNonce; replaying it must fail with 401
        StreamDeckLanServer.HttpClientResponse statusResp = StreamDeckLanServer.sendRawLanHttpRequest(
                "127.0.0.1", port, "GET", "/api/deck/status", null, null
        );
        JSONObject st = new JSONObject(statusResp.body);
        String challengeB64 = st.getString("challengeNonce");
        byte[] hostPub65 = StreamDeckLanCrypto.base64UrlDecode(st.getString("hostPublicKey"));
        byte[] chalBytes = StreamDeckLanCrypto.base64UrlDecode(challengeB64);

        SecureRandom rng = new SecureRandom();
        KeyPair clientKp = StreamDeckLanCrypto.generateP256KeyPair(rng);
        byte[] clientPub65 = StreamDeckLanCrypto.encodeP256PublicKey(clientKp.getPublic());
        String clientPubB64 = StreamDeckLanCrypto.base64UrlEncode(clientPub65);
        byte[] shared = StreamDeckLanCrypto.computeEcdhSharedSecret(
                clientKp.getPrivate(), StreamDeckLanCrypto.decodeP256PublicKey(hostPub65)
        );
        byte[] salt = StreamDeckLanCrypto.buildPairingSalt(
                st.getString("sessionId"), chalBytes, clientPub65, hostPub65
        );
        StreamDeckLanCrypto.DerivedAeadKeys pairKeys =
                StreamDeckLanCrypto.derivePairingKeys(shared, pin, salt);

        long now = System.currentTimeMillis();
        JSONObject pairReq = StreamDeckLanCrypto.sealAeadJson(
                pairKeys, "pair", 1L, now,
                "POST|/api/deck/pair|" + challengeB64 + "|" + clientPubB64,
                new JSONObject().put("deviceId", "dev_exp_1").put("deviceName", "Replay Probe").put("ts", now),
                rng
        );
        pairReq.put("challengeNonce", challengeB64);
        pairReq.put("clientPublicKey", clientPubB64);

        StreamDeckLanServer.HttpClientResponse firstPair = StreamDeckLanServer.sendRawLanHttpRequest(
                "127.0.0.1", port, "POST", "/api/deck/pair", null, pairReq.toString()
        );
        assertEquals(200, firstPair.statusCode);

        // Replay exact same pairing request with used challengeNonce -> rejected 401
        StreamDeckLanServer.HttpClientResponse replayPair = StreamDeckLanServer.sendRawLanHttpRequest(
                "127.0.0.1", port, "POST", "/api/deck/pair", null, pairReq.toString()
        );
        assertEquals(401, replayPair.statusCode);

        JSONObject decryptedPair = StreamDeckLanCrypto.openAeadJson(
                pairKeys, new JSONObject(firstPair.body),
                "RESP|/api/deck/pair|" + challengeB64 + "|" + clientPubB64
        );
        String sid = decryptedPair.getString("sid");
        String sessionToken = decryptedPair.getString("sessionToken");
        StreamDeckLanCrypto.DerivedAeadKeys sessKeys =
                StreamDeckLanCrypto.deriveSessionKeys(shared, sid, sessionToken);

        // Send valid seq=1 telemetry packet
        long ts1 = System.currentTimeMillis();
        JSONObject req1 = StreamDeckLanCrypto.sealAeadJson(
                sessKeys, sid, 1L, ts1,
                "REQ|/api/deck/telemetry|" + sid + "|1|" + ts1,
                new JSONObject().put("token", sessionToken).put("seq", 1L).put("ts", ts1),
                rng
        );
        assertEquals(200, StreamDeckLanServer.sendRawLanHttpRequest(
                "127.0.0.1", port, "POST", "/api/deck/telemetry", null, req1.toString()
        ).statusCode);

        // Exact wire replay of seq=1 must be rejected (409)
        assertEquals(409, StreamDeckLanServer.sendRawLanHttpRequest(
                "127.0.0.1", port, "POST", "/api/deck/telemetry", null, req1.toString()
        ).statusCode);

        // Modified ciphertext must fail HMAC verification (401)
        long ts2 = System.currentTimeMillis();
        JSONObject tamperedReq = StreamDeckLanCrypto.sealAeadJson(
                sessKeys, sid, 2L, ts2,
                "REQ|/api/deck/telemetry|" + sid + "|2|" + ts2,
                new JSONObject().put("token", sessionToken).put("seq", 2L).put("ts", ts2),
                rng
        );
        byte[] tamperedCt = StreamDeckLanCrypto.base64UrlDecode(tamperedReq.getString("ct"));
        tamperedCt[0] ^= 0x55;
        tamperedReq.put("ct", StreamDeckLanCrypto.base64UrlEncode(tamperedCt));
        assertEquals(401, StreamDeckLanServer.sendRawLanHttpRequest(
                "127.0.0.1", port, "POST", "/api/deck/telemetry", null, tamperedReq.toString()
        ).statusCode);

        // Wait past idle timeout (250ms) and verify session is expired (401)
        Thread.sleep(320L);
        long ts3 = System.currentTimeMillis();
        JSONObject afterExpiryReq = StreamDeckLanCrypto.sealAeadJson(
                sessKeys, sid, 3L, ts3,
                "REQ|/api/deck/telemetry|" + sid + "|3|" + ts3,
                new JSONObject().put("token", sessionToken).put("seq", 3L).put("ts", ts3),
                rng
        );
        assertEquals(401, StreamDeckLanServer.sendRawLanHttpRequest(
                "127.0.0.1", port, "POST", "/api/deck/telemetry", null, afterExpiryReq.toString()
        ).statusCode);

        // Verify cross-check with host fingerprint format
        assertEquals(43, hostFp.length());
        assertEquals(32, StreamDeckLanCrypto.sha256("x".getBytes(StandardCharsets.UTF_8)).length);
    }

    @Test
    public void rejectsNonLanHostsToPreventSsrf() {
        assertTrue(StreamDeckLanServer.isAllowedLanAddress("192.168.1.42"));
        assertTrue(StreamDeckLanServer.isAllowedLanAddress("10.0.0.5"));
        assertTrue(StreamDeckLanServer.isAllowedLanAddress("172.16.0.10"));
        assertTrue(StreamDeckLanServer.isAllowedLanAddress("127.0.0.1"));
        assertTrue(StreamDeckLanServer.isAllowedLanAddress("localhost"));

        assertFalse(StreamDeckLanServer.isAllowedLanAddress("8.8.8.8"));
        assertFalse(StreamDeckLanServer.isAllowedLanAddress("1.1.1.1"));
        assertFalse(StreamDeckLanServer.isAllowedLanAddress("example.com"));
        assertFalse(StreamDeckLanServer.isAllowedLanAddress("169.254.169.254"));
        assertFalse(StreamDeckLanServer.isAllowedLanAddress("0.0.0.0"));
        assertFalse(StreamDeckLanServer.isAllowedLanAddress(""));
    }

    @Test
    public void disablesBrowserHttpDeliveryAndRejectsBrowserOriginHeaders() throws Exception {
        server = new StreamDeckLanServer();
        JSONObject hostInfo = server.start(
                0,
                "Browser Block Host",
                "127.0.0.1",
                new StreamDeckLanServer.Listener() {
                    @Override
                    public JSONObject onCommand(JSONObject packet) {
                        return packet;
                    }

                    @Override
                    public void onRemoteDevicesChanged(JSONArray devices) {
                    }
                }
        );
        int port = hostInfo.getInt("port");

        // 1. Plain HTTP browser landing page is disabled (403, no executable <script> or PIN form)
        StreamDeckLanServer.HttpClientResponse rootResp = StreamDeckLanServer.sendRawLanHttpRequest(
                "127.0.0.1", port, "GET", "/", null, null
        );
        assertEquals(403, rootResp.statusCode);
        assertFalse("Disabled landing page must not serve JavaScript",
                rootResp.body.toLowerCase(java.util.Locale.US).contains("<script"));

        StreamDeckLanServer.HttpClientResponse indexResp = StreamDeckLanServer.sendRawLanHttpRequest(
                "127.0.0.1", port, "GET", "/index.html", null, null
        );
        assertEquals(403, indexResp.statusCode);

        // 2. CORS preflight OPTIONS is rejected (403)
        StreamDeckLanServer.HttpClientResponse optionsResp = StreamDeckLanServer.sendRawLanHttpRequest(
                "127.0.0.1", port, "OPTIONS", "/api/deck/status", null, null
        );
        assertEquals(403, optionsResp.statusCode);

        // 3. Browser requests carrying Origin / Sec-Fetch headers are rejected (403)
        try (java.net.Socket s = new java.net.Socket("127.0.0.1", port)) {
            s.setSoTimeout(3000);
            java.io.OutputStream out = s.getOutputStream();
            String rawReq = "GET /api/deck/status HTTP/1.1\r\n"
                    + "Host: 127.0.0.1:" + port + "\r\n"
                    + "Origin: http://192.168.1.50:38420\r\n"
                    + "Sec-Fetch-Mode: cors\r\n"
                    + "Connection: close\r\n\r\n";
            out.write(rawReq.getBytes(StandardCharsets.UTF_8));
            out.flush();
            byte[] buf = new byte[2048];
            int n = s.getInputStream().read(buf);
            String rawResp = n > 0 ? new String(buf, 0, n, StandardCharsets.UTF_8) : "";
            assertTrue("Expected HTTP 403 for browser-originated request, got: " + rawResp,
                    rawResp.startsWith("HTTP/1.1 403"));
        }

        // 4. Native APK header-less status request still succeeds and advertises browserPairingSupported=false
        StreamDeckLanServer.HttpClientResponse apkStatus = StreamDeckLanServer.sendRawLanHttpRequest(
                "127.0.0.1", port, "GET", "/api/deck/status", null, null
        );
        assertEquals(200, apkStatus.statusCode);
        JSONObject statusJson = new JSONObject(apkStatus.body);
        assertFalse(statusJson.getBoolean("browserPairingSupported"));
    }
}
