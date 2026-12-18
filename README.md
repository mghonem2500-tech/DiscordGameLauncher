# 🎮 Medo Game Launcher

### A lightweight Windows desktop app for experimenting with Discord game-activity detection

[⬇️ Download v0.4.0](https://github.com/mghonem2500-tech/DiscordGameLauncher/releases/download/release_0.4.0/Medo.Game.Launcher.Setup.0.4.0.exe) · [📦 View all releases](https://github.com/mghonem2500-tech/DiscordGameLauncher/releases)

---

> **Built on** [Jeardey/discord-fake-game-launcher](https://github.com/Jeardey/discord-fake-game-launcher). This project started from that launcher and adds its own reporting path, interface and features.

> **In brief:** Medo Game Launcher shows a selected game as playing in Discord. It does **not** install or run the actual game.

## ✨ Features

- 🔌 **Direct Discord reporting.** Games with a Discord application id are reported to the Discord client over its local connection, so they show as playing whatever their executable is called.
- 🧩 **Placeholder fallback.** Games with no application id still get a local placeholder process named after the game, which is how the older detection worked.
- 🔎 **Browse and search** the available game catalog, including Roman numerals matched as numbers (`FC 25` finds `FC XXV` and the other way round).
- 🎛️ **Pick the executable** when Discord lists more than one for an app, or type your own for apps that list none.
- 🆔 **Set an application id by hand** for any library entry whose catalog entry has none.
- 🔄 **Refresh the catalog** while keeping the last valid local copy if an update fails.
- ▶️ **Start or stop** games from the launcher, including several at once.
- 🪟 **Game-specific window title** that displays the selected game name.
- 🌐 **English and Arabic interface**, including right-to-left layout support.
- 💾 **Persistent library and process state**, with safer local file updates and backup recovery.
- 🔗 **Share and shortcut options** for supported library entries.
- ⬆️ **In-app update support** for published releases.

## 🧭 How it works

1. The app loads its local game catalog and can request a refresh from the configured source.
2. Choose a game from the searchable list.
3. When the game has a Discord application id, the launcher opens Discord’s local IPC pipe (`discord-ipc-0` to `discord-ipc-9`) and sends `SET_ACTIVITY` with that application id. Discord then shows the app as playing, and the executable name does not matter. The connection is re-established by itself if Discord restarts while a game is running.
4. At the same time the launcher places a copy of its bundled `DummyGame` template in the app’s per-user data folder, named after the game’s registered executable, and starts it. That placeholder is what keeps a real process running, and it is the whole detection path for entries that have no application id.
5. Stopping a game clears the reported activity and closes the connection before the next launch, so a quick stop and relaunch does not time out.

The placeholder is not the real game and does not provide gameplay. Activity, Quest, promotion, or reward recognition and completion are not guaranteed.

### Honest limits

- A game that has **no Discord application** cannot be shown under its own name, here or in any launcher. Discord has nothing to attach the activity to. Such entries fall back to the placeholder process name.
- Reporting uses Discord’s local RPC connection. It needs the Discord desktop client running on the same machine.
- Quests and other Discord programmes can require the real game. This app does not provide it.

## 📥 Install

Download the Windows installer from the [v0.4.0 release page](https://github.com/mghonem2500-tech/DiscordGameLauncher/releases/tag/release_0.4.0) and run it. The installer creates the desktop and Start Menu shortcuts configured for the app.

## 🧑‍💻 Build from source

### Requirements

- 🪟 Windows 10 or later, 64-bit
- 🟣 .NET SDK 8.0 or later
- 🟢 Node.js 20 or later with npm

### Build the DummyGame template

From the repository root, publish the template into Electron’s build resources:

```powershell
dotnet publish ./src/DummyGame/DummyGame.csproj -c Release -o ./electron/build-resources/dummygame
```

### Install dependencies and run checks

```powershell
cd ./electron
npm ci
npm run check
npm run validate:template
```

### Create the Windows installer

```powershell
npm run dist
npm run validate:package
```

The installer is written to `electron/dist/` with a filename similar to `Medo.Game.Launcher.Setup.0.4.0.exe`.

To launch the development UI, run `npm start` from the `electron` directory. Publish the DummyGame template first if you want to test starting a placeholder process.

## 🗂️ Local data

The launcher stores its catalog, library settings (including any application id you typed by hand), process state, and generated placeholder files in Electron’s per-user application-data folder. Placeholder executables are kept under the launcher’s own `games` directory; they are not installed into the original game’s folder.

## ⚠️ Responsible use and disclaimer

This is an independent project and is not affiliated with, endorsed by, or sponsored by Discord Inc., game developers, publishers, or advertisers. Discord and all referenced game names and marks belong to their respective owners.

A simulated process may conflict with Discord’s terms, game policies, or promotional requirements. Use the app only where permitted, and do not present a placeholder process as proof that you are playing a real game. The project does not guarantee Discord activity detection or completion of any Quest, offer, or reward. Use it at your own risk.
