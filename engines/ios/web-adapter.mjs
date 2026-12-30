// Re-exports the self-contained browser static iOS engine adapter from ./web/web-adapter.mjs.
// Mounting engines/ios/web/ at /engines/ios/ serves /engines/ios/web-adapter.mjs directly.
export { mountIosWeb, capabilities, analyzeIpaCompatibility, formatIpaCompatReport } from './web/web-adapter.mjs';
