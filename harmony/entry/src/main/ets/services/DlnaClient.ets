import { http } from '@kit.NetworkKit';
import { CastDevice, CastPosition, CastVolume } from '../model/CastTypes';
import { escapeXml, extractXmlTag, sleep } from './NetUtils';

/** DLNA AVTransport & RenderingControl SOAP 控制 */

const AVTRANSPORT_SERVICE = 'urn:schemas-upnp-org:service:AVTransport:1';
const RENDERING_CONTROL_SERVICE = 'urn:schemas-upnp-org:service:RenderingControl:1';

async function soapRequest(
  controlUrl: string,
  service: string,
  action: string,
  body: string
): Promise<string> {
  const envelope = '<?xml version="1.0" encoding="utf-8"?>' +
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" ' +
    's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
    '<s:Body><u:' + action + ' xmlns:u="' + service + '">' + body +
    '</u:' + action + '></s:Body></s:Envelope>';

  const headers: Record<string, string> = {
    'Content-Type': 'text/xml; charset="utf-8"',
    'SOAPACTION': '"' + service + '#' + action + '"',
    'Connection': 'close',
  };

  const request = http.createHttp();
  try {
    const response = await request.request(controlUrl, {
      method: http.RequestMethod.POST,
      header: headers,
      extraData: envelope,
      expectDataType: http.HttpDataType.STRING,
      connectTimeout: 5000,
      readTimeout: 8000,
      usingCache: false,
      usingProxy: false,
    });
    const code: number = response.responseCode;
    if (code < 200 || code >= 300) {
      throw new Error(`电视返回错误（HTTP ${code}）`);
    }
    if (typeof response.result === 'string') {
      return response.result as string;
    }
    return '';
  } finally {
    request.destroy();
  }
}

function buildDidl(title: string, url: string, protocolInfo: string): string {
  return '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" ' +
    'xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">' +
    '<item id="0" parentID="-1" restricted="1">' +
    '<dc:title>' + escapeXml(title) + '</dc:title>' +
    '<upnp:class>object.item.videoItem</upnp:class>' +
    '<res protocolInfo="' + escapeXml(protocolInfo) + '">' + escapeXml(url) + '</res>' +
    '</item></DIDL-Lite>';
}

function formatClockTime(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const hh = h < 10 ? '0' + h : '' + h;
  const mm = m < 10 ? '0' + m : '' + m;
  const ss = s < 10 ? '0' + s : '' + s;
  return hh + ':' + mm + ':' + ss;
}

export async function playOnDevice(
  device: CastDevice,
  url: string,
  title: string,
  protocolInfo: string
): Promise<void> {
  const didl = buildDidl(title, url, protocolInfo);
  const setBody = '<InstanceID>0</InstanceID>' +
    '<CurrentURI>' + escapeXml(url) + '</CurrentURI>' +
    '<CurrentURIMetaData>' + escapeXml(didl) + '</CurrentURIMetaData>';
  await soapRequest(device.controlUrl, AVTRANSPORT_SERVICE, 'SetAVTransportURI', setBody);
  await sleep(200);
  await soapRequest(
    device.controlUrl,
    AVTRANSPORT_SERVICE,
    'Play',
    '<InstanceID>0</InstanceID><Speed>1</Speed>'
  );
}

export async function pauseDevice(device: CastDevice): Promise<void> {
  await soapRequest(device.controlUrl, AVTRANSPORT_SERVICE, 'Pause', '<InstanceID>0</InstanceID>');
}

export async function resumeDevice(device: CastDevice): Promise<void> {
  await soapRequest(
    device.controlUrl,
    AVTRANSPORT_SERVICE,
    'Play',
    '<InstanceID>0</InstanceID><Speed>1</Speed>'
  );
}

export async function seekDevice(device: CastDevice, seconds: number): Promise<void> {
  const target = formatClockTime(seconds);
  await soapRequest(
    device.controlUrl,
    AVTRANSPORT_SERVICE,
    'Seek',
    '<InstanceID>0</InstanceID><Unit>REL_TIME</Unit><Target>' + target + '</Target>'
  );
}

export async function stopDevice(device: CastDevice): Promise<void> {
  await soapRequest(device.controlUrl, AVTRANSPORT_SERVICE, 'Stop', '<InstanceID>0</InstanceID>');
}

function parseClockTime(text: string): number {
  const parts = text.trim().split(':');
  if (parts.length !== 3) {
    return 0;
  }
  const h = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10);
  const s = parseInt(parts[2], 10);
  if (isNaN(h) || isNaN(m) || isNaN(s)) {
    return 0;
  }
  return h * 3600 + m * 60 + s;
}

export async function getDevicePosition(device: CastDevice): Promise<CastPosition> {
  const infoXml = await soapRequest(
    device.controlUrl,
    AVTRANSPORT_SERVICE,
    'GetTransportInfo',
    '<InstanceID>0</InstanceID>'
  );
  const state = extractXmlTag(infoXml, 'CurrentTransportState');
  const posXml = await soapRequest(
    device.controlUrl,
    AVTRANSPORT_SERVICE,
    'GetPositionInfo',
    '<InstanceID>0</InstanceID>'
  );
  const position = parseClockTime(extractXmlTag(posXml, 'RelTime'));
  const duration = parseClockTime(extractXmlTag(posXml, 'TrackDuration'));
  return { position: position, duration: duration, state: state };
}

export async function getDeviceVolume(device: CastDevice): Promise<CastVolume> {
  if (device.renderingControlUrl.length === 0) {
    throw new Error('电视不支持远程音量控制');
  }
  const volXml = await soapRequest(
    device.renderingControlUrl,
    RENDERING_CONTROL_SERVICE,
    'GetVolume',
    '<InstanceID>0</InstanceID><Channel>Master</Channel>'
  );
  const rawVol = parseInt(extractXmlTag(volXml, 'CurrentVolume'), 10);
  const volume = isNaN(rawVol) ? 0 : Math.max(0, Math.min(100, rawVol));
  let muted = false;
  try {
    const muteXml = await soapRequest(
      device.renderingControlUrl,
      RENDERING_CONTROL_SERVICE,
      'GetMute',
      '<InstanceID>0</InstanceID><Channel>Master</Channel>'
    );
    const rawMute = extractXmlTag(muteXml, 'CurrentMute').trim().toLowerCase();
    muted = rawMute === '1' || rawMute === 'true';
  } catch (e) {
    // 部分电视不实现 GetMute，忽略
  }
  return { volume: volume, muted: muted };
}

export async function setDeviceVolume(device: CastDevice, volume: number): Promise<void> {
  if (device.renderingControlUrl.length === 0) {
    throw new Error('电视不支持远程音量控制');
  }
  const clamped = Math.max(0, Math.min(100, Math.round(volume)));
  await soapRequest(
    device.renderingControlUrl,
    RENDERING_CONTROL_SERVICE,
    'SetVolume',
    '<InstanceID>0</InstanceID><Channel>Master</Channel><DesiredVolume>' + clamped + '</DesiredVolume>'
  );
}

export async function setDeviceMute(device: CastDevice, muted: boolean): Promise<void> {
  if (device.renderingControlUrl.length === 0) {
    throw new Error('电视不支持远程静音控制');
  }
  await soapRequest(
    device.renderingControlUrl,
    RENDERING_CONTROL_SERVICE,
    'SetMute',
    '<InstanceID>0</InstanceID><Channel>Master</Channel><DesiredMute>' + (muted ? '1' : '0') + '</DesiredMute>'
  );
}
