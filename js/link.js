// USB link to the XIAO ESP32-C5 from the browser.
//
// Two transports:
//  - WebUSB (phones): Chrome on Android has had WebUSB for years. Its Web
//    Serial lists wired USB ports only from Android 17 on, and on other phones
//    the list is always empty, so on Android WebUSB is the default. The C5's
//    USB Serial/JTAG port is a CDC-ACM device: interface 0 (class 2, control),
//    interface 1 (class 10, bulk data). We claim the data interface and keep
//    several bulk reads in flight, so ~1 MB/s of video gets through.
//  - Web Serial (computers: Chrome/Edge on Windows, macOS, Linux; Android 17).
//
// Events: "state" (detail: "connected" | "disconnected" | "error: ..."),
//         "frame" (detail: {type, payload}).
import { FrameParser } from "./proto.js";

const ESPRESSIF_VID = 0x303A;
const READS_IN_FLIGHT = 8, READ_SIZE = 16384;

export const isAndroid = () => /Android/i.test(navigator.userAgent) || navigator.userAgentData?.platform === "Android";

// "auto" | "usb" | "serial": which transport to use
export function pickTransport(pref = "auto") {
  const hasUsb = "usb" in navigator, hasSerial = "serial" in navigator;
  if (pref === "usb" && hasUsb) return "usb";
  if (pref === "serial" && hasSerial) return "serial";
  if (isAndroid()) return hasUsb ? "usb" : hasSerial ? "serial" : "";
  return hasSerial ? "serial" : hasUsb ? "usb" : "";
}

export function linkSupport() {
  if (!window.isSecureContext) return "Strona musi być otwarta przez HTTPS (albo localhost).";
  if (!("serial" in navigator) && !("usb" in navigator))
    return "Ta przeglądarka nie obsługuje USB. Użyj Chrome na Androidzie albo Chrome/Edge na komputerze (Firefox, Safari i Samsung Internet nie obsługują).";
  return "";
}

// Error -> a sentence for the person holding the phone.
export function explainError(err) {
  const m = String(err?.message || err);
  if (err?.name === "NotFoundError") return "";   // chooser closed without picking: nothing to say
  if (/claim|busy|in use|Unable to claim/i.test(m))
    return "Płytka jest zajęta przez inną aplikację (np. AWL albo terminal USB). Zamknij ją, odłącz i podłącz płytkę, potem Połącz.";
  if (err?.name === "SecurityError" || err?.name === "NotAllowedError" || /Access denied|permission/i.test(m))
    return "Brak zgody na dostęp do USB. Odłącz i podłącz płytkę, naciśnij Połącz i zezwól w oknie Androida.";
  if (/NetworkError|disconnected|device unavailable/i.test(m))
    return "Płytka się rozłączyła. Sprawdź kabel (musi przesyłać dane) i czy telefon zasila USB (OTG).";
  return "Nie udało się połączyć: " + m;
}

export class Link extends EventTarget {
  constructor() {
    super();
    this.kind = "";
    this.connected = false;
    this.pref = "auto";
    this.parser = new FrameParser((type, payload) =>
      this.dispatchEvent(new CustomEvent("frame", { detail: { type, payload } })));
    this.enc = new TextEncoder();
    this.queue = Promise.resolve();
    this.wantOpen = false;
    this.watching = false;
    this.lastError = "";
    // web serial
    this.port = null; this.reader = null;
    // webusb
    this.dev = null; this.epIn = 0; this.epOut = 0;
  }

  state(s) { this.dispatchEvent(new CustomEvent("state", { detail: s })); }

  // ask: show the browser's device picker (needs a tap). Otherwise reuse a
  // device the person already allowed; returns false if there is none.
  async connect(ask) {
    const t = pickTransport(this.pref);
    if (!t) throw new Error("brak WebUSB / Web Serial");
    this.watch();
    return t === "usb" ? this.connectUsb(ask) : this.connectSerial(ask);
  }

  watch() {
    if (this.watching) return;
    this.watching = true;
    navigator.usb?.addEventListener("connect", e => {
      if (this.wantOpen && !this.connected && e.device.vendorId === ESPRESSIF_VID) this.openUsb(e.device).catch(err => this.fail(err));
    });
    navigator.usb?.addEventListener("disconnect", e => { if (e.device === this.dev) this.lost("disconnected"); });
    navigator.serial?.addEventListener?.("connect", e => {
      if (this.wantOpen && !this.connected && this.kind === "Web Serial") this.openSerial(e.target).catch(err => this.fail(err));
    });
  }

  fail(err) {
    this.lastError = String(err?.message || err);
    this.state("error: " + this.lastError);
  }

  // ---- WebUSB -----------------------------------------------------------------------
  async connectUsb(ask) {
    this.kind = "WebUSB";
    let dev = (await navigator.usb.getDevices()).find(d => d.vendorId === ESPRESSIF_VID) || null;
    if (!dev) {
      if (!ask) return false;
      dev = await navigator.usb.requestDevice({ filters: [{ vendorId: ESPRESSIF_VID }] });
    }
    await this.openUsb(dev);
    return true;
  }

