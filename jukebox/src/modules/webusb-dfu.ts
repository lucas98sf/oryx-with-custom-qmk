// Direct STM32 DfuSe Flasher over WebUSB (preserves top 10KB Jukebox song slots)
const STM32_DFU_VID = 0x0483;
const STM32_DFU_PID = 0xdf11;
const FLASH_BASE = 0x08000000;
const PAGE_SIZE = 2048;
const SONG_SLOTS_BYTES = 10 * 1024; // Top 10KB preserved (128KB: 0x0801D800..0x0801FFFF, 256KB: 0x0803D800..0x0803FFFF)
const TRANSFER_SIZE = 2048;

const DFU_DNLOAD = 1;
const DFU_GETSTATUS = 3;
const DFU_CLRSTATUS = 4;
const DFU_STATE_DFU_IDLE = 2;
const DFU_STATE_DFU_DNLOAD_IDLE = 5;
const DFU_STATE_DFU_MANIFEST = 7;
const DFU_STATE_DFU_MANIFEST_WAIT_RESET = 8;
const DFU_STATE_DFU_ERROR = 10;

const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function dfuRawCrc32(bytes: Uint8Array, end: number): number {
  let crc = 0xffffffff;
  for (let i = 0; i < end; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return crc >>> 0;
}

export function stripDfuSuffix(rawBytes: Uint8Array, log: (line: string) => void = () => {}): Uint8Array {
  if (rawBytes.length >= 16) {
    const off = rawBytes.length - 16;
    const isUfd =
      rawBytes[off + 8] === 0x55 &&
      rawBytes[off + 9] === 0x46 &&
      rawBytes[off + 10] === 0x44 &&
      rawBytes[off + 11] === 0x10;
    if (isUfd) {
      const view = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
      const vid = view.getUint16(off + 4, true);
      const pid = view.getUint16(off + 2, true);
      const storedCrc = view.getUint32(off + 12, true);
      const calcCrc = dfuRawCrc32(rawBytes, rawBytes.length - 4);
      if (calcCrc !== storedCrc) {
        throw new Error(`DFU suffix CRC mismatch (0x${calcCrc.toString(16)} != 0x${storedCrc.toString(16)})`);
      }
      if (vid !== 0xffff && vid !== 0x3297 && vid !== STM32_DFU_VID) {
        throw new Error(`Unexpected firmware VID 0x${vid.toString(16)} (expected STM32 0x0483 or ZSA 0x3297)`);
      }
      if (vid === STM32_DFU_VID && pid !== 0xffff && pid !== STM32_DFU_PID) {
        throw new Error(`Unexpected STM32 DFU PID 0x${pid.toString(16)} (expected 0xdf11)`);
      }
      log(`Stripped valid DFU 1.1 suffix (VID:0x${vid.toString(16)} PID:0x${pid.toString(16)}, CRC OK)`);
      return rawBytes.subarray(0, off);
    }
  }
  return rawBytes;
}

export function isWebUsbSupported(): boolean {
  return typeof navigator !== "undefined" && Boolean(navigator.usb);
}

interface DfuStatus {
  status: number;
  pollMs: number;
  state: number;
}

async function getStatus(dev: USBDevice, iface: number): Promise<DfuStatus> {
  const res = await dev.controlTransferIn(
    { requestType: "class", recipient: "interface", request: DFU_GETSTATUS, value: 0, index: iface },
    6
  );
  if (res.status !== "ok" || !res.data || res.data.byteLength < 6) {
    throw new Error(`DFU_GETSTATUS failed (${res.status})`);
  }
  const status = res.data.getUint8(0);
  const pollMs = res.data.getUint8(1) | (res.data.getUint8(2) << 8) | (res.data.getUint8(3) << 16);
  const state = res.data.getUint8(4);
  return { status, pollMs, state };
}

async function clearErrorIfNeeded(dev: USBDevice, iface: number): Promise<DfuStatus> {
  let st = await getStatus(dev, iface);
  if (st.state === DFU_STATE_DFU_ERROR) {
    await dev.controlTransferOut({
      requestType: "class",
      recipient: "interface",
      request: DFU_CLRSTATUS,
      value: 0,
      index: iface,
    });
    st = await getStatus(dev, iface);
  }
  return st;
}

export async function findAuthorizedDfuDevice(): Promise<USBDevice | null> {
  if (!isWebUsbSupported() || !navigator.usb) return null;
  const existing = await navigator.usb.getDevices();
  return existing.find((d) => d.vendorId === STM32_DFU_VID && d.productId === STM32_DFU_PID) ?? null;
}

export async function waitForAuthorizedDfuDevice(timeoutMs = 2400): Promise<USBDevice | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const dev = await findAuthorizedDfuDevice();
    if (dev) return dev;
    await new Promise((r) => setTimeout(r, 200));
  }
  return null;
}

