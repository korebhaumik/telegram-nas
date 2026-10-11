# Telegram NAS frontend

A responsive vault workspace with file previews, uploads, recovery, and system telemetry. The dark orbital design includes touch-friendly file menus, a mobile navigation dock, reduced-motion support, and iPhone safe-area spacing.

## Development

```sh
bun install
bun dev
```

Open http://localhost:3000. The development server proxies `/api` to `BACKEND_URL` (default: `http://127.0.0.1:8080`). You can also configure a remote engine from the UI.

```sh
bun run typecheck
bun run lint
bun test tests
bun run build:export
```

The static build is generated in `out/` for deployment with the NAS engine. Static hosting cannot proxy API requests; serve alongside the engine or configure its reachable HTTPS URL and CORS.

## iPhone / home-screen app

1. Deploy the frontend over HTTPS and open it in Safari.
2. Choose **Share → Add to Home Screen**, leaving **Open as Web App** enabled if offered.
3. Launch **Telegram NAS** from the home screen.

The manifest, PNG icons, and Apple web-app metadata provide standalone presentation. Dynamic viewport sizing and safe areas accommodate the Dynamic Island, browser chrome, and home indicator. Pinch zoom remains enabled; 16px mobile inputs avoid Safari's focus zoom.

This is an **online** vault: there is no service worker or offline file cache. Uploads, previews, and directory queries require the backend, and iOS may suspend uploads when the app is backgrounded. Keep the app foregrounded during transfers.

For device QA, check grid/list menus, deep folder breadcrumbs, keyboard-open search and connection forms, long filenames, the upload drawer above the dock, and portrait/landscape safe areas in Safari and standalone mode.
