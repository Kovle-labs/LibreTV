/** 投屏相关的跨模块数据类型 */

export interface CastDevice {
  id: string;
  name: string;
  controlUrl: string;
  renderingControlUrl: string;
  location: string;
  /** 若同 IP 支持免密码 AirPlay 1（如康佳 YunOS 电视 7200 端口），记录如 http://192.168.0.107:7200 */
  airplayUrl: string;
}

export interface CastDeviceSummary {
  id: string;
  name: string;
  supportsVolume: boolean;
  supportsAirplay: boolean;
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
  sessionId?: string;
}

export interface BridgeRequest {
  id: string;
  method: string;
  params?: CastPlayParams;
}

export interface PlayResult {
  mode: string;
  sessionId?: string;
}

export type CastBackgroundState =
  'unused' | 'pending' | 'active' | 'suspended' | 'cancelled' | 'failed';

export type CastTransportType = 'direct' | 'ts' | 'file' | 'range' | 'hls';

export type CastFaultType = 'overflow' | 'upstream' | 'send' | 'offline';

export type CastStopReason = 'user' | 'lockscreen' | 'switch' | 'dispose' | 'error';

export interface CastHealth {
  sessionId: string;
  background: CastBackgroundState;
  transport: CastTransportType;
  lastWriteAt?: number;
  pendingBytes?: number;
  fault?: CastFaultType;
  position?: number;
  sampledAt?: number;
}

export interface CastSessionEndInfo {
  sessionId: string;
  reason: CastStopReason;
  intentional: boolean;
  endedAt: number;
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