export async function requestDfuDevice(log: (line: string) => void = () => {}): Promise<USBDevice> {
  if (!isWebUsbSupported() || !navigator.usb) {
    throw new Error("WebUSB is not supported in this browser. Use Chrome or Edge.");
  }
  const match = await findAuthorizedDfuDevice();
  if (match) {
    log("Using previously authorized STM32 DFU bootloader (VID 0x0483 / PID 0xDF11).");
    return match;
  }
  log("Requesting STM32 DFU bootloader (VID 0x0483 / PID 0xDF11)...");
  return navigator.usb.requestDevice({
    filters: [{ vendorId: STM32_DFU_VID, productId: STM32_DFU_PID }],
  });
}

async function dnload(dev: USBDevice, iface: number, blockNum: number, data: Uint8Array): Promise<DfuStatus> {
  const res = await dev.controlTransferOut(
    { requestType: "class", recipient: "interface", request: DFU_DNLOAD, value: blockNum, index: iface },
    data.slice()
  );
  if (res.status !== "ok") {
    throw new Error(`DFU_DNLOAD block ${blockNum} failed (${res.status})`);
  }
  let st = await getStatus(dev, iface);
  let guard = 0;
  while (
    st.state !== DFU_STATE_DFU_DNLOAD_IDLE &&
    st.state !== DFU_STATE_DFU_IDLE &&
    st.state !== DFU_STATE_DFU_MANIFEST &&
    st.state !== DFU_STATE_DFU_MANIFEST_WAIT_RESET
  ) {
    if (st.state === DFU_STATE_DFU_ERROR) {
      throw new Error(`DFU error status=${st.status} during block ${blockNum}`);
    }
    if (++guard > 200) throw new Error("DFU status poll timeout");
    await new Promise((r) => setTimeout(r, Math.max(5, st.pollMs || 10)));
    st = await getStatus(dev, iface);
  }
  return st;
}

function dfuseCmd(opcode: number, addr: number): Uint8Array {
  const buf = new Uint8Array(5);
  buf[0] = opcode;
  new DataView(buf.buffer).setUint32(1, addr, true);
  return buf;
}

function detectFlashBytes(alt: USBAlternateInterface | undefined, fallbackFlashKb?: number): number {
  const name = alt?.interfaceName || "";
  const m = name.match(/(\d+)\s*\*\s*(\d+)\s*K/i);
  if (m) {
    const pages = parseInt(m[1], 10);
    const pageKb = parseInt(m[2], 10);
    const totalKb = pages * pageKb;
    if (totalKb === 64 || totalKb === 128 || totalKb === 256 || totalKb === 512) {
      return totalKb * 1024;
    }
  }
  if (
    fallbackFlashKb === 64 ||
    fallbackFlashKb === 128 ||
    fallbackFlashKb === 256 ||
    fallbackFlashKb === 512
  ) {
    return fallbackFlashKb * 1024;
  }
  return 128 * 1024;
}

function findDfuInterface(dev: USBDevice): { iface: number; alt: number; altObj?: USBAlternateInterface } {
  const cfg = dev.configuration;
  if (!cfg) return { iface: 0, alt: 0 };
  for (const intf of cfg.interfaces) {
    const exact = intf.alternates.find(
      (a) => a.interfaceClass === 0xfe && a.interfaceSubclass === 0x01 && a.alternateSetting === 0
    );
    if (exact) return { iface: intf.interfaceNumber, alt: exact.alternateSetting, altObj: exact };
  }
  for (const intf of cfg.interfaces) {
    for (const alt of intf.alternates) {
      if (alt.interfaceClass === 0xfe && alt.interfaceSubclass === 0x01) {
        return { iface: intf.interfaceNumber, alt: alt.alternateSetting, altObj: alt };
      }
    }
  }
  return { iface: 0, alt: 0 };
}

