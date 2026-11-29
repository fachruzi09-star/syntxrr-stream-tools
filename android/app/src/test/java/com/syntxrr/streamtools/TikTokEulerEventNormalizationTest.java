package com.syntxrr.streamtools;

import org.json.JSONObject;
import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

/**
 * Deterministic unit tests for TikTokLiveConnector.normalizeEulerEvent()
 * verifying Euler JSON fallback parity for WebcastGiftMessage metadata
 * and WebcastMemberMessage join action handling.
 */
public class TikTokEulerEventNormalizationTest {

    // =========================================================================
    // GIFT METADATA NORMALIZATION (BATCH 5.1)
    // =========================================================================

    @Test
    public void eulerGiftWithRepeatEndZeroPreservesActiveComboMetadata() throws Exception {
        JSONObject data = new JSONObject()
                .put("msgId", "g-active-1")
                .put("username", "sultan_combo")
                .put("giftId", "5655")
                .put("giftName", "Rose")
                .put("repeatCount", 5)
                .put("repeatEnd", 0)
                .put("groupCount", 2)
                .put("comboCount", 5)
                .put("diamondCount", 1);

        JSONObject result = TikTokLiveConnector.normalizeEulerEvent("gift", data);
        assertNotNull(result);
        assertEquals("WebcastGiftMessage", result.getString("method"));
        assertEquals("5655", result.getString("giftId"));
        assertEquals("Rose", result.getString("giftName"));
        assertEquals(5L, result.getLong("repeatCount"));
        assertEquals(2L, result.getLong("groupCount"));
        assertEquals(5L, result.getLong("comboCount"));
        assertEquals(1L, result.getLong("diamondCount"));
        assertEquals(0, ((Number) result.get("repeatEnd")).intValue());
    }

    @Test
    public void eulerGiftWithRepeatEndOnePreservesTerminalComboMetadata() throws Exception {
        JSONObject data = new JSONObject()
                .put("msgId", "g-term-1")
                .put("username", "sultan_combo")
                .put("giftId", "5655")
                .put("giftName", "Rose")
                .put("repeatCount", 5)
                .put("repeatEnd", 1)
                .put("groupCount", 1)
                .put("comboCount", 5)
                .put("diamondCount", 1);

        JSONObject result = TikTokLiveConnector.normalizeEulerEvent("gift", data);
        assertNotNull(result);
        assertEquals("WebcastGiftMessage", result.getString("method"));
        assertEquals(5L, result.getLong("repeatCount"));
        assertEquals(1L, result.getLong("groupCount"));
        assertEquals(5L, result.getLong("comboCount"));
        assertEquals(1, ((Number) result.get("repeatEnd")).intValue());
    }

    @Test
    public void eulerGiftPreservesBooleanAndNumericStringRepeatEndPrimitives() throws Exception {
        JSONObject boolTrueData = new JSONObject()
                .put("giftId", "101")
                .put("giftName", "Perfume")
                .put("repeatEnd", true);
        JSONObject boolTrueResult = TikTokLiveConnector.normalizeEulerEvent("gift", boolTrueData);
        assertNotNull(boolTrueResult);
        assertEquals(Boolean.TRUE, boolTrueResult.get("repeatEnd"));

        JSONObject boolFalseData = new JSONObject()
                .put("giftId", "101")
                .put("giftName", "Perfume")
                .put("repeatEnd", false);
        JSONObject boolFalseResult = TikTokLiveConnector.normalizeEulerEvent("gift", boolFalseData);
        assertNotNull(boolFalseResult);
        assertEquals(Boolean.FALSE, boolFalseResult.get("repeatEnd"));

        JSONObject stringZeroData = new JSONObject()
                .put("giftId", "101")
                .put("giftName", "Perfume")
                .put("repeatEnd", "0");
        JSONObject stringZeroResult = TikTokLiveConnector.normalizeEulerEvent("gift", stringZeroData);
        assertNotNull(stringZeroResult);
        assertEquals("0", stringZeroResult.get("repeatEnd"));

        JSONObject stringOneData = new JSONObject()
                .put("giftId", "101")
                .put("giftName", "Perfume")
                .put("repeatEnd", "1");
        JSONObject stringOneResult = TikTokLiveConnector.normalizeEulerEvent("gift", stringOneData);
        assertNotNull(stringOneResult);
        assertEquals("1", stringOneResult.get("repeatEnd"));
    }

