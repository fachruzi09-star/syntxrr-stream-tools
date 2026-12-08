package com.syntxrr.streamtools;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

/**
 * StreamDeckPlugin
 *
 * Exposes authenticated & encrypted (SYNTXRR-LAN-E2EE-v1) cross-device LAN Stream Deck transport on Android:
 * - Host mode binds StreamDeckLanServer to 0.0.0.0:<port> and bridges verified commands <-> JS ACK.
 * - Remote mode connects over raw TCP LAN sockets using ECDH P-256 + HKDF-SHA256 + AES-256-CTR + HMAC-SHA256,
 *   never transmitting cleartext PINs, pairing tokens, session tokens, commands, or telemetry.
 */
@CapacitorPlugin(name = "StreamDeck")
public class StreamDeckPlugin extends Plugin {

    private static final long COMMAND_ACK_TIMEOUT_MS = 4500L;

    private final StreamDeckLanServer lanServer = new StreamDeckLanServer();
    private final ConcurrentHashMap<String, CompletableFuture<JSONObject>> pendingCommandAcks =
            new ConcurrentHashMap<>();
    private final ExecutorService remoteClientExecutor = Executors.newCachedThreadPool();

    @Nullable
    private volatile StreamDeckLanServer.LanClientSession activeRemoteClient;

    @Override
    protected void handleOnDestroy() {
        super.handleOnDestroy();
        StreamDeckLanServer.LanClientSession remote = this.activeRemoteClient;
        this.activeRemoteClient = null;
        if (remote != null) {
            remote.disconnect();
        }
        lanServer.stop();
        for (CompletableFuture<JSONObject> f : pendingCommandAcks.values()) {
            f.cancel(true);
        }
        pendingCommandAcks.clear();
        remoteClientExecutor.shutdownNow();
    }

