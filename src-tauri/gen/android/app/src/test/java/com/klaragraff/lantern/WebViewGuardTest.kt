package com.klaragraff.lantern

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WebViewGuardTest {
  @Test fun parsesMajor() {
    val ua = "Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/91.0.4472.88 Mobile Safari/537.36"
    assertEquals(91, WebViewGuard.majorFromUserAgent(ua))
    assertEquals(124, WebViewGuard.majorFromUserAgent("x Chrome/124.0.6367.54"))
    assertNull(WebViewGuard.majorFromUserAgent(null))
    assertNull(WebViewGuard.majorFromUserAgent("Mozilla/5.0 Firefox/120"))
  }

  @Test fun belowNinetyOneIsTooOld() {
    assertTrue(WebViewGuard.isTooOld(83))
    assertTrue(WebViewGuard.isTooOld(90))
    assertFalse(WebViewGuard.isTooOld(91))
    assertFalse(WebViewGuard.isTooOld(null))
  }
}
