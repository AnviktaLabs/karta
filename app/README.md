# Karta desktop app

The desktop app uses Tauri 2, React and Vite. It includes chat, a task view, approval and handover prompts, model and key settings, Telegram pairing and system tray controls.

**For a working browser session, run `pnpm start` from the [repository root](../README.md).** The Vite preview shows sample tasks. The native shell connects to the Core daemon over a Windows named pipe. The [default daemon](../packages/core/src/core-daemon.ts) can acknowledge a task without running it in Edge when no task executor is attached.

## Preview the interface

The app has a separate pnpm workspace. From the repository root, run the following in PowerShell.

```powershell
pnpm --dir app install --frozen-lockfile
pnpm --dir app dev
```

Open [the local preview](http://127.0.0.1:1420). In a browser, the [preview adapter](src/lib/coreBridge.ts) supplies example data. Use dummy values when trying the settings screens.

## Check the frontend

```powershell
pnpm --dir app test
pnpm --dir app build
```

The build produces the frontend in `app/dist/`. See [Windows packaging](../installer/) for the native runtime, installer resources and signing steps.
