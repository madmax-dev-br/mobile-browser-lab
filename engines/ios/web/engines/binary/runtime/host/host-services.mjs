// The embedder's services for the module (imports of `swiftui_host`, see
// OpenSwiftUICore/Util/WASIHostServices.swift): the app's key-value store (@AppStorage,
// @SceneStorage), URLs the app asks to open (Link, openURL: listed, never followed) and
// text input for the focused text field, and the app's localized strings.
//
// createHostServices({ storage, onOpenURL, textInput, strings, languages }):
//   storage    { getItem(key) -> string | null, setItem(key, value), removeItem(key) }; the
//              page passes a localStorage view scoped to the app (scopedLocalStorage), Node
//              tests an in-memory map (memoryStorage, the default).
//   onOpenURL  (url) -> boolean: whether the embedder handled it (default: list it and say
//              handled). Every URL is also kept in services.openedURLs.
//   textInput  { focus(id, rect, options, text), blur(id) }: where the focused field is (points)
//              and what it holds; the page puts a hidden DOM input there. Node tests use the
//              default, which records the calls in services.textInputCalls.
//   strings    the app's strings table (tools/xcstrings.mjs strings.json), or null: then a
//              localized key is its own text, as on iOS for a key no table has.
//   languages  the user's preferred languages, most preferred first (BCP 47); the app's
//              language is the first one its strings have (matching the language alone when
//              the region differs), else its source language. preferredLanguages(args)
//              reads them from the iOS launch argument `-AppleLanguages (pt-BR, ...)`.
// The module's answers to text input go back through the exports (swiftui-runtime.mjs
// textInput()).

export function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    entries: () => Object.fromEntries(map),
  };
}

// localStorage under a per-app prefix, so that two apps on the same page origin do not share
// keys.
export function scopedLocalStorage(appName, ls = globalThis.localStorage) {
  const prefix = `swiftui-app:${appName}:`;
  return {
    getItem: (k) => ls.getItem(prefix + k),
    setItem: (k, v) => ls.setItem(prefix + k, v),
    removeItem: (k) => ls.removeItem(prefix + k),
  };
}

export const KEYBOARD_TYPES = ['default', 'asciiCapable', 'numbersAndPunctuation', 'URL', 'numberPad', 'phonePad',
  'namePhonePad', 'emailAddress', 'decimalPad', 'twitter', 'webSearch', 'asciiCapableNumberPad'];
export const SUBMIT_LABELS = ['done', 'go', 'send', 'join', 'route', 'search', 'return', 'next', 'continue'];

export function decodeTextInputFlags(flags) {
  return {
    secure: (flags & 1) !== 0,
    submitLabel: SUBMIT_LABELS[(flags >> 4) & 0xf] ?? 'return',
    keyboardType: KEYBOARD_TYPES[(flags >> 8) & 0xff] ?? 'default',
    multiline: (flags & (1 << 16)) !== 0,
  };
}

// The languages of an iOS `-AppleLanguages (a, b)` launch argument, or null.
export function preferredLanguages(args) {
  const i = args.indexOf('-AppleLanguages');
  if (i < 0 || i + 1 >= args.length) return null;
  return args[i + 1].replace(/^\(|\)$/g, '').split(',').map((l) => l.trim().replace(/^"|"$/g, '')).filter(Boolean);
}

export function appLanguage(strings, languages) {
  if (!strings) return null;
  const have = new Set();
  for (const table of Object.values(strings.tables)) for (const entry of Object.values(table)) for (const l of Object.keys(entry)) have.add(l);
  for (const wanted of languages ?? []) {
    if (have.has(wanted)) return wanted;
    const base = wanted.split(/[-_]/)[0];
    const match = [...have].find((l) => l === base || l.split(/[-_]/)[0] === base);
    if (match) return match;
  }
  return strings.sourceLanguage ?? 'en';
}

export function createHostServices({ storage = memoryStorage(), onOpenURL, textInput, strings = null, languages = ['en'] } = {}) {
  const language = appLanguage(strings, languages);
  const services = {
    storage,
    strings,
    language, // the app's language (from `languages` and what its strings have)
    pluralRules: language ? new Intl.PluralRules(language) : null,
    openedURLs: [],
    textInputCalls: [],
    focusedField: null, // { id, rect, options, text } while a field has the focus
  };
  services.onOpenURL = onOpenURL ?? (() => true);
  services.textInput = textInput ?? {
    focus: (id, rect, options, text) => services.textInputCalls.push({ call: 'focus', id, rect, options, text }),
    blur: (id) => services.textInputCalls.push({ call: 'blur', id }),
  };
  return services;
}

export function hostServiceImports(services, getMemory) {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const str = (ptr, len) => decoder.decode(new Uint8Array(getMemory().buffer, ptr, len).slice());
  return {
    kv_get(keyPtr, keyLen, out, capacity) {
      const value = services.storage.getItem(str(keyPtr, keyLen));
      if (value === null || value === undefined) return -1;
      const bytes = encoder.encode(value);
      if (bytes.length <= capacity) new Uint8Array(getMemory().buffer, out, bytes.length).set(bytes);
      return bytes.length;
    },
    kv_set(keyPtr, keyLen, valuePtr, valueLen) {
      services.storage.setItem(str(keyPtr, keyLen), str(valuePtr, valueLen));
    },
    kv_remove(keyPtr, keyLen) {
      services.storage.removeItem(str(keyPtr, keyLen));
    },
    open_url(urlPtr, urlLen) {
      const url = str(urlPtr, urlLen);
      services.openedURLs.push(url);
      return services.onOpenURL(url) ? 1 : 0;
    },
    text_input_focus(id, x, y, w, h, flags, textPtr, textLen) {
      const field = { id, rect: { x, y, w, h }, options: decodeTextInputFlags(flags), text: str(textPtr, textLen) };
      services.focusedField = field;
      services.textInput.focus(field.id, field.rect, field.options, field.text);
    },
    // The localized text of `key` in `table` for the app's language: its byte length (the
    // bytes at `out` when it fits in `capacity`), or -1 when no table has the key. A plural
    // entry is chosen by the CLDR category (Intl.PluralRules) of `number`, the format's first
    // numeric argument (hasNumber 1), else its "other" form.
    localized_string(tablePtr, tableLen, keyPtr, keyLen, hasNumber, number, out, capacity) {
      const strings = services.strings;
      if (!strings) return -1;
      const entry = strings.tables[str(tablePtr, tableLen)]?.[str(keyPtr, keyLen)];
      const loc = entry?.[services.language] ?? entry?.[strings.sourceLanguage];
      if (!loc) return -1;
      let value = loc.value;
      if (loc.plural) {
        const category = hasNumber ? services.pluralRules.select(number) : 'other';
        value = loc.plural[category] ?? loc.plural.other ?? Object.values(loc.plural)[0];
      }
      const bytes = encoder.encode(value ?? '');
      if (bytes.length <= capacity) new Uint8Array(getMemory().buffer, out, bytes.length).set(bytes);
      return bytes.length;
    },
    text_input_blur(id) {
      if (services.focusedField?.id === id) services.focusedField = null;
      services.textInput.blur(id);
    },
  };
}
