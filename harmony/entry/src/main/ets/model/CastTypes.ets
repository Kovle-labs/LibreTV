/** 投屏相关的跨模块数据类型 */

export interface CastDevice {
  id: string;
  name: string;
  controlUrl: string;
  location: string;
}

export interface CastDeviceSummary {
  id: string;
  name: string;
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

export interface BridgeError {
  error: string;
}
