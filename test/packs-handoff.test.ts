// SPDX-License-Identifier: Apache-2.0
// Unit and DOM behavioral tests for extension ID resolution, ping/install messaging,
// timeout/race/double-click safety, and ?install= pack URL validation in `public/site.js`.
import { afterEach, describe, expect, it, vi } from "vitest";

// @ts-expect-error: plain browser ES module without TypeScript declarations
import { pingExtension, resolveExtensionId, sendInstallPackMessage, validateInstallPackUrl } from "../public/site.js";

const PROD_EXT_ID = "hhlmlndaafgjmhbppodgmhebpjbpofaf";
const LOCAL_QA_EXT_ID = "abcdefghijklmnopabcdefghijklmnop";
const VALID_PACK_URL = "https://example.com/hololive/tabletopcv-pack.json";

interface MockChromeRuntime {
  lastError?: { message: string };
  sendMessage: (
    extId: string,
    payload: unknown,
    callback: (response?: { ok?: boolean; version?: string; error?: string }) => void,
  ) => void;
}

class FakeNode {
  textContent = "";
}

class FakeTextNode extends FakeNode {
  constructor(text: string) {
    super();
    this.textContent = text;
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  id = "";
  hidden = false;
  disabled = false;
  href = "";
  target = "";
  rel = "";
  dataset: Record<string, string> = {};
  children: FakeNode[] = [];
  private attrs = new Map<string, string>();
  private listeners = new Map<string, Array<(ev: unknown) => void>>();
  private classes = new Set<string>();
  parentCard: FakeElement | null = null;
  statusChild: FakeElement | null = null;

  constructor(tagName = "div", id = "") {
    super();
    this.tagName = tagName.toUpperCase();
    this.id = id;
  }

  addClass(name: string): this {
    this.classes.add(name);
    return this;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
    if (name === "id") this.id = value;
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }

  click(): void {
    for (const fn of this.listeners.get("click") ?? []) {
      fn({ target: this, preventDefault() {}, stopPropagation() {} });
    }
  }

  closest(selector: string): FakeElement | null {
    if (selector === ".pack-card") return this.parentCard;
    return null;
  }

  querySelector(selector: string): FakeElement | null {
    if (selector === ".pack-status") return this.statusChild;
    return null;
  }

  replaceChildren(...nodes: FakeNode[]): void {
    this.children = [...nodes];
    this.textContent = nodes.map((n) => n.textContent).join("");
  }

  append(...nodes: FakeNode[]): void {
    this.children.push(...nodes);
    this.textContent += nodes.map((n) => n.textContent).join("");
  }

  hasClass(name: string): boolean {
    return this.classes.has(name);
  }
}

class FakeButtonElement extends FakeElement {
  constructor(id = "") {
    super("button", id);
  }
}

interface HarnessOptions {
  hostname?: string;
  search?: string;
  sendMessage: MockChromeRuntime["sendMessage"];
  clipboardWrite?: (text: string) => Promise<void>;
}

async function mountPacksDom(opts: HarnessOptions) {
  const byId = new Map<string, FakeElement>();
  const register = <T extends FakeElement>(el: T): T => {
    if (el.id) byId.set(el.id, el);
    return el;
  };

  const handoffSection = register(new FakeElement("section", "pack-handoff"));
  handoffSection.hidden = true;
  const card = register(new FakeElement("div", "pack-handoff-card"));
  const badge = register(new FakeElement("span", "pack-handoff-badge"));
  const title = register(new FakeElement("h2", "pack-handoff-title"));
  const desc = register(new FakeElement("p", "pack-handoff-desc"));
  const meta = register(new FakeElement("dl", "pack-handoff-meta"));
  meta.hidden = true;
  const originEl = register(new FakeElement("dd", "pack-handoff-origin"));
  const urlEl = register(new FakeElement("code", "pack-handoff-url"));
  const installBtn = register(new FakeButtonElement("pack-handoff-install-btn"));
  installBtn.hidden = true;
  const storeLink = register(new FakeElement("a", "pack-handoff-store-link"));
  storeLink.hidden = true;
  const copyBtn = register(new FakeButtonElement("pack-handoff-copy-btn"));
  copyBtn.hidden = true;
  const checkBtn = register(new FakeButtonElement("pack-handoff-check-btn"));
  checkBtn.hidden = true;
  const mobileBox = register(new FakeElement("p", "pack-handoff-mobile"));
  mobileBox.hidden = true;
  const emailLink = register(new FakeElement("a", "pack-handoff-email-link"));
  const statusEl = register(new FakeElement("p", "pack-handoff-status"));
  statusEl.hidden = true;

  const dirCard = new FakeElement("article").addClass("pack-card");
  const dirStatus = new FakeElement("p").addClass("pack-status");
  dirStatus.hidden = true;
  dirCard.statusChild = dirStatus;
  const dirBtn = new FakeButtonElement().addClass("pack-install-btn");
  dirBtn.textContent = "Copy pack URL";
  dirBtn.setAttribute("data-pack-key", "mtg");
  dirBtn.parentCard = dirCard;

  const mockWindow = {
    location: {
      hostname: opts.hostname ?? "tabletop.cv",
      search: opts.search ?? "",
    },
    matchMedia: () => ({ matches: false }),
    addEventListener: () => {},
    setTimeout,
    clearTimeout,
  };

  const mockDocument = {
    documentElement: new FakeElement("html"),
    getElementById: (id: string) => byId.get(id) ?? null,
    querySelector: () => null,
    querySelectorAll: (sel: string) => {
      if (sel === ".pack-install-btn[data-pack-key]") return [dirBtn];
      return [];
    },
    addEventListener: () => {},
    createTextNode: (text: string) => new FakeTextNode(text),
    createElement: (tag: string) => new FakeElement(tag),
  };

  const runtime: MockChromeRuntime = { sendMessage: opts.sendMessage };
  vi.stubGlobal("HTMLElement", FakeElement);
  vi.stubGlobal("HTMLButtonElement", FakeButtonElement);
  vi.stubGlobal("window", mockWindow);
  vi.stubGlobal("document", mockDocument);
  vi.stubGlobal("chrome", { runtime });
  vi.stubGlobal("navigator", {
    clipboard: {
      writeText: opts.clipboardWrite ?? (async () => {}),
    },
  });

  vi.resetModules();
  // @ts-expect-error: plain browser ES module without TypeScript declarations
  await import("../public/site.js");

  return {
    runtime,
    handoffSection,
    card,
    badge,
    title,
    desc,
    meta,
    originEl,
    urlEl,
    installBtn,
    storeLink,
    copyBtn,
    checkBtn,
    mobileBox,
    emailLink,
    statusEl,
    dirBtn,
    dirStatus,
  };
}

function flushMicrotasks(ticks = 6): Promise<void> {
  return (async () => {
    for (let i = 0; i < ticks; i += 1) {
      await Promise.resolve();
    }
  })();
}

describe("public/site.js packs extension helpers", () => {
  afterEach(() => {
    vi.useRealTimers();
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
      const ok = validateInstallPackUrl(VALID_PACK_URL);
      expect(ok).toEqual({
        ok: true,
        url: VALID_PACK_URL,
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

      const postNormOverLong = `https://example.com/${"\u00e9".repeat(400)}.json`;
      expect(postNormOverLong.length).toBeLessThanOrEqual(2048);
      expect(new URL(postNormOverLong).href.length).toBeGreaterThan(2048);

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
        postNormOverLong,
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

    it("times out pingExtension after 1500 ms and sendInstallPackMessage after 3500 ms", async () => {
      vi.useFakeTimers();
      const runtime: MockChromeRuntime = {
        sendMessage() {
          // Intentionally hang without invoking callback.
        },
      };
      vi.stubGlobal("chrome", { runtime });

      let pingSettled = false;
      const pingPromise = pingExtension(PROD_EXT_ID).then((r: unknown) => {
        pingSettled = true;
        return r;
      });
      let installSettled = false;
      const installPromise = sendInstallPackMessage(PROD_EXT_ID, VALID_PACK_URL).then((r: unknown) => {
        installSettled = true;
        return r;
      });

      await vi.advanceTimersByTimeAsync(1499);
      expect(pingSettled).toBe(false);
      expect(installSettled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(pingSettled).toBe(true);
      await expect(pingPromise).resolves.toEqual({ ok: false, reason: "timeout" });
      expect(installSettled).toBe(false);

      await vi.advanceTimersByTimeAsync(1999);
      expect(installSettled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(installSettled).toBe(true);
      await expect(installPromise).resolves.toEqual({ ok: false, reason: "timeout" });
    });
  });

  describe("initPackDirectory DOM behavior", () => {
    it("renders valid and invalid ?install= states cleanly", async () => {
      const validDom = await mountPacksDom({
        search: `?install=${encodeURIComponent(VALID_PACK_URL)}`,
        sendMessage(_extId, _payload, cb) {
          cb({ ok: true, version: "0.25.0" });
        },
      });
      await flushMicrotasks();
      expect(validDom.handoffSection.hidden).toBe(false);
      expect(validDom.card.dataset.state).toBe("valid");
      expect(validDom.originEl.textContent).toBe("https://example.com");
      expect(validDom.urlEl.textContent).toBe(VALID_PACK_URL);
      expect(validDom.installBtn.hidden).toBe(false);
      expect(validDom.storeLink.hidden).toBe(true);
      expect(validDom.checkBtn.hidden).toBe(true);
      expect(validDom.title.textContent).toBe("Ready to install pack");
      expect(validDom.desc.textContent).toContain("Review the source origin");
      expect(validDom.desc.textContent).not.toContain("I installed it");
      expect(validDom.mobileBox.hidden).toBe(false);
      expect(validDom.emailLink.href).toContain("mailto:?");
      expect(validDom.emailLink.href).toContain(encodeURIComponent(encodeURIComponent(VALID_PACK_URL)));
      expect(validDom.dirBtn.textContent).toBe("Install in Chrome");
      expect(validDom.statusEl.hidden).toBe(true);

      let extInstalled = false;
      const noExtDom = await mountPacksDom({
        search: `?install=${encodeURIComponent(VALID_PACK_URL)}`,
        sendMessage(_extId, _payload, cb) {
          cb({ ok: extInstalled });
        },
      });
      await flushMicrotasks();
      expect(noExtDom.title.textContent).toBe("2 steps to install this pack");
      expect(noExtDom.desc.textContent).toContain("I installed it");
      expect(noExtDom.mobileBox.hidden).toBe(false);
      expect(noExtDom.emailLink.href).toContain("mailto:?");
      expect(noExtDom.installBtn.hidden).toBe(true);
      expect(noExtDom.storeLink.hidden).toBe(false);
      expect(noExtDom.checkBtn.hidden).toBe(false);

      // Clicking "I installed it" after installing upgrades title, description, and buttons.
      extInstalled = true;
      noExtDom.checkBtn.click();
      await flushMicrotasks();
      expect(noExtDom.title.textContent).toBe("Ready to install pack");
      expect(noExtDom.desc.textContent).toContain("Review the source origin");
      expect(noExtDom.installBtn.hidden).toBe(false);
      expect(noExtDom.storeLink.hidden).toBe(true);
      expect(noExtDom.checkBtn.hidden).toBe(true);

      const invalidDom = await mountPacksDom({
        search: "?install=javascript:alert(1)",
        sendMessage(_extId, _payload, cb) {
          cb({ ok: true });
        },
      });
      await flushMicrotasks();
      expect(invalidDom.handoffSection.hidden).toBe(false);
      expect(invalidDom.card.dataset.state).toBe("invalid");
      expect(invalidDom.meta.hidden).toBe(true);
      expect(invalidDom.installBtn.hidden).toBe(true);
      expect(invalidDom.storeLink.hidden).toBe(true);
      expect(invalidDom.copyBtn.hidden).toBe(true);
      expect(invalidDom.checkBtn.hidden).toBe(true);
      expect(invalidDom.mobileBox.hidden).toBe(true);
    });

    it("does not let a stale initial ping wipe a newer copy status message", async () => {
      const pendingInitial: Array<(r?: { ok?: boolean }) => void> = [];
      const dom = await mountPacksDom({
        search: `?install=${encodeURIComponent(VALID_PACK_URL)}`,
        sendMessage(_extId, payload, cb) {
          if ((payload as { type?: string }).type === "ping") {
            pendingInitial.push(cb);
          }
        },
      });

      dom.copyBtn.click();
      await flushMicrotasks();
      expect(dom.statusEl.hidden).toBe(false);
      expect(dom.statusEl.textContent).toContain("Copied pack URL.");

      expect(pendingInitial).toHaveLength(1);
      pendingInitial.shift()?.({ ok: false });
      await flushMicrotasks();
      expect(dom.statusEl.hidden).toBe(false);
      expect(dom.statusEl.textContent).toContain("Copied pack URL.");
    });

    it("does not let a stale Check again ping revert a newer successful directory install", async () => {
      const pendingPings: Array<(r?: { ok?: boolean }) => void> = [];
      const dom = await mountPacksDom({
        search: `?install=${encodeURIComponent(VALID_PACK_URL)}`,
        sendMessage(_extId, payload, cb) {
          const msg = payload as { type?: string };
          if (msg.type === "ping") {
            pendingPings.push(cb);
          } else if (msg.type === "install-pack") {
            cb({ ok: true });
          }
        },
      });

      // First ping resolves absent.
      pendingPings.shift()?.({ ok: false });
      await flushMicrotasks();
      expect(dom.installBtn.hidden).toBe(true);
      expect(dom.dirBtn.textContent).toBe("Copy pack URL");

      // Start Check again (held pending).
      dom.checkBtn.click();
      expect(pendingPings).toHaveLength(1);

      // Newer directory install succeeds and upgrades both directory and handoff UI.
      dom.dirBtn.click();
      await flushMicrotasks();
      expect(dom.dirBtn.textContent).toBe("Install in Chrome");
      expect(dom.installBtn.hidden).toBe(false);
      expect(dom.storeLink.hidden).toBe(true);

      // Stale Check again ping resolves false and must be ignored.
      pendingPings.shift()?.({ ok: false });
      await flushMicrotasks();
      expect(dom.dirBtn.textContent).toBe("Install in Chrome");
      expect(dom.installBtn.hidden).toBe(false);
      expect(dom.storeLink.hidden).toBe(true);
      expect(dom.statusEl.textContent).not.toContain("not detected");
    });

    it("prevents duplicate install-pack messages on rapid double-clicks for handoff and directory buttons", async () => {
      const handoffCalls: unknown[] = [];
      const pendingHandoff: Array<(r?: { ok?: boolean }) => void> = [];
      const handoffDom = await mountPacksDom({
        search: `?install=${encodeURIComponent(VALID_PACK_URL)}`,
        sendMessage(_extId, payload, cb) {
          const msg = payload as { type?: string };
          if (msg.type === "ping") cb({ ok: true });
          else if (msg.type === "install-pack") {
            handoffCalls.push(payload);
            pendingHandoff.push(cb);
          }
        },
      });
      await flushMicrotasks();

      handoffDom.installBtn.click();
      handoffDom.installBtn.click();
      expect(handoffCalls).toHaveLength(1);
      expect(handoffDom.installBtn.disabled).toBe(true);
      pendingHandoff.shift()?.({ ok: true });
      await flushMicrotasks();
      expect(handoffDom.installBtn.disabled).toBe(false);

      const dirCalls: unknown[] = [];
      const pendingDir: Array<(r?: { ok?: boolean }) => void> = [];
      const dirDom = await mountPacksDom({
        search: `?install=${encodeURIComponent(VALID_PACK_URL)}`,
        sendMessage(_extId, payload, cb) {
          const msg = payload as { type?: string };
          if (msg.type === "ping") cb({ ok: true });
          else if (msg.type === "install-pack") {
            dirCalls.push(payload);
            pendingDir.push(cb);
          }
        },
      });
      await flushMicrotasks();

      dirDom.dirBtn.click();
      dirDom.dirBtn.click();
      expect(dirCalls).toHaveLength(1);
      expect(dirDom.dirBtn.disabled).toBe(true);
      pendingDir.shift()?.({ ok: true });
      await flushMicrotasks();
      expect(dirDom.dirBtn.disabled).toBe(false);
    });

    it("resets directory labels and handoff state when a directory install fails because the extension is unavailable", async () => {
      const dom = await mountPacksDom({
        search: `?install=${encodeURIComponent(VALID_PACK_URL)}`,
        sendMessage(_extId, payload, cb) {
          const msg = payload as { type?: string };
          if (msg.type === "ping") {
            cb({ ok: true });
          } else {
            dom.runtime.lastError = { message: "Receiving end does not exist." };
            cb(undefined);
            dom.runtime.lastError = undefined;
          }
        },
      });
      await flushMicrotasks();
      expect(dom.dirBtn.textContent).toBe("Install in Chrome");
      expect(dom.installBtn.hidden).toBe(false);

      dom.dirBtn.click();
      await flushMicrotasks();
      expect(dom.dirBtn.textContent).toBe("Copy pack URL");
      expect(dom.installBtn.hidden).toBe(true);
      expect(dom.storeLink.hidden).toBe(false);
      expect(dom.checkBtn.hidden).toBe(false);
    });

    it("keeps extension marked installed when an install-pack call is rejected rather than unavailable", async () => {
      const dom = await mountPacksDom({
        search: `?install=${encodeURIComponent(VALID_PACK_URL)}`,
        sendMessage(_extId, payload, cb) {
          const msg = payload as { type?: string };
          if (msg.type === "ping") cb({ ok: true });
          else cb({ ok: false, error: "UNSAFE_URL" });
        },
      });
      await flushMicrotasks();
      expect(dom.installBtn.hidden).toBe(false);
      expect(dom.dirBtn.textContent).toBe("Install in Chrome");

      dom.installBtn.click();
      await flushMicrotasks();
      expect(dom.installBtn.hidden).toBe(false);
      expect(dom.storeLink.hidden).toBe(true);
      expect(dom.dirBtn.textContent).toBe("Install in Chrome");
      expect(dom.statusEl.textContent).toContain("rejected");
      expect(dom.statusEl.textContent).not.toContain("did not respond");
      expect(dom.statusEl.textContent).not.toContain("Get Chrome Extension");

      dom.dirBtn.click();
      await flushMicrotasks();
      expect(dom.dirBtn.textContent).toBe("Install in Chrome");
      expect(dom.installBtn.hidden).toBe(false);
      expect(dom.dirStatus.textContent).toContain("rejected");
      expect(dom.dirStatus.textContent).not.toContain("Get Chrome Extension");
    });
  });
});
