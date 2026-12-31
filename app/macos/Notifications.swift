import Foundation
import UserNotifications

/// Native `UNUserNotificationCenter` notification manager replacing
/// `tauri-plugin-notification`, `notify-rust`, and `mac-usernotifications`
/// (dropping deprecated `NSUserNotificationCenter` and 2 Hz polling).
final class NotificationManager: NSObject, UNUserNotificationCenterDelegate {
    private let lock = NSLock()
    private var categories: [String: UNNotificationCategory] = [:]
    private var isBundled: Bool { Bundle.main.bundleIdentifier != nil }

    func setup() {
        guard isBundled else { return }
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        center.requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
    }

    func post(argJson: String) {
        guard isBundled,
              let data = argJson.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return
        }

        let id = (obj["id"] as? NSNumber)?.int32Value
        let title = (obj["title"] as? String) ?? "Regatta"
        let body = (obj["body"] as? String) ?? ""
        let soundName = obj["sound"] as? String
        let categoryId = obj["category"] as? String
        let rawActions = (obj["actions"] as? [[String: Any]]) ?? []

        let center = UNUserNotificationCenter.current()

        if let catId = categoryId, !catId.isEmpty, !rawActions.isEmpty {
            let actions: [UNNotificationAction] = rawActions.compactMap { item in
                guard let actId = item["id"] as? String,
                      let actTitle = item["title"] as? String else { return nil }
                return UNNotificationAction(identifier: actId, title: actTitle, options: [])
            }
            let cat = UNNotificationCategory(
                identifier: catId,
                actions: actions,
                intentIdentifiers: [],
                options: []
            )
            lock.lock()
            categories[catId] = cat
            let all = Set(categories.values)
            lock.unlock()
            center.setNotificationCategories(all)
        }

        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        if let catId = categoryId, !catId.isEmpty {
            content.categoryIdentifier = catId
        }
        if let id {
            content.userInfo = ["regatta_id": NSNumber(value: id)]
        }
        if let s = soundName, !s.isEmpty {
            content.sound = UNNotificationSound(named: UNNotificationSoundName(rawValue: "\(s).aiff"))
        } else {
            content.sound = .default
        }

        let reqId = id.map { "regatta-\($0)" } ?? "regatta-\(UUID().uuidString)"
        let request = UNNotificationRequest(identifier: reqId, content: content, trigger: nil)
        center.add(request, withCompletionHandler: nil)
    }

    // MARK: - UNUserNotificationCenterDelegate

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        // Rust's notify_app already suppresses banners for the focused pane.
        completionHandler([.banner, .sound])
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let userInfo = response.notification.request.content.userInfo
        let id = (userInfo["regatta_id"] as? NSNumber)?.int32Value
        let action: String
        if response.actionIdentifier == UNNotificationDefaultActionIdentifier ||
           response.actionIdentifier == UNNotificationDismissActionIdentifier {
            action = ""
        } else {
            action = response.actionIdentifier
        }
        if response.actionIdentifier != UNNotificationDismissActionIdentifier {
            RustBridge.shared.notifyAction(id: id, action: action)
        }
        completionHandler()
    }
}