  async openUsb(dev) {
    if (!dev.opened) await dev.open();
    if (dev.configuration === null) await dev.selectConfiguration(1);
    // CDC: the control interface (class 2) takes the line-state request, the data interface (class 10) has the bulk pipes.
    let ctl = null, data = null;
    for (const i of dev.configuration.interfaces) {
      const a = i.alternates[0];
      if (a.interfaceClass === 2 && !ctl) ctl = i;
      if (a.interfaceClass === 10 && !data) data = i;
    }
    if (!data) throw new Error("brak interfejsu danych CDC (to nie jest port USB Serial/JTAG płytki)");
    try {
      if (ctl) await dev.claimInterface(ctl.interfaceNumber);
    } catch { /* some phones keep the control interface; the data interface is what we need */ }
    await dev.claimInterface(data.interfaceNumber);
    const eps = data.alternates[0].endpoints;
    this.epIn = eps.find(e => e.direction === "in")?.endpointNumber;
    this.epOut = eps.find(e => e.direction === "out")?.endpointNumber;
    if (!this.epIn || !this.epOut) throw new Error("brak punktów końcowych bulk");
    // SET_CONTROL_LINE_STATE, DTR and RTS low: on the C5 they drive reset and boot mode.
    if (ctl) {
      try {
        await dev.controlTransferOut({ requestType: "class", recipient: "interface", request: 0x22, value: 0, index: ctl.interfaceNumber });
      } catch { /* not fatal */ }
    }
    this.dev = dev;
    this.connected = true;
    this.wantOpen = true;
    this.lastError = "";
    this.product = dev.productName || "USB";
    this.state("connected");
    this.usbReadLoop(dev);
  }

  async usbReadLoop(dev) {
    const q = [];
    const submit = () => q.push(dev.transferIn(this.epIn, READ_SIZE));
    for (let i = 0; i < READS_IN_FLIGHT; i++) submit();
    while (this.dev === dev) {
      let r;
      try { r = await q.shift(); } catch (e) {
        if (this.dev === dev) this.lost("error: " + e.message);
        return;
      }
      if (r.status === "stall") { try { await dev.clearHalt("in", this.epIn); } catch { /* */ } }
      if (r.data && r.data.byteLength) this.parser.push(new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength));
      if (this.dev === dev) submit();
    }
  }

  // ---- Web Serial -----------------------------------------------------------------
  async connectSerial(ask) {
    this.kind = "Web Serial";
    let port = null;
    const ports = await navigator.serial.getPorts();
    port = ports.find(p => (p.getInfo?.().usbVendorId ?? ESPRESSIF_VID) === ESPRESSIF_VID) || null;
    if (!port) {
      if (!ask) return false;
      port = await navigator.serial.requestPort({ filters: [{ usbVendorId: ESPRESSIF_VID }] });
    }
    await this.openSerial(port);
    return true;
  }

  async openSerial(port) {
    // baudRate is required by the API; the C5's native USB ignores it.
    await port.open({ baudRate: 115200, bufferSize: 1 << 16 });
    try { await port.setSignals({ dataTerminalReady: false, requestToSend: false }); } catch { /* */ }
    this.port = port;
    this.connected = true;
    this.wantOpen = true;
    this.lastError = "";
    this.product = "USB serial";
    port.addEventListener?.("disconnect", () => this.lost("disconnected"));
    this.state("connected");
    this.serialReadLoop();
  }

  async serialReadLoop() {
    const port = this.port;
    while (port && port.readable && this.port === port) {
      this.reader = port.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await this.reader.read();
          if (done) break;
          if (value) this.parser.push(value);
        }
      } catch (e) {
        if (this.port === port) { this.lost("error: " + e.message); return; }
      } finally {
        try { this.reader.releaseLock(); } catch { /* closed */ }
      }
    }
  }

  // ---- common -----------------------------------------------------------------------
  lost(why) {
    if (!this.connected) return;
    this.connected = false;
    const p = this.port, d = this.dev;
    this.port = null; this.dev = null;
    p?.close().catch(() => {});
    d?.close().catch(() => {});
    this.state(why.startsWith("error") ? why : "disconnected");
  }

  send(line) {
    const data = this.enc.encode(line + "\n");
    if (this.dev) {
      const dev = this.dev, ep = this.epOut;
      this.queue = this.queue.then(() => dev.transferOut(ep, data)).catch(() => {});
    } else if (this.port && this.port.writable) {
      const port = this.port;
      this.queue = this.queue.then(async () => {
        const w = port.writable.getWriter();
        try { await w.write(data); } finally { w.releaseLock(); }
      }).catch(() => {});
    }
  }

  async disconnect() {
    this.wantOpen = false;
    const p = this.port, d = this.dev;
    this.port = null; this.dev = null;
    this.connected = false;
    try { await this.reader?.cancel(); } catch { /* */ }
    try { await p?.close(); } catch { /* */ }
    try { await d?.close(); } catch { /* */ }
    this.state("disconnected");
  }
}
