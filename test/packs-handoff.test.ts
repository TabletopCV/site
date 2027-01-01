// SPDX-License-Identifier: Apache-2.0
// Unit tests for live extension ID resolution, ping/install messaging, and
// ?install= community pack URL validation in `public/site.js`.
import { afterEach, describe, expect, it, vi } from "vitest";

// @ts-expect-error: plain browser ES module without TypeScript declarations
import { pingExtension, resolveExtensionId, sendInstallPackMessage, validateInstallPackUrl } from "../public/site.js";

const PROD_EXT_ID = "hhlmlndaafgjmhbppodgmhebpjbpofaf";
const LOCAL_QA_EXT_ID = "abcdefghijklmnopabcdefghijklmnop";

interface MockChromeRuntime {
  lastError?: { message: string };
  sendMessage: (
    extId: string,
    payload: unknown,
    callback: (response?: { ok?: boolean; version?: string }) => void,
  ) => void;
}

describe("public/site.js packs extension helpers", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe("resolveExtensionId", () => {
    it("uses the Chrome Web Store ID by default and ignores ?extId= on non-localhost origins", () => {
      expect(resolveExtensionId({ hostname: "tabletop.cv", search: "" })).toBe(PROD_EXT_ID);
      expect(resolveExtensionId({ hostname: "tabletop.cv", search: `?extId=${LOCAL_QA_EXT_ID}` })).toBe(PROD_EXT_ID);
      expect(resolveExtensionId({ hostname: "preview.tabletop.cv", search: `?extId=${LOCAL_QA_EXT_ID}` })).toBe(
        PROD_EXT_ID,
      );
      expect(resolveExtensionId({ hostname: "example.com", search: `?extId=${LOCAL_QA_EXT_ID}` })).toBe(PROD_EXT_ID);
    });

    it("allows a valid 32-char a-p ?extId= override on localhost and 127.0.0.1 only", () => {
      expect(resolveExtensionId({ hostname: "localhost", search: `?extId=${LOCAL_QA_EXT_ID}` })).toBe(LOCAL_QA_EXT_ID);
      expect(resolveExtensionId({ hostname: "127.0.0.1", search: `?extId=${LOCAL_QA_EXT_ID}` })).toBe(LOCAL_QA_EXT_ID);
      expect(resolveExtensionId({ hostname: "localhost", search: `?extId=  ${LOCAL_QA_EXT_ID}  ` })).toBe(
        LOCAL_QA_EXT_ID,
      );
    });

    it("falls back to the Chrome Web Store ID when localhost ?extId= is missing or invalid", () => {
      expect(resolveExtensionId({ hostname: "localhost", search: "" })).toBe(PROD_EXT_ID);
      expect(resolveExtensionId({ hostname: "127.0.0.1", search: "?extId=short" })).toBe(PROD_EXT_ID);
      expect(resolveExtensionId({ hostname: "localhost", search: `?extId=${"q".repeat(32)}` })).toBe(PROD_EXT_ID);
      expect(resolveExtensionId({ hostname: "localhost", search: `?extId=${"A".repeat(32)}` })).toBe(PROD_EXT_ID);
      expect(resolveExtensionId({ hostname: "localhost", search: `?extId=${"a".repeat(31)}` })).toBe(PROD_EXT_ID);
    });
  });

  describe("validateInstallPackUrl", () => {
    it("accepts public HTTPS .json manifest URLs, drops hash fragments, and returns origin + host", () => {
      const ok = validateInstallPackUrl("https://example.com/hololive/tabletopcv-pack.json");
      expect(ok).toEqual({
        ok: true,
        url: "https://example.com/hololive/tabletopcv-pack.json",
        origin: "https://example.com",
        host: "example.com",
      });

      const withFrag = validateInstallPackUrl("https://YOU.GITHUB.IO:443/pack/tabletopcv-pack.json?v=1#section");
      expect(withFrag).toEqual({
        ok: true,
        url: "https://you.github.io/pack/tabletopcv-pack.json?v=1",
        origin: "https://you.github.io",
        host: "you.github.io",
      });

      const customPort = validateInstallPackUrl("https://packs.example.org:8443/game/manifest.JSON");
      expect(customPort).toEqual({
        ok: true,
        url: "https://packs.example.org:8443/game/manifest.JSON",
        origin: "https://packs.example.org:8443",
        host: "packs.example.org",
      });
    });

    it("rejects non-HTTPS schemes, credentials, local/IP hosts, traversal, non-.json paths, and oversized URLs", () => {
      const overLong = `https://example.com/${"a".repeat(2035)}.json`;
      expect(overLong.length).toBeGreaterThan(2048);

      const badCases: unknown[] = [
        null,
        undefined,
        "",
        "   ",
        "javascript:alert(1)",
        "JAVASCRIPT:alert(1)",
        "data:application/json,{}",
        "vbscript:msgbox(1)",
        "http://example.com/hololive/tabletopcv-pack.json",
        "chrome-extension://hhlmlndaafgjmhbppodgmhebpjbpofaf/pack.json",
        "file:///tmp/tabletopcv-pack.json",
        "https://user:pass@example.com/tabletopcv-pack.json",
        "https://@example.com/tabletopcv-pack.json",
        "https://localhost/tabletopcv-pack.json",
        "https://sub.localhost/tabletopcv-pack.json",
        "https://box.local/tabletopcv-pack.json",
        "https://printer.lan/tabletopcv-pack.json",
        "https://service.internal/tabletopcv-pack.json",
        "https://router.home.arpa/tabletopcv-pack.json",
        "https://intranet/tabletopcv-pack.json",
        "https://127.0.0.1/tabletopcv-pack.json",
        "https://192.168.1.10/tabletopcv-pack.json",
        "https://0x7f000001/tabletopcv-pack.json",
        "https://2130706433/tabletopcv-pack.json",
        "https://[::1]/tabletopcv-pack.json",
        "https://example.com/pack/../secret.json",
        "https://example.com/pack/%2e%2e/secret.json",
        "https://example.com/pack/%2f/secret.json",
        "https://example.com/pack/%5c/secret.json",
        "https://example.com/pack\\secret.json",
        "https://example.com/pack/<script>.json",
        "https://example.com/pack/\u202ejson",
        "https://example.com/hololive/",
        "https://example.com/hololive/model.onnx",
        "https://example.com/hololive/tabletopcv-pack.txt",
        "https://example.com/.json",
        overLong,
      ];

      for (const bad of badCases) {
        const res = validateInstallPackUrl(bad);
        expect(res.ok, `expected rejection for ${JSON.stringify(bad)}`).toBe(false);
        if (!res.ok) {
          expect(typeof res.reason).toBe("string");
          expect(res.reason.length).toBeGreaterThan(0);
        }
      }
    });
  });

  describe("pingExtension and sendInstallPackMessage", () => {
    it("returns ok:false with missing when chrome.runtime.sendMessage is absent", async () => {
      vi.stubGlobal("chrome", undefined);
      await expect(pingExtension(PROD_EXT_ID)).resolves.toEqual({ ok: false, reason: "missing" });
      await expect(sendInstallPackMessage(PROD_EXT_ID, "https://example.com/pack.json")).resolves.toEqual({
        ok: false,
        reason: "missing",
      });
    });

    it("resolves ok:true on { ok: true } replies and passes exact payload shapes", async () => {
      const calls: Array<{ extId: string; payload: unknown }> = [];
      const runtime: MockChromeRuntime = {
        sendMessage(extId, payload, cb) {
          calls.push({ extId, payload });
          cb({ ok: true, version: "0.25.0" });
        },
      };
      vi.stubGlobal("chrome", { runtime });

      await expect(pingExtension(PROD_EXT_ID)).resolves.toEqual({
        ok: true,
        response: { ok: true, version: "0.25.0" },
      });
      await expect(sendInstallPackMessage(PROD_EXT_ID, "https://example.com/pack.json")).resolves.toEqual({
        ok: true,
        response: { ok: true, version: "0.25.0" },
      });
      expect(calls).toEqual([
        { extId: PROD_EXT_ID, payload: { type: "ping" } },
        { extId: PROD_EXT_ID, payload: { type: "install-pack", url: "https://example.com/pack.json" } },
      ]);
    });

    it("handles runtime.lastError, rejected replies, and thrown exceptions gracefully", async () => {
      const runtimeErr: MockChromeRuntime = {
        lastError: { message: "Receiving end does not exist." },
        sendMessage(_extId, _payload, cb) {
          cb(undefined);
        },
      };
      vi.stubGlobal("chrome", { runtime: runtimeErr });
      await expect(pingExtension(PROD_EXT_ID)).resolves.toEqual({
        ok: false,
        reason: "Receiving end does not exist.",
      });

      const runtimeReject: MockChromeRuntime = {
        sendMessage(_extId, _payload, cb) {
          cb({ ok: false });
        },
      };
      vi.stubGlobal("chrome", { runtime: runtimeReject });
      await expect(sendInstallPackMessage(PROD_EXT_ID, "https://example.com/pack.json")).resolves.toEqual({
        ok: false,
        reason: "rejected",
      });

      const runtimeThrow: MockChromeRuntime = {
        sendMessage() {
          throw new Error("boom");
        },
      };
      vi.stubGlobal("chrome", { runtime: runtimeThrow });
      await expect(pingExtension(PROD_EXT_ID)).resolves.toEqual({ ok: false, reason: "exception" });
    });
  });
});
