package com.klaragraff.lantern

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WebViewGuardTest {
  @Test fun parsesMajor() {
    assertEquals(91, WebViewGuard.majorVersion("91.0.4472.88"))
    assertEquals(124, WebViewGuard.majorVersion(" 124.0.6367.54 "))
    assertNull(WebViewGuard.majorVersion(null))
    assertNull(WebViewGuard.majorVersion("beta"))
  }

  @Test fun belowNinetyOneIsTooOld() {
    assertTrue(WebViewGuard.isTooOld(83))
    assertTrue(WebViewGuard.isTooOld(90))
    assertFalse(WebViewGuard.isTooOld(91))
    assertFalse(WebViewGuard.isTooOld(null))
  }
}
