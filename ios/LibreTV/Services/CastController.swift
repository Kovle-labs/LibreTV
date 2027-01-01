import Foundation

@MainActor
final class CastController: ObservableObject {
    private var devices: [String: CastDevice] = [:]
    private var activeDevice: CastDevice?
    private let localProxy = LocalStreamProxy()

    func discover() async -> [CastDeviceSummary] {
        let list = await DlnaDiscovery.discover()
        devices = Dictionary(uniqueKeysWithValues: list.map { ($0.id, $0) })
        return list.map {
            CastDeviceSummary(id: $0.id, name: $0.name, supportsVolume: !$0.renderingControlUrl.isEmpty)
        }
    }

    func play(
        deviceId: String,
        url: String,
        title: String,
        contentType: String,
        protocolInfo: String,
        mode: String,
        headers: [String: String]?
    ) async throws -> PlayResult {
        guard let device = devices[deviceId] else {
            throw DlnaError.unsupported("电视不在设备列表中，请重新搜索")
        }
        if let prev = activeDevice, prev.id != device.id {
            localProxy.stop()
            try? await DlnaClient.stop(device: prev)
        } else if activeDevice != nil {
            localProxy.stop()
        }

        let customHeaders = headers ?? [:]
        let needsLocalRelay = (mode == "relay") || !customHeaders.isEmpty
        let tvUrl: String
        if needsLocalRelay {
            tvUrl = try await localProxy.start(
                url: url,
                contentType: contentType,
                headers: customHeaders
            )
        } else {
            tvUrl = url
        }

        do {
            try await DlnaClient.play(device: device, url: tvUrl, title: title, protocolInfo: protocolInfo)
        } catch {
            if needsLocalRelay {
                localProxy.stop()
            }
            throw error
        }
        activeDevice = device
        return PlayResult(mode: needsLocalRelay ? "relay" : "direct")
    }

    func stop() async {
        localProxy.stop()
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
