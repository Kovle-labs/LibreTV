import { http } from '@kit.NetworkKit';
import { CastDevice, CastPosition } from '../model/CastTypes';
import { escapeXml, sleep } from './NetUtils';

/** DLNA AVTransport SOAP 控制 */

const AVTRANSPORT_SERVICE = 'urn:schemas-upnp-org:service:AVTransport:1';

async function soapRequest(controlUrl: string, action: string, body: string): Promise<string> {
  const envelope = '<?xml version="1.0" encoding="utf-8"?>' +
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" ' +
    's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
    '<s:Body><u:' + action + ' xmlns:u="' + AVTRANSPORT_SERVICE + '">' + body +
    '</u:' + action + '></s:Body></s:Envelope>';

  const headers: Record<string, string> = {
    'Content-Type': 'text/xml; charset="utf-8"',
    'SOAPACTION': '"' + AVTRANSPORT_SERVICE + '#' + action + '"',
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
  await soapRequest(device.controlUrl, 'SetAVTransportURI', setBody);
  await sleep(200);
  await soapRequest(
    device.controlUrl,
    'Play',
    '<InstanceID>0</InstanceID><Speed>1</Speed>'
  );
}

export async function stopDevice(device: CastDevice): Promise<void> {
  await soapRequest(device.controlUrl, 'Stop', '<InstanceID>0</InstanceID>');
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

function extractTag(xml: string, tag: string): string {
  const open = '<' + tag + '>';
  const close = '</' + tag + '>';
  const start = xml.indexOf(open);
  if (start < 0) {
    return '';
  }
  const end = xml.indexOf(close, start + open.length);
  if (end < 0) {
    return '';
  }
  return xml.slice(start + open.length, end).trim();
}

export async function getDevicePosition(device: CastDevice): Promise<CastPosition> {
  const infoXml = await soapRequest(
    device.controlUrl,
    'GetTransportInfo',
    '<InstanceID>0</InstanceID>'
  );
  const state = extractTag(infoXml, 'CurrentTransportState');
  const posXml = await soapRequest(
    device.controlUrl,
    'GetPositionInfo',
    '<InstanceID>0</InstanceID>'
  );
  const position = parseClockTime(extractTag(posXml, 'RelTime'));
  const duration = parseClockTime(extractTag(posXml, 'TrackDuration'));
  return { position: position, duration: duration, state: state };
}
