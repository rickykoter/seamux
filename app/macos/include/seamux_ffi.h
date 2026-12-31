#ifndef SEAMUX_FFI_H
#define SEAMUX_FFI_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    // Emit a JSON event to the WebView and any native Swift subscribers.
    void (*on_event)(const char *event_name, const char *payload_json);

    // Push a streaming channel message. When is_binary is true, data points to
    // raw bytes of length len; otherwise data is a UTF-8 JSON string of length len.
    // Returns true if the channel is still open.
    bool (*on_channel)(uint64_t channel_id, bool is_binary, const uint8_t *data, size_t len);

    // Notify the host that the last Rust sender for channel_id was dropped so
    // the JS Channel can clean up its callback and sequence state.
    void (*on_channel_end)(uint64_t channel_id);

    // Resolve or reject an async seamux_invoke call.
    void (*on_invoke_reply)(uint64_t req_id, bool ok, const char *json);

    // Complete an async seamux_scheme request. headers_json is a JSON array of [name, value].
    void (*on_scheme_reply)(
        uint64_t req_id,
        uint16_t status,
        const char *content_type,
        const char *headers_json,
        const uint8_t *body,
        size_t body_len
    );

    // Synchronous host-shell operation (e.g. "show", "hide", "bring_forward",
    // "focus_away", "open_away", "is_front", "notify"). If the host returns a
    // heap-allocated C string (malloc), Rust reads it and frees it via free().
    char *(*on_host_op)(const char *op, const char *arg_json);
} SeamuxCallbacks;

// Initialize paths/locale, register host callbacks, write build stamp, and
// start background watches (gated on Full Disk Access). Must be called once.
void seamux_start(SeamuxCallbacks callbacks);

// Dispatch a Rust command asynchronously; replies via callbacks.on_invoke_reply.
void seamux_invoke(uint64_t req_id, const char *cmd, const char *args_json);

// Handle a custom URI scheme request ("regatta", "wakefile", "linkmedia",
// "regattavisual") asynchronously; replies via callbacks.on_scheme_reply.
void seamux_scheme(uint64_t req_id, const char *scheme, const char *url, const char *range_header);

// Update window visibility/focus state from AppKit (emits app:activity and wakes hub).
void seamux_set_activity(bool seen, bool focused);

// Emit an app-level event directly from Swift (e.g. "app:summoned", "search:open", "sheet:key").
void seamux_emit(const char *event_name, const char *payload_json);

// Handle a seamux:// deep link opened via macOS.
void seamux_open_url(const char *url);

// Handle a UNUserNotificationCenter click or action button.
void seamux_notify_action(int32_t notification_id, bool has_id, const char *action_id);

// Evaluate focus-guard policy after losing key status. Returns true if the panel
// should take focus back. Records the verdict in focus_log.
bool seamux_focus_check(
    const char *front_bundle_id,
    bool ours,
    bool visible,
    bool pointer_over,
    bool clicked_elsewhere,
    bool modifier
);

// Record a hide event in focus_log.
void seamux_focus_log_hid(const char *by);

// Allow focus to move to another app briefly (e.g. before opening an external URL).
void seamux_allow_focus_away(void);

// Return JSON array of [accelerator, name] pairs for sheet_keys(). Caller frees with seamux_free_string.
char *seamux_sheet_keys_json(void);

// Return JSON object with hotkeys and search hotkey definitions. Caller frees with seamux_free_string.
char *seamux_hotkeys_json(void);

// Return true if built with --features inspector.
bool seamux_is_inspector(void);

// Notify Rust that the Mac woke from sleep so the hub refreshes immediately.
void seamux_did_wake(void);

// Clean shutdown: stop review agents, online searches, and share tunnels.
void seamux_shutdown(void);

// Free a string returned by seamux_*_json().
void seamux_free_string(char *s);

typedef struct {
    uint32_t eventClass;
    uint32_t eventKind;
} SeamuxEventTypeSpec;

typedef struct {
    uint32_t signature;
    uint32_t id;
} SeamuxEventHotKeyID;

#ifdef __cplusplus
}
#endif

#endif // SEAMUX_FFI_H