    @PluginMethod
    public void startLanHost(PluginCall call) {
        Integer portObj = call.getInt("port", StreamDeckLanServer.DEFAULT_PORT);
        int preferredPort = portObj != null ? portObj : StreamDeckLanServer.DEFAULT_PORT;
        String rawName = call.getString("hostDeviceName", "SYNTXRR Android Host");
        String hostDeviceName = rawName != null ? rawName : "SYNTXRR Android Host";
        JSArray pages = call.getArray("pages");
        JSArray buttons = call.getArray("buttons");
        JSObject telemetry = call.getObject("telemetry");

        if (pages != null || buttons != null) {
            lanServer.setDeckCatalog(pages, buttons);
        }
        if (telemetry != null) {
            lanServer.updateTelemetry(telemetry);
        }

        try {
            JSONObject info = lanServer.start(
                    preferredPort,
                    hostDeviceName,
                    null,
                    new StreamDeckLanServer.Listener() {
                        @NonNull
                        @Override
                        public JSONObject onCommand(@NonNull JSONObject packet) throws Exception {
                            String messageId = packet.optString("messageId", "");
                            CompletableFuture<JSONObject> future = new CompletableFuture<>();
                            pendingCommandAcks.put(messageId, future);
                            try {
                                JSObject jsPacket = toJsObject(packet);
                                notifyListeners("deckCommand", jsPacket);
                                return future.get(COMMAND_ACK_TIMEOUT_MS, TimeUnit.MILLISECONDS);
                            } finally {
                                pendingCommandAcks.remove(messageId);
                            }
                        }

                        @Override
                        public void onRemoteDevicesChanged(@NonNull JSONArray devices) {
                            JSObject event = new JSObject();
                            try {
                                event.put("devices", new JSArray(devices.toString()));
                            } catch (JSONException e) {
                                event.put("devices", new JSArray());
                            }
                            notifyListeners("remoteDevicesChanged", event);
                        }
                    }
            );
            call.resolve(toJsObject(info));
        } catch (Exception e) {
            call.reject("Gagal memulai server LAN Stream Deck: " + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void stopLanHost(PluginCall call) {
        lanServer.stop();
        for (CompletableFuture<JSONObject> f : pendingCommandAcks.values()) {
            f.cancel(true);
        }
        pendingCommandAcks.clear();
        call.resolve(new JSObject().put("stopped", true));
    }

    @PluginMethod
    public void updateLanTelemetry(PluginCall call) {
        JSObject telemetry = call.getObject("telemetry");
        if (telemetry != null) {
            lanServer.updateTelemetry(telemetry);
        }
        call.resolve(new JSObject().put("updated", telemetry != null));
    }

    @PluginMethod
    public void setLanCatalog(PluginCall call) {
        JSArray pages = call.getArray("pages");
        JSArray buttons = call.getArray("buttons");
        lanServer.setDeckCatalog(pages, buttons);
        call.resolve(new JSObject().put("updated", true));
    }

    @PluginMethod
    public void acknowledgeCommand(PluginCall call) {
        String messageId = call.getString("messageId", "");
        if (messageId == null || messageId.trim().isEmpty()) {
            call.resolve(new JSObject().put("matched", false));
            return;
        }
        CompletableFuture<JSONObject> future = pendingCommandAcks.remove(messageId.trim());
        if (future != null) {
            JSONObject ack = new JSONObject();
            try {
                ack.put("messageId", messageId.trim());
                ack.put("status", call.getString("status", "SUCCESS"));
                Double ts = call.getDouble("timestamp");
                ack.put("timestamp", ts != null ? ts.longValue() : System.currentTimeMillis());
                String err = call.getString("error");
                if (err != null && !err.isEmpty()) {
                    ack.put("error", err);
                }
                JSObject telemetry = call.getObject("hostTelemetry");
                if (telemetry != null) {
                    ack.put("hostTelemetry", telemetry);
                }
            } catch (JSONException ignored) {
            }
            future.complete(ack);
            call.resolve(new JSObject().put("matched", true));
        } else {
            call.resolve(new JSObject().put("matched", false));
        }
    }

    @PluginMethod
    public void revokeLanDevice(PluginCall call) {
        String deviceId = call.getString("deviceId", "");
        boolean removed = lanServer.revokeDevice(deviceId);
        call.resolve(new JSObject().put("removed", removed));
    }

    @PluginMethod
    public void pairRemoteLan(PluginCall call) {
        String rawHost = call.getString("hostIp", "");
        String hostIp = rawHost != null ? rawHost.trim() : "";
        Integer portObj = call.getInt("port", StreamDeckLanServer.DEFAULT_PORT);
        int port = portObj != null ? portObj : StreamDeckLanServer.DEFAULT_PORT;
        String pin = call.getString("pin", "");
        String token = call.getString("token", "");
        String credential = (token != null && !token.trim().isEmpty())
                ? token.trim()
                : (pin != null ? pin.trim() : "");
        String expectedFp = call.getString("expectedFingerprint", "");
        String cleanExpectedFp = expectedFp != null ? expectedFp.trim() : "";
        if (cleanExpectedFp.isEmpty()) {
            call.reject("Fingerprint Host LAN wajib dikonfirmasi (pindai QR atau masukkan Fingerprint Host) sebelum pairing.",
                    new SecurityException("Fingerprint Host LAN wajib diisi."));
            return;
        }
        String deviceId = call.getString("deviceId", "");
        String rawDevName = call.getString("deviceName", "SYNTXRR Remote APK");
        String deviceName = rawDevName != null ? rawDevName : "SYNTXRR Remote APK";

        remoteClientExecutor.execute(() -> {
            try {
                StreamDeckLanServer.LanClientSession prev = this.activeRemoteClient;
                this.activeRemoteClient = null;
                if (prev != null) {
                    prev.disconnect();
                }

                StreamDeckLanServer.PairingOutcome outcome = StreamDeckLanServer.pairEncryptedClient(
                        hostIp,
                        port,
                        credential,
                        cleanExpectedFp,
                        deviceId,
                        deviceName
                );
                if (outcome.success && outcome.session != null) {
                    this.activeRemoteClient = outcome.session;
                }
                call.resolve(toJsObject(outcome.payload));
            } catch (Exception e) {
                call.reject("Gagal pairing terenkripsi ke Host LAN (" + hostIp + ":" + port + "): " + e.getMessage(), e);
            }
        });
    }

    @PluginMethod
    public void pollRemoteLanTelemetry(PluginCall call) {
        StreamDeckLanServer.LanClientSession session = this.activeRemoteClient;
        if (session == null) {
            call.reject("Belum ada sesi E2EE LAN aktif. Silakan pairing ulang.");
            return;
        }

        remoteClientExecutor.execute(() -> {
            try {
                JSONObject resp = session.pollTelemetry();
                if (resp.optInt("httpStatus", 200) == 401) {
                    this.activeRemoteClient = null;
                }
                call.resolve(toJsObject(resp));
            } catch (Exception e) {
                call.reject("Gagal mengambil telemetri terenkripsi Host LAN: " + e.getMessage(), e);
            }
        });
    }

    @PluginMethod
    public void sendRemoteLanCommand(PluginCall call) {
        StreamDeckLanServer.LanClientSession session = this.activeRemoteClient;
        if (session == null) {
            call.reject("Belum ada sesi E2EE LAN aktif. Silakan pairing ulang.");
            return;
        }
        JSObject packet = call.getObject("packet");

        remoteClientExecutor.execute(() -> {
            try {
                JSONObject packetJson = packet != null ? new JSONObject(packet.toString()) : new JSONObject();
                JSONObject resp = session.sendCommand(packetJson);
                if (resp.optInt("httpStatus", 200) == 401) {
                    this.activeRemoteClient = null;
                }
                call.resolve(toJsObject(resp));
            } catch (Exception e) {
                call.reject("Gagal mengirim perintah terenkripsi ke Host LAN: " + e.getMessage(), e);
            }
        });
    }

    @PluginMethod
    public void disconnectRemoteLan(PluginCall call) {
        StreamDeckLanServer.LanClientSession session = this.activeRemoteClient;
        this.activeRemoteClient = null;

        remoteClientExecutor.execute(() -> {
            if (session != null) {
                session.disconnect();
            }
            call.resolve(new JSObject().put("disconnected", true));
        });
    }

    @NonNull
    private static JSObject toJsObject(@NonNull JSONObject source) {
        try {
            return JSObject.fromJSONObject(source);
        } catch (JSONException e) {
            return new JSObject();
        }
    }
}
