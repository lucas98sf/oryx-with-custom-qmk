declare const __SITE_BUILD__: string;

declare module "*.css";
declare module "https://esm.sh/@spotify/basic-pitch@1.0.1";
declare module "https://cdn.jsdelivr.net/npm/@spotify/basic-pitch@1.0.1/+esm";

interface HIDCollectionInfo {
  usagePage: number;
  usage: number;
}

interface HIDInputReportEvent extends Event {
  readonly data: DataView;
  readonly device: HIDDevice;
  readonly reportId: number;
}

interface HIDDevice {
  readonly opened: boolean;
  readonly vendorId: number;
  readonly productId: number;
  readonly productName: string;
  readonly collections: ReadonlyArray<HIDCollectionInfo>;
  oninputreport: ((ev: HIDInputReportEvent) => void) | null;
  open(): Promise<void>;
  close(): Promise<void>;
  sendReport(reportId: number, data: BufferSource): Promise<void>;
}

interface HIDDeviceFilter {
  vendorId?: number;
  productId?: number;
  usagePage?: number;
  usage?: number;
}

interface HIDConnectionEvent extends Event {
  readonly device: HIDDevice;
}

interface NavigatorHID {
  getDevices(): Promise<HIDDevice[]>;
  requestDevice(options: { filters: HIDDeviceFilter[] }): Promise<HIDDevice[]>;
  addEventListener(type: "disconnect" | "connect", listener: (ev: HIDConnectionEvent) => void): void;
}

interface SerialPortInfo {
  usbVendorId?: number;
  usbProductId?: number;
}

interface SerialOutputSignals {
  dataTerminalReady?: boolean;
  requestToSend?: boolean;
  break?: boolean;
}

interface SerialPort {
  readonly readable: ReadableStream<Uint8Array> | null;
  readonly writable: WritableStream<Uint8Array> | null;
  open(options: { baudRate: number }): Promise<void>;
  close(): Promise<void>;
  getInfo?(): SerialPortInfo;
  setSignals?(signals: SerialOutputSignals): Promise<void>;
}

interface NavigatorSerial {
  getPorts?(): Promise<SerialPort[]>;
  requestPort(options?: { filters?: Array<{ usbVendorId?: number; usbProductId?: number }> }): Promise<SerialPort>;
  addEventListener?(type: "connect" | "disconnect", listener: () => void): void;
}

interface USBAlternateInterface {
  alternateSetting: number;
  interfaceClass: number;
  interfaceSubclass: number;
  interfaceProtocol: number;
  readonly interfaceName?: string | null;
}

interface USBInterface {
  interfaceNumber: number;
  alternates: USBAlternateInterface[];
}

interface USBConfiguration {
  interfaces: USBInterface[];
}

interface USBDevice {
  readonly opened: boolean;
  vendorId: number;
  productId: number;
  productName?: string;
  configuration: USBConfiguration | null;
  open(): Promise<void>;
  close(): Promise<void>;
  selectConfiguration(configurationValue: number): Promise<void>;
  claimInterface(interfaceNumber: number): Promise<void>;
  selectAlternateInterface(interfaceNumber: number, alternateSetting: number): Promise<void>;
  releaseInterface(interfaceNumber: number): Promise<void>;
  controlTransferOut(
    setup: { requestType: "class" | "standard" | "vendor"; recipient: "interface" | "device" | "endpoint" | "other"; request: number; value: number; index: number },
    data?: BufferSource
  ): Promise<{ status: string; bytesWritten: number }>;
  controlTransferIn(
    setup: { requestType: "class" | "standard" | "vendor"; recipient: "interface" | "device" | "endpoint" | "other"; request: number; value: number; index: number },
    length: number
  ): Promise<{ status: string; data?: DataView }>;
}

interface NavigatorUSB {
  getDevices(): Promise<USBDevice[]>;
  requestDevice(options: { filters: Array<{ vendorId?: number; productId?: number }> }): Promise<USBDevice>;
}

interface Navigator {
  readonly hid?: NavigatorHID;
  readonly serial?: NavigatorSerial;
  readonly usb?: NavigatorUSB;
}

interface ImageDecoderTrack {
  readonly frameCount?: number;
}

interface ImageDecoder {
  readonly tracks: {
    readonly ready: Promise<void>;
    readonly selectedTrack: ImageDecoderTrack;
  };
  decode(options?: { frameIndex?: number }): Promise<{ image: ImageBitmap & { close(): void } }>;
  close(): void;
}

declare var ImageDecoder: {
  new (init: { data: BufferSource; type: string }): ImageDecoder;
};

interface ImportMetaEnv {
  readonly DEV: boolean;
  readonly PROD: boolean;
  readonly MODE: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

declare module "node:process" {
  export const env: Record<string, string | undefined>;
}

declare var process: {
  readonly env: Record<string, string | undefined>;
};