    @Test
    public void eulerGiftPropagatesRepeatCountGroupCountComboCountAndExistingFields() throws Exception {
        JSONObject data = new JSONObject()
                .put("msgId", "g-counts-1")
                .put("username", "viewer_a")
                .put("giftId", "8888")
                .put("giftName", "Galaxy")
                .put("giftImage", "https://example.com/galaxy.png")
                .put("diamondCount", 1000)
                .put("repeatCount", 3)
                .put("groupCount", 4)
                .put("comboCount", 7)
                .put("repeatEnd", 1);

        JSONObject result = TikTokLiveConnector.normalizeEulerEvent("giftmessage", data);
        assertNotNull(result);
        assertEquals("8888", result.getString("giftId"));
        assertEquals("Galaxy", result.getString("giftName"));
        assertEquals("https://example.com/galaxy.png", result.getString("giftImage"));
        assertEquals(1000L, result.getLong("diamondCount"));
        assertEquals(3L, result.getLong("repeatCount"));
        assertEquals(4L, result.getLong("groupCount"));
        assertEquals(7L, result.getLong("comboCount"));
        assertEquals(1, ((Number) result.get("repeatEnd")).intValue());
    }

    @Test
    public void eulerGiftSupportsSnakeCaseAliases() throws Exception {
        JSONObject data = new JSONObject()
                .put("msgId", "g-snake-1")
                .put("username", "viewer_snake")
                .put("giftId", "5655")
                .put("giftName", "Rose")
                .put("repeat_count", 6)
                .put("repeat_end", 1)
                .put("group_count", 2)
                .put("combo_count", 6)
                .put("diamond_count", 1);

        JSONObject result = TikTokLiveConnector.normalizeEulerEvent("gift", data);
        assertNotNull(result);
        assertEquals(6L, result.getLong("repeatCount"));
        assertEquals(2L, result.getLong("groupCount"));
        assertEquals(6L, result.getLong("comboCount"));
        assertEquals(1L, result.getLong("diamondCount"));
        assertEquals(1, ((Number) result.get("repeatEnd")).intValue());
    }

    @Test
    public void eulerGiftUsesNestedGiftMetadataOnlyAsFallbackAfterTopLevel() throws Exception {
        JSONObject nestedOnly = new JSONObject()
                .put("msgId", "g-nested-1")
                .put("username", "viewer_nested")
                .put("gift", new JSONObject()
                        .put("id", "777")
                        .put("name", "Lion")
                        .put("diamondValue", 29999)
                        .put("repeat_count", 2)
                        .put("group_count", 3)
                        .put("combo_count", 4)
                        .put("repeat_end", true));

        JSONObject nestedResult = TikTokLiveConnector.normalizeEulerEvent("gift", nestedOnly);
        assertNotNull(nestedResult);
        assertEquals("777", nestedResult.getString("giftId"));
        assertEquals("Lion", nestedResult.getString("giftName"));
        assertEquals(29999L, nestedResult.getLong("diamondCount"));
        assertEquals(2L, nestedResult.getLong("repeatCount"));
        assertEquals(3L, nestedResult.getLong("groupCount"));
        assertEquals(4L, nestedResult.getLong("comboCount"));
        assertEquals(Boolean.TRUE, nestedResult.get("repeatEnd"));

        // Top-level values must override nested gift metadata when both exist.
        JSONObject topPrecedence = new JSONObject()
                .put("msgId", "g-nested-2")
                .put("repeatCount", 9)
                .put("groupCount", 5)
                .put("comboCount", 12)
                .put("repeatEnd", 0)
                .put("gift", new JSONObject()
                        .put("id", "777")
                        .put("name", "Lion")
                        .put("repeatCount", 2)
                        .put("groupCount", 1)
                        .put("comboCount", 3)
                        .put("repeatEnd", 1));

        JSONObject topResult = TikTokLiveConnector.normalizeEulerEvent("gift", topPrecedence);
        assertNotNull(topResult);
        assertEquals(9L, topResult.getLong("repeatCount"));
        assertEquals(5L, topResult.getLong("groupCount"));
        assertEquals(12L, topResult.getLong("comboCount"));
        assertEquals(0, ((Number) topResult.get("repeatEnd")).intValue());
    }

