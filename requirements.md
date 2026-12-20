# MAPIT requirements

## Production and delivery

Keep the existing React/TypeScript application and Git history. Production uses Cloudflare Pages for the frontend, Railway for the backend, GitHub main for deployment, Clerk authentication, Stripe billing, and Cloudflare R2 media storage. Do not introduce Manus-dependent production processing. Preserve existing project, media, GIS, survey, client, and subscription behavior.

## Authentication and account recovery

Use Clerk for identity and the verified backend user record for application access. A timeout or a signed-in Clerk session without a resolved database account must not count as authenticated application access. Protected routes and dashboard layouts must use the same account-readiness state. Preserve existing server-side project and administrator authorization.

When an already signed-in user's account is unresolved or the Railway API is unavailable, show an explicit account-connection recovery state with retry and sign-out actions. Do not send the user repeatedly through Sign in and back to the dashboard. Retry missing-account responses within bounded limits, and do not reuse another Clerk identity's cached account. Preserve checkout-intent redirects and existing role, onboarding, and trial guards.

## Video upload and playback

Every uploaded video is checked using its actual primary video stream, not its extension, filename, resolution, or estimated bitrate. Detect H.264 versus H.265/HEVC. Preserve compatible H.264 without re-encoding. After successful upload, convert H.265/HEVC to an H.264 MP4 playback copy with browser-compatible pixel format, optional audio, and fast-start metadata. Preserve original dimensions and frame rate. Keep the untouched original file.

The Railway runtime must contain FFmpeg, FFprobe, and ExifTool through the active Railpack builder. These tools must be available in the final running image, not just during a build or in an unused Nixpacks declaration. Requeue only the specifically reported failed video after repairing the dependency.

Upload finalization must not wait for long video processing. Persist processing jobs/status in the existing media record. Use bounded Railway processing, restart recovery, clear failure states, and an explicit retry action. Do not automatically reprocess unrelated existing media.

Use the completed H.264 copy for playback and generate a thumbnail. Display codec-check/conversion status and refresh changed media without requiring a new upload. Keep original-download behavior.

## GPS and metadata preservation

Extract GPS, altitude, capture time, camera metadata, and supported DJI telemetry from the untouched original before conversion. Keep valid saved/manual GPS values. Preserve original telemetry alongside the original file and in MAPIT; embed the representative GPS location and capture timestamp in standard QuickTime fields in the playback MP4 when available. Absence of embedded GPS must remain explicit; do not invent coordinates. Do not promise that proprietary timed DJI tracks are reproduced in H.264 when only original-source retention is supported.

## Validation preference

Run tests only when Clay explicitly requests them. A deployment build is allowed as preparation for the requested change. Do not run unrelated test suites or suggested follow-up tasks.

## API process safety

Importing a media-repair module through a scoped API request must not launch its command-line workflow, repair unrelated projects, or terminate the API process. Command-line entry detection must remain safe after the Railway server is bundled. Preserve the scoped API repair action and explicitly invoked standalone CLI behavior.
