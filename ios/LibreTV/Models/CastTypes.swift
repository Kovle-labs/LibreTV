import Foundation

struct CastDevice: Codable, Identifiable, Equatable {
    let id: String
    let name: String
    let controlUrl: String
    let renderingControlUrl: String
    let location: String
}

struct CastDeviceSummary: Codable {
    let id: String
    let name: String
    let supportsVolume: Bool
}

struct DiscoverResult: Codable {
    let devices: [CastDeviceSummary]
}

struct CastPlayParams: Codable {
    let deviceId: String?
    let url: String?
    let title: String?
    let contentType: String?
    let protocolInfo: String?
    let mode: String?
    let headers: [String: String]?
    let seconds: Double?
    let volume: Double?
    let muted: Bool?
    let theme: String?
}

struct BridgeRequest: Codable {
    let id: String
    let method: String
    let params: CastPlayParams?
}

struct PlayResult: Codable {
    let mode: String
}

struct CastPosition: Codable {
    let position: Int
    let duration: Int
    let state: String
}

struct CastVolume: Codable {
    let volume: Int
    let muted: Bool
}

struct BridgeErrorPayload: Codable {
    let error: String
}
