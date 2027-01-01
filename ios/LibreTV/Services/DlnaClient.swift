import Foundation

enum DlnaError: LocalizedError {
    case httpError(Int)
    case unsupported(String)
    case invalidControlUrl

    var errorDescription: String? {
        switch self {
        case .httpError(let code): return "电视返回错误（HTTP \(code)）"
        case .unsupported(let msg): return msg
        case .invalidControlUrl: return "无效的电视控制地址"
        }
    }
}

enum DlnaClient {
    private static let avTransportService = "urn:schemas-upnp-org:service:AVTransport:1"
    private static let renderingControlService = "urn:schemas-upnp-org:service:RenderingControl:1"

    private static func soapRequest(controlUrl: String, service: String, action: String, body: String) async throws -> String {
        guard let url = URL(string: controlUrl) else {
            throw DlnaError.invalidControlUrl
        }
        let envelope = """
        <?xml version="1.0" encoding="utf-8"?>
        <s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">
        <s:Body><u:\(action) xmlns:u="\(service)">\(body)</u:\(action)></s:Body></s:Envelope>
        """
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 8
        req.setValue("text/xml; charset=\"utf-8\"", forHTTPHeaderField: "Content-Type")
        req.setValue("\"\(service)#\(action)\"", forHTTPHeaderField: "SOAPACTION")
        req.setValue("close", forHTTPHeaderField: "Connection")
        req.httpBody = envelope.data(using: .utf8)

        let (data, response) = try await URLSession.shared.data(for: req)
        guard let http = response as? HTTPURLResponse else {
            throw DlnaError.httpError(0)
        }
        guard (200..<300).contains(http.statusCode) else {
            throw DlnaError.httpError(http.statusCode)
        }
        return String(data: data, encoding: .utf8) ?? ""
    }

    private static func buildDidl(title: String, url: String, protocolInfo: String) -> String {
        "<DIDL-Lite xmlns=\"urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/\" " +
        "xmlns:dc=\"http://purl.org/dc/elements/1.1/\" " +
        "xmlns:upnp=\"urn:schemas-upnp-org:metadata-1-0/upnp/\">" +
        "<item id=\"0\" parentID=\"-1\" restricted=\"1\">" +
        "<dc:title>\(XmlHelper.escape(title))</dc:title>" +
        "<upnp:class>object.item.videoItem</upnp:class>" +
        "<res protocolInfo=\"\(XmlHelper.escape(protocolInfo))\">\(XmlHelper.escape(url))</res>" +
        "</item></DIDL-Lite>"
    }

    private static func formatClockTime(_ seconds: Int) -> String {
        let total = max(0, seconds)
        return String(format: "%02d:%02d:%02d", total / 3600, (total % 3600) / 60, total % 60)
    }

