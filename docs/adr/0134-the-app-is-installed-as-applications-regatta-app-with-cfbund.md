# 0134. The app is installed as ~/Applications/Regatta.app, with CFBundleName and CFBundleDisplayName Regatta, Tauri's productName and window title Regatta, and tray labels Show Regatta / Quit Regatta. The bundle id stays dev.seamux.app and the binary stays seamux-app. install.sh treats an existing ~/Applications/seamux.app as the previous app: it quits it by bundle id, moves it aside to ~/.cache/seamux/replaced-apps like any replaced app, and prunes old backups under both names. crew's app_running matches the binary path /Contents/MacOS/seamux-app, so it finds the app under either bundle name.

Date: 2026-12-05

## Status

Accepted

## Context

Tauri's bundler is off, and install.sh assembles the bundle and writes its Info.plist, so the app's name lives in install.sh. The bundle id ties macOS permissions, Application Support data and the seamux:// handler to the app.

## Decision

The person chose to rename the app and keep its id. Tauri's bundler is off and install.sh writes the Info.plist itself, so install.sh is where macOS gets the app's name. Without the move-aside, two apps with one bundle id would sit in ~/Applications.

## Consequences

The Dock, menu bar and banners say Regatta, and nothing the app has been granted starts over. Two names describe one app until the deep plan: Regatta.app on disk, dev.seamux.app as its id. A Dock pin or Login Item for the old bundle has to be re-added once.
