import Foundation

@MainActor
final class CastController: ObservableObject {
    private var devices: [String: CastDevice] = [:]
    private var activeDevice: CastDevice?

    func discover() async -> [CastDeviceSummary] {
        let list = await DlnaDiscovery.discover()
        devices = Dictionary(uniqueKeysWithValues: list.map { ($0.id, $0) })
        return list.map {
            CastDeviceSummary(id: $0.id, name: $0.name, supportsVolume: !$0.renderingControlUrl.isEmpty)
        }
    }

    func play(deviceId: String, url: String, title: String, protocolInfo: String) async throws -> PlayResult {
        guard let device = devices[deviceId] else {
            throw DlnaError.unsupported("电视不在设备列表中，请重新搜索")
        }
        if let prev = activeDevice, prev.id != device.id {
            try? await DlnaClient.stop(device: prev)
        }
        try await DlnaClient.play(device: device, url: url, title: title, protocolInfo: protocolInfo)
        activeDevice = device
        return PlayResult(mode: "direct")
    }

    func stop() async {
        guard let device = activeDevice else { return }
        activeDevice = nil
        try? await DlnaClient.stop(device: device)
    }

    func pause() async throws {
        guard let device = activeDevice else { throw DlnaError.unsupported("当前没有正在投屏的设备") }
        try await DlnaClient.pause(device: device)
    }

    func resume() async throws {
        guard let device = activeDevice else { throw DlnaError.unsupported("当前没有正在投屏的设备") }
        try await DlnaClient.resume(device: device)
    }

    func seek(seconds: Int) async throws {
        guard let device = activeDevice else { throw DlnaError.unsupported("当前没有正在投屏的设备") }
        try await DlnaClient.seek(device: device, seconds: seconds)
    }

    func getPosition() async throws -> CastPosition {
        guard let device = activeDevice else { throw DlnaError.unsupported("当前没有正在投屏的设备") }
        return try await DlnaClient.getPosition(device: device)
    }

    func getVolume() async throws -> CastVolume {
        guard let device = activeDevice else { throw DlnaError.unsupported("当前没有正在投屏的设备") }
        return try await DlnaClient.getVolume(device: device)
    }

    func setVolume(_ volume: Int) async throws {
        guard let device = activeDevice else { throw DlnaError.unsupported("当前没有正在投屏的设备") }
        try await DlnaClient.setVolume(device: device, volume: volume)
    }

    func setMute(_ muted: Bool) async throws {
        guard let device = activeDevice else { throw DlnaError.unsupported("当前没有正在投屏的设备") }
        try await DlnaClient.setMute(device: device, muted: muted)
    }
}