    @Test
    public void eulerGiftWithoutMetadataUsesDirectDecoderConsistentDefaults() throws Exception {
        JSONObject data = new JSONObject()
                .put("msgId", "g-defaults-1")
                .put("username", "viewer_default")
                .put("giftId", "5655")
                .put("giftName", "Rose");

        JSONObject result = TikTokLiveConnector.normalizeEulerEvent("gift", data);
        assertNotNull(result);
        assertEquals(1L, result.getLong("repeatCount"));
        assertEquals(1L, result.getLong("groupCount"));
        assertEquals(0L, result.getLong("comboCount"));
        assertTrue(result.has("repeatEnd"));
        assertEquals(0L, ((Number) result.get("repeatEnd")).longValue());
    }

    // =========================================================================
    // MEMBER / JOIN ACTION NORMALIZATION (BATCH 5.1)
    // =========================================================================

    @Test
    public void explicitJoinTypeWithoutOrNullActionDefaultsToJoinedActionOne() throws Exception {
        JSONObject missingAction = new JSONObject()
                .put("msgId", "m-join-1")
                .put("username", "penonton_baru")
                .put("memberCount", 42);

        JSONObject resMissing = TikTokLiveConnector.normalizeEulerEvent("join", missingAction);
        assertNotNull(resMissing);
        assertEquals("WebcastMemberMessage", resMissing.getString("method"));
        assertEquals(1L, resMissing.getLong("action"));

        JSONObject nullAction = new JSONObject()
                .put("msgId", "m-join-2")
                .put("username", "penonton_baru_2")
                .put("action", JSONObject.NULL);

        JSONObject resNull = TikTokLiveConnector.normalizeEulerEvent("join", nullAction);
        assertNotNull(resNull);
        assertEquals(1L, resNull.getLong("action"));
    }

    @Test
    public void explicitJoinTypeWithActionThreePreservesSubscribedActionThree() throws Exception {
        JSONObject data = new JSONObject()
                .put("msgId", "m-sub-1")
                .put("username", "subscriber_user")
                .put("action", 3);

        JSONObject result = TikTokLiveConnector.normalizeEulerEvent("join", data);
        assertNotNull(result);
        assertEquals("WebcastMemberMessage", result.getString("method"));
        assertEquals(3L, result.getLong("action"));
    }

    @Test
    public void genericMemberTypeWithoutActionDoesNotAutoConvertToJoined() throws Exception {
        JSONObject memberData = new JSONObject()
                .put("msgId", "m-generic-1")
                .put("username", "generic_member")
                .put("memberCount", 15);

        JSONObject memberRes = TikTokLiveConnector.normalizeEulerEvent("member", memberData);
        assertNotNull(memberRes);
        assertEquals("WebcastMemberMessage", memberRes.getString("method"));
        assertEquals(0L, memberRes.getLong("action"));

        JSONObject memberMsgRes = TikTokLiveConnector.normalizeEulerEvent("membermessage", memberData);
        assertNotNull(memberMsgRes);
        assertEquals(0L, memberMsgRes.getLong("action"));
    }

    @Test
    public void unknownOrExplicitNonOneMemberActionIsPreservedAndNotConvertedToJoined() throws Exception {
        JSONObject unknownOnJoin = new JSONObject()
                .put("msgId", "m-unknown-1")
                .put("username", "viewer_unknown")
                .put("action", 99);

        JSONObject resJoinUnknown = TikTokLiveConnector.normalizeEulerEvent("join", unknownOnJoin);
        assertNotNull(resJoinUnknown);
        assertEquals(99L, resJoinUnknown.getLong("action"));

        JSONObject zeroOnJoin = new JSONObject()
                .put("msgId", "m-zero-1")
                .put("username", "viewer_zero")
                .put("action", 0);

        JSONObject resJoinZero = TikTokLiveConnector.normalizeEulerEvent("join", zeroOnJoin);
        assertNotNull(resJoinZero);
        assertEquals(0L, resJoinZero.getLong("action"));

        JSONObject unknownOnMember = new JSONObject()
                .put("msgId", "m-unknown-2")
                .put("username", "member_unknown")
                .put("actionType", 7);

        JSONObject resMemberUnknown = TikTokLiveConnector.normalizeEulerEvent("member", unknownOnMember);
        assertNotNull(resMemberUnknown);
        assertEquals(7L, resMemberUnknown.getLong("action"));
    }
}