    private static func parseClockTime(_ text: String) -> Int {
        let parts = text.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: ":")
        guard parts.count == 3,
              let h = Int(parts[0]),
              let m = Int(parts[1]),
              let s = Int(parts[2].split(separator: ".").first ?? "0") else {
            return 0
        }
        return h * 3600 + m * 60 + s
    }

    static func play(device: CastDevice, url: String, title: String, protocolInfo: String) async throws {
        let didl = buildDidl(title: title, url: url, protocolInfo: protocolInfo)
        let setBody = "<InstanceID>0</InstanceID>" +
            "<CurrentURI>\(XmlHelper.escape(url))</CurrentURI>" +
            "<CurrentURIMetaData>\(XmlHelper.escape(didl))</CurrentURIMetaData>"
        _ = try await soapRequest(controlUrl: device.controlUrl, service: avTransportService, action: "SetAVTransportURI", body: setBody)
        try? await Task.sleep(nanoseconds: 200_000_000)
        _ = try await soapRequest(controlUrl: device.controlUrl, service: avTransportService, action: "Play", body: "<InstanceID>0</InstanceID><Speed>1</Speed>")
    }

    static func pause(device: CastDevice) async throws {
        _ = try await soapRequest(controlUrl: device.controlUrl, service: avTransportService, action: "Pause", body: "<InstanceID>0</InstanceID>")
    }

    static func resume(device: CastDevice) async throws {
        _ = try await soapRequest(controlUrl: device.controlUrl, service: avTransportService, action: "Play", body: "<InstanceID>0</InstanceID><Speed>1</Speed>")
    }

    static func seek(device: CastDevice, seconds: Int) async throws {
        let target = formatClockTime(seconds)
        _ = try await soapRequest(
            controlUrl: device.controlUrl,
            service: avTransportService,
            action: "Seek",
            body: "<InstanceID>0</InstanceID><Unit>REL_TIME</Unit><Target>\(target)</Target>"
        )
    }

    static func stop(device: CastDevice) async throws {
        _ = try await soapRequest(controlUrl: device.controlUrl, service: avTransportService, action: "Stop", body: "<InstanceID>0</InstanceID>")
    }

    static func getPosition(device: CastDevice) async throws -> CastPosition {
        let infoXml = try await soapRequest(controlUrl: device.controlUrl, service: avTransportService, action: "GetTransportInfo", body: "<InstanceID>0</InstanceID>")
        let state = XmlHelper.extractTag(infoXml, tag: "CurrentTransportState")
        let posXml = try await soapRequest(controlUrl: device.controlUrl, service: avTransportService, action: "GetPositionInfo", body: "<InstanceID>0</InstanceID>")
        let position = parseClockTime(XmlHelper.extractTag(posXml, tag: "RelTime"))
        let duration = parseClockTime(XmlHelper.extractTag(posXml, tag: "TrackDuration"))
        return CastPosition(position: position, duration: duration, state: state)
    }

    static func getVolume(device: CastDevice) async throws -> CastVolume {
        guard !device.renderingControlUrl.isEmpty else {
            throw DlnaError.unsupported("电视不支持远程音量控制")
        }
        let volXml = try await soapRequest(
            controlUrl: device.renderingControlUrl,
            service: renderingControlService,
            action: "GetVolume",
            body: "<InstanceID>0</InstanceID><Channel>Master</Channel>"
        )
        let rawVol = Int(XmlHelper.extractTag(volXml, tag: "CurrentVolume")) ?? 0
        let volume = max(0, min(100, rawVol))
        var muted = false
        if let muteXml = try? await soapRequest(
            controlUrl: device.renderingControlUrl,
            service: renderingControlService,
            action: "GetMute",
            body: "<InstanceID>0</InstanceID><Channel>Master</Channel>"
        ) {
            let raw = XmlHelper.extractTag(muteXml, tag: "CurrentMute").lowercased()
            muted = raw == "1" || raw == "true"
        }
        return CastVolume(volume: volume, muted: muted)
    }

    static func setVolume(device: CastDevice, volume: Int) async throws {
        guard !device.renderingControlUrl.isEmpty else {
            throw DlnaError.unsupported("电视不支持远程音量控制")
        }
        let clamped = max(0, min(100, volume))
        _ = try await soapRequest(
            controlUrl: device.renderingControlUrl,
            service: renderingControlService,
            action: "SetVolume",
            body: "<InstanceID>0</InstanceID><Channel>Master</Channel><DesiredVolume>\(clamped)</DesiredVolume>"
        )
    }

    static func setMute(device: CastDevice, muted: Bool) async throws {
        guard !device.renderingControlUrl.isEmpty else {
            throw DlnaError.unsupported("电视不支持远程静音控制")
        }
        _ = try await soapRequest(
            controlUrl: device.renderingControlUrl,
            service: renderingControlService,
            action: "SetMute",
            body: "<InstanceID>0</InstanceID><Channel>Master</Channel><DesiredMute>\(muted ? "1" : "0")</DesiredMute>"
        )
    }
}
