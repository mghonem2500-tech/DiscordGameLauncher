# Electron UI (Fake Game Launcher)

This folder contains an Electron-based GUI for the existing .NET launcher logic.

## Dev prerequisites

- Node.js (LTS recommended)
- .NET SDK 8

## Run

From this folder:

```powershell
npm install
npm run build:dummy
npm run dev
```

## Build an installer (Setup.exe)

```powershell
npm run dist
```

This produces an NSIS installer in `electron/dist/` that installs to Program Files and creates shortcuts.

## Optional: portable build

```powershell
npm run dist:portable
```

Notes:
- The UI stores your installed games in Electron userData as `myGames.json`.
- It stores Discord's detectable app list in userData as `gamelist.json`.
- Fake executables are created under userData `games/` (so the app can run without admin rights).

If `DummyGame.exe` cannot be found, set `DUMMYGAME_EXE` to the built exe path.

## How a game is reported to Discord

Two paths run side by side:

- `src/discord-ipc.js` speaks Discord's local RPC protocol over `discord-ipc-0` to `discord-ipc-9` (frame: little-endian opcode, little-endian length, JSON). It handshakes with the game's application id and sends `SET_ACTIVITY`. This is why a game shows as playing even when Discord publishes no executable name for it.
- `src/activity.js` keeps that connection in step with the running games: it resolves the application id, retries while Discord is closed, reconnects if Discord restarts, and clears the activity before a relaunch so Discord is not left answering a dead session.

The bundled `DummyGame` placeholder process is still started for every game. It is the whole detection path for entries that have no application id.

Application ids come from the library entry, then a manual id set in the app, then a name match against the cached `gamelist.json`.

## Tests

```powershell
npm test
```

`test/discord-ipc.test.js` runs the client against a local fake Discord server, so the framing, handshake, activity and close paths are covered without a Discord client installed.