export interface FlashCallbacks {
  device?: USBDevice;
  flashKb?: number;
  onProgress?: (pct: number, step: string) => void;
  onLog?: (line: string) => void;
}

export async function flashBinViaWebUsb(
  arrayBuffer: ArrayBuffer,
  { device, flashKb, onProgress = () => {}, onLog = () => {} }: FlashCallbacks = {}
): Promise<void> {
  if (!isWebUsbSupported() || !navigator.usb) {
    throw new Error("WebUSB is not supported in this browser. Use Chrome or Edge.");
  }
  const raw = new Uint8Array(arrayBuffer);
  const fw = stripDfuSuffix(raw, onLog);
  if (fw.length === 0) throw new Error("Firmware file is empty.");

  const dev = device ?? (await requestDfuDevice(onLog));

  if (!dev.opened) await dev.open();
  try {
    if (!dev.configuration) await dev.selectConfiguration(1);
    const { iface, alt, altObj } = findDfuInterface(dev);
    await dev.claimInterface(iface);
    await dev.selectAlternateInterface(iface, alt);
    await clearErrorIfNeeded(dev, iface);

    const flashBytes = detectFlashBytes(altObj, flashKb);
    const songSlotsStart = FLASH_BASE + flashBytes - SONG_SLOTS_BYTES;
    const songSlotsEnd = FLASH_BASE + flashBytes - 1;
    const maxAppBytes = songSlotsStart - FLASH_BASE;
    if (fw.length > maxAppBytes) {
      throw new Error(
        `Firmware too large (${fw.length} B > ${maxAppBytes} B limit for ${flashBytes / 1024}KB flash) — would overwrite Jukebox song slots at 0x${songSlotsStart.toString(16).toUpperCase()}!`
      );
    }

    const numPages = Math.ceil(fw.length / PAGE_SIZE);
    onLog(
      `Erasing ${numPages} × 2KB pages (0x08000000..0x${(FLASH_BASE + numPages * PAGE_SIZE - 1).toString(16).toUpperCase()})...`
    );
    onLog(
      `Preserving Jukebox song slots on ${flashBytes / 1024}KB flash at 0x${songSlotsStart.toString(16).toUpperCase()}..0x${songSlotsEnd.toString(16).toUpperCase()} (top 10KB untouched).`
    );
    for (let p = 0; p < numPages; p++) {
      const addr = FLASH_BASE + p * PAGE_SIZE;
      await dnload(dev, iface, 0, dfuseCmd(0x41, addr));
      onProgress(Math.round(((p + 1) / numPages) * 40), `Erasing page ${p + 1}/${numPages}`);
    }

    onLog(`Writing ${fw.length} bytes...`);
    const totalBlocks = Math.ceil(fw.length / TRANSFER_SIZE);
    for (let b = 0; b < totalBlocks; b++) {
      const off = b * TRANSFER_SIZE;
      const addr = FLASH_BASE + off;
      const chunk = fw.subarray(off, Math.min(off + TRANSFER_SIZE, fw.length));
      await dnload(dev, iface, 0, dfuseCmd(0x21, addr));
      await dnload(dev, iface, 2, chunk);
      onProgress(40 + Math.round(((b + 1) / totalBlocks) * 55), `Writing block ${b + 1}/${totalBlocks}`);
    }

    onLog("Exiting DFU & rebooting Moonlander...");
    await dnload(dev, iface, 0, dfuseCmd(0x21, FLASH_BASE));
    await dev.controlTransferOut(
      { requestType: "class", recipient: "interface", request: DFU_DNLOAD, value: 0, index: iface },
      new Uint8Array(0)
    );
    try {
      await getStatus(dev, iface);
    } catch {
      // Device resets immediately after manifest — expected
    }
    onProgress(100, "Flash complete! Keyboard rebooting.");
    onLog("FLASH OK — Moonlander rebooted with Jukebox slots intact.");
  } finally {
    try { await dev.close(); } catch {}
  }
}
