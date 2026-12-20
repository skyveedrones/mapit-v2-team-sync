# MAPIT architecture

The existing React 19, TypeScript, Tailwind/shadcn, Wouter and Mapbox UI remains intact. Express/tRPC and Drizzle/MySQL run on Railway. Cloudflare Pages serves the browser build at dist/public; dist/index.js is the Railway bundle. GitHub main remains the deployment source. Clerk, Stripe and R2 remain the configured providers.

Video uploads remain direct-to-R2/chunked/TUS as implemented. The common media writer persists a pending video job and returns immediately. An application-native Railway worker claims pending media rows atomically, uses a lease token and heartbeat, and recovers stale claims after restarts. Only one conversion runs per server process. No Manus scheduling or processing services are used. Development does not process the shared production queue unless explicitly enabled.

The worker reads the original once to bounded temporary disk, probes its primary video stream, and extracts original GPS/DJI metadata. Compatible H.264 is retained; HEVC is encoded to H.264 with FFmpeg. The output has standard GPS/location and capture timestamp fields when available, plus a durable telemetry sidecar. Original R2 media and existing/manual database metadata are never overwritten. Converted files are streamed to R2 using multipart uploads, not held entirely in memory. The same media row stores playback-copy URL, original codec, thumbnail and status. Frontend players prefer a completed H.264 URL and poll only during pending/processing states.

Temporary files are cleaned on success/failure; jobs have timeouts and bounded decoding/encoding threads. Worker leases prevent duplicate claims across Railway replicas. SIGTERM aborts active work and releases its claim for retry. Conversion failure keeps original media accessible and exposes an explicit retry action. Existing media is only queued through a scoped repair action or explicit current-task repair.

Visual identity is unchanged. Processing badges and errors extend the existing Media gallery and player; no redesign is introduced.
