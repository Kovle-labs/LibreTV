/** 投屏相关的跨模块数据类型 */

export interface CastDevice {
  id: string;
  name: string;
  controlUrl: string;
  renderingControlUrl: string;
  location: string;
}

export interface CastDeviceSummary {
  id: string;
  name: string;
  supportsVolume: boolean;
}

export interface DiscoverResult {
  devices: CastDeviceSummary[];
}

export interface CastPlayParams {
  deviceId?: string;
  url?: string;
  title?: string;
  contentType?: string;
  protocolInfo?: string;
  mode?: string;
  headers?: Record<string, string>;
  seconds?: number;
  volume?: number;
  muted?: boolean;
  theme?: string;
}

export interface BridgeRequest {
  id: string;
  method: string;
  params?: CastPlayParams;
}

export interface PlayResult {
  mode: string;
}

export interface CastPosition {
  position: number;
  duration: number;
  state: string;
}

export interface CastVolume {
  volume: number;
  muted: boolean;
}

export interface BridgeError {
  error: string;
}
