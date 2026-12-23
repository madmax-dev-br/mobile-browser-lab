// Re-exports the browser-side Android static adapter so importing from either
// `/engines/android/web-adapter.mjs` (when engines/android/web/ is mounted at /engines/android/)
// or `./engines/android/web-adapter.mjs` (repo root) works identically.
export { platform, capabilities, mountAndroidWeb } from './web/web-adapter.mjs';
