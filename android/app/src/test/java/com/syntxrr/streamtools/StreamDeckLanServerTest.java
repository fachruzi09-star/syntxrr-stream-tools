package com.syntxrr.streamtools;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Test;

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
    public void enforcesPinAuthCommandAllowlistTelemetryAndRevocation() throws Exception {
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
        assertTrue("Expected bound ephemeral TCP port", port > 0);
        assertEquals(6, pin.length());

        // 1. Unauthenticated telemetry & command must be rejected with 401
        StreamDeckLanServer.HttpClientResponse unauth = StreamDeckLanServer.sendRawLanHttpRequest(
                "127.0.0.1", port, "GET", "/api/deck/telemetry", null, null
        );
        assertEquals(401, unauth.statusCode);

        // 2. Wrong PIN must fail with 401
        StreamDeckLanServer.HttpClientResponse badPair = StreamDeckLanServer.sendRawLanHttpRequest(
                "127.0.0.1",
                port,
                "POST",
                "/api/deck/pair",
                null,
                new JSONObject().put("pin", "000000").put("deviceName", "Bad Phone").toString()
        );
        assertEquals(401, badPair.statusCode);

        // 3. Valid PIN issues real session token and updates connected devices
        StreamDeckLanServer.HttpClientResponse goodPair = StreamDeckLanServer.sendRawLanHttpRequest(
                "127.0.0.1",
                port,
                "POST",
                "/api/deck/pair",
                null,
                new JSONObject()
                        .put("pin", pin)
                        .put("deviceId", "dev_remote_1")
                        .put("deviceName", "Second Phone")
                        .toString()
        );
        assertEquals(200, goodPair.statusCode);
        JSONObject pairJson = new JSONObject(goodPair.body);
        assertTrue(pairJson.getBoolean("success"));
        String sessionToken = pairJson.getString("sessionToken");
        assertTrue(sessionToken.startsWith("sd_"));
        assertEquals(1, remoteCount.get());

        // 4. Allowed command succeeds with real ACK
        StreamDeckLanServer.HttpClientResponse cmdOk = StreamDeckLanServer.sendRawLanHttpRequest(
                "127.0.0.1",
                port,
                "POST",
                "/api/deck/command",
                sessionToken,
                new JSONObject()
                        .put("messageId", "msg_1")
                        .put("command", "toggle_live")
                        .toString()
        );
        assertEquals(200, cmdOk.statusCode);
        assertEquals("SUCCESS", new JSONObject(cmdOk.body).getString("status"));

        // 5. Disallowed start_live command is rejected by allowlist (403 REJECTED)
        StreamDeckLanServer.HttpClientResponse cmdDenied = StreamDeckLanServer.sendRawLanHttpRequest(
                "127.0.0.1",
                port,
                "POST",
                "/api/deck/command",
                sessionToken,
                new JSONObject()
                        .put("messageId", "msg_2")
                        .put("command", "start_live")
                        .toString()
        );
        assertEquals(403, cmdDenied.statusCode);
        assertEquals("REJECTED", new JSONObject(cmdDenied.body).getString("status"));

        // 6. Telemetry update is delivered cleanly
        server.updateTelemetry(new JSONObject().put("isStreaming", true).put("fps", 60));
        StreamDeckLanServer.HttpClientResponse telem = StreamDeckLanServer.sendRawLanHttpRequest(
                "127.0.0.1", port, "GET", "/api/deck/telemetry", sessionToken, null
        );
        assertEquals(200, telem.statusCode);
        assertTrue(new JSONObject(telem.body).getJSONObject("telemetry").getBoolean("isStreaming"));

        // 7. Revocation immediately invalidates the remote device session token
        assertTrue(server.revokeDevice("dev_remote_1"));
        assertEquals(0, remoteCount.get());
        StreamDeckLanServer.HttpClientResponse afterRevoke = StreamDeckLanServer.sendRawLanHttpRequest(
                "127.0.0.1", port, "GET", "/api/deck/telemetry", sessionToken, null
        );
        assertEquals(401, afterRevoke.statusCode);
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
}
