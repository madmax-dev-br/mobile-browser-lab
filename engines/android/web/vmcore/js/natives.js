// The natives core.wasm runs in C (vmcore/natives.h, natives.c), by method key: the linker (vmcore/js/linker.js) gives a method whose key is here this native id as its kind,
// and every other method without DEX code METHOD_UNBOUND (calling it stops the run with UNBOUND_NATIVE: the host boundary's). The ids are natives.h's enum, in the same order.
//
// Host virtuals: java.lang.Object and java.lang.String are classes without DEX code (the lab's hosts implement them), so the linker gives their records the vtable slots of the
// instance methods the JavaScript VM bridges for them (src/apk-runtime.js addBridge lists): a virtual call then resolves as it does there, to the C native when there is one
// and to an unbound method otherwise, and a DEX class that overrides hashCode/equals/toString takes the slot of Object's.
const STRING = 'Ljava/lang/String;', OBJECT = 'Ljava/lang/Object;';
export const ATOMIC_INTEGER = 'Ljava/util/concurrent/atomic/AtomicInteger;', ATOMIC_REFERENCE = 'Ljava/util/concurrent/atomic/AtomicReference;';
export const NATIVE_KEYS = [
  null,
  'Ljava/lang/Float;->floatToIntBits(F)I', 'Ljava/lang/Double;->doubleToLongBits(D)J', `${OBJECT}-><init>()V`,
  `${STRING}->length()I`, `${STRING}->isEmpty()Z`, `${STRING}->charAt(I)C`, `${STRING}->equals(Ljava/lang/Object;)Z`, `${STRING}->hashCode()I`, `${STRING}->compareTo(Ljava/lang/String;)I`,
  `${STRING}->compareTo(Ljava/lang/Object;)I`, `${STRING}->indexOf(I)I`, `${STRING}->substring(I)Ljava/lang/String;`, `${STRING}->substring(II)Ljava/lang/String;`,
  `${STRING}->concat(Ljava/lang/String;)Ljava/lang/String;`, `${STRING}->startsWith(Ljava/lang/String;)Z`, `${STRING}->endsWith(Ljava/lang/String;)Z`,
  `${OBJECT}->hashCode()I`, `${OBJECT}->equals(Ljava/lang/Object;)Z`, 'Ljava/lang/System;->arraycopy(Ljava/lang/Object;ILjava/lang/Object;II)V',
  'Ljava/lang/Math;->min(II)I', 'Ljava/lang/Math;->max(II)I', 'Ljava/lang/Math;->abs(I)I', 'Ljava/lang/Math;->min(JJ)J', 'Ljava/lang/Math;->max(JJ)J', 'Ljava/lang/Math;->abs(J)J',
  'Ljava/lang/Math;->min(FF)F', 'Ljava/lang/Math;->max(FF)F', 'Ljava/lang/Math;->abs(F)F', 'Ljava/lang/Math;->min(DD)D', 'Ljava/lang/Math;->max(DD)D', 'Ljava/lang/Math;->abs(D)D',
  'Ljava/lang/Integer;->bitCount(I)I', 'Ljava/lang/Integer;->rotateLeft(II)I', 'Ljava/lang/Integer;->rotateRight(II)I', 'Ljava/lang/Integer;->numberOfLeadingZeros(I)I',
  'Ljava/lang/Integer;->numberOfTrailingZeros(I)I',
  'Ljava/lang/Long;->bitCount(J)I', 'Ljava/lang/Long;->rotateLeft(JI)J', 'Ljava/lang/Long;->rotateRight(JI)J', 'Ljava/lang/Long;->numberOfLeadingZeros(J)I',
  'Ljava/lang/Long;->numberOfTrailingZeros(J)I',
  'Ljava/lang/Float;->floatToRawIntBits(F)I', 'Ljava/lang/Float;->intBitsToFloat(I)F', 'Ljava/lang/Double;->doubleToRawLongBits(D)J', 'Ljava/lang/Double;->longBitsToDouble(J)D',
  `${OBJECT}->getClass()Ljava/lang/Class;`,
  `${STRING}-><init>()V`, `${STRING}-><init>(Ljava/lang/String;)V`, `${STRING}-><init>([C)V`, `${STRING}-><init>([CII)V`,   // classes.h: they answer the new String
  // natives bound by the bridge the JavaScript VM selects (BRIDGE_NATIVES below), not by method key: no entry here
  null, null, null, null, null, null, null, null, null, null, null, null,
  `${OBJECT}->notify()V`, `${OBJECT}->notifyAll()V`, `${OBJECT}->wait()V`, `${OBJECT}->wait(J)V`, `${OBJECT}->wait(JI)V`,   // vmcore/threads.c
  // pure statics a Compose frame calls hundreds of times (each a host crossing before): the bridge chunk's answers
  'Ljava/lang/Float;->isNaN(F)Z', 'Ljava/lang/Float;->isInfinite(F)Z', 'Ljava/lang/Float;->isFinite(F)Z', 'Ljava/lang/Double;->isNaN(D)Z', 'Ljava/lang/Double;->isInfinite(D)Z',
  'Ljava/lang/Double;->isFinite(D)Z', 'Ljava/lang/Math;->round(F)I', 'Ljava/lang/Integer;->hashCode(I)I',
  // bound by bridge (BRIDGE_NATIVES): Thread.currentThread / Thread.getId over the thread identity of HostState, Class.isInstance / Class.getComponentType (classes.c)
  null, null, null, null,
  null,   // bound by bridge: AtomicReference.get over its reference payload
  'Ljava/lang/Float;->compare(FF)I', 'Ljava/lang/Double;->compare(DD)I',   // pure statics a Compose frame calls about 150 times
  // bound by bridge (BRIDGE_NATIVES): android.graphics.Paint's state in the record (vmcore/paint.h, PAINT_NATIVES below): slice 1, then slice 2
  null, null, null, null, null, null, null, null, null, null, null, null,
  ...new Array(34).fill(null),
  null, null, null, null,   // bound by bridge (BRIDGE_NATIVES, UPDATER_FIRST): AtomicReferenceFieldUpdater get, set (and lazySet), getAndSet, compareAndSet (and weakCompareAndSet) over the updater payload (atomics.c)
  ...new Array(20).fill(null),   // the same for AtomicIntegerFieldUpdater and AtomicLongFieldUpdater (UPDATER_OPERATIONS)
  ...new Array(5).fill(null),    // AtomicReferenceArray: length, get, set (lazySet), getAndSet, compareAndSet (weakCompareAndSet) over the array payload (ARRAY_FIRST)
  ...new Array(29).fill(null),   // AtomicInteger, AtomicLong, AtomicBoolean, AtomicReference over their payloads (ATOMICS_FIRST, ATOMIC_OPERATIONS)
  null,   // bound by bridge: Boolean.valueOf(boolean) over HostState.booleanBox (BOOLEAN_VALUE_OF)
  // java.lang methods a decoding loop calls once per token (vmcore/test/jdk-natives-bench.mjs)
  `${STRING}->indexOf(II)I`,
  null,   // bound by bridge: Enum.ordinal() over the ordinal payload (ENUM_ORDINAL)
  `${STRING}->equalsIgnoreCase(Ljava/lang/String;)Z`,   // what ASCII decides; the rest deferred to the bridge
  null,   // bound by bridge: Integer.doubleValue() over the box payload
  null,   // bound by bridge: Arrays.copyOf(Object[], int)
  ...new Array(8).fill(null),   // bound by bridge (BRIDGE_NATIVES): android.graphics.Canvas's matrix and save stack in the record (vmcore/canvas.h, CANVAS_NATIVES below)
  // Phase 1B high-volume natives: String, Math, boxed static hashCode, Class.isPrimitive, Enum.compareTo, Arrays.fill, Unsafe reference-array access
  `${STRING}->toString()Ljava/lang/String;`, `${STRING}->subSequence(II)Ljava/lang/CharSequence;`,
  'Ljava/lang/Math;->sqrt(D)D', 'Ljava/lang/Math;->ceil(D)D', 'Ljava/lang/Math;->floor(D)D', null,
  'Ljava/lang/Double;->hashCode(D)I', 'Ljava/lang/Long;->hashCode(J)I', 'Ljava/lang/Float;->hashCode(F)I',
  null, null,
  ...new Array(8).fill(null),
  'Ljdk/internal/misc/Unsafe;->getObject(Ljava/lang/Object;J)Ljava/lang/Object;',
  'Ljdk/internal/misc/Unsafe;->getObjectVolatile(Ljava/lang/Object;J)Ljava/lang/Object;',
  'Ljdk/internal/misc/Unsafe;->putObject(Ljava/lang/Object;JLjava/lang/Object;)V',
  'Ljdk/internal/misc/Unsafe;->putObjectVolatile(Ljava/lang/Object;JLjava/lang/Object;)V',
  'Ljdk/internal/misc/Unsafe;->compareAndSetObject(Ljava/lang/Object;JLjava/lang/Object;Ljava/lang/Object;)Z',
  'Ljava/lang/Math;->sin(D)D', 'Ljava/lang/Math;->cos(D)D',
  null,   // AccessibilityManager.isEnabled()Z
  null, null,   // AtomicInteger.<init>()V, <init>(I)V
  ...new Array(15).fill(null),   // StringBuilder
  // Phase 3C high-volume natives: Double/Float.parse, String.getChars/toUpperCase/toLowerCase/trim
  'Ljava/lang/Double;->parseDouble(Ljava/lang/String;)D',
  'Ljava/lang/Float;->parseFloat(Ljava/lang/String;)F',
  `${STRING}->getChars(II[CI)V`,
  `${STRING}->toUpperCase(Ljava/util/Locale;)Ljava/lang/String;`,
  `${STRING}->toLowerCase(Ljava/util/Locale;)Ljava/lang/String;`,
  null,   // bound by bridge: String.trim()
  'Ljava/lang/System;->getSecurityManager()Ljava/lang/SecurityManager;',
  'Ljava/lang/System;->identityHashCode(Ljava/lang/Object;)I',
  'Ljava/lang/Integer;->lowestOneBit(I)I',
  'Ljava/lang/Integer;->highestOneBit(I)I',
  'Ljava/lang/Long;->lowestOneBit(J)J',
  'Ljava/lang/Long;->highestOneBit(J)J',
  null,   // BRIDGE_NATIVES: System.nanoTime()J
  null,   // BRIDGE_NATIVES: SystemClock.uptimeMillis()J
  null,   // BRIDGE_NATIVES: Binder.clearCallingIdentity()J
  null,   // BRIDGE_NATIVES: Binder.restoreCallingIdentity(J)V
  null,   // Framework native: Trace.nativeGetEnabledTags()J
  null, null,   // BRIDGE_NATIVES: StringBuilder.append(CharSequence[, int, int])
  // Batch L1 high-volume natives
  null,   // BRIDGE_NATIVES: Enum.name() / Enum.toString()
  null, null, null,   // BRIDGE_NATIVES: ThreadLocal.get / set / remove
  null,   // BRIDGE_NATIVES: Class.getName()
  'Ljava/lang/Math;->round(D)J',
  null,   // BRIDGE_NATIVES: Character.isWhitespace(C/I)Z
  `${STRING}->indexOf(Ljava/lang/String;)I`,
  `${STRING}->indexOf(Ljava/lang/String;I)I`,
  null, null,   // BRIDGE_NATIVES: Box.<init>(prim)V (narrow, wide)
  'Ljdk/internal/misc/Unsafe;->compareAndSetInt(Ljava/lang/Object;JII)Z',
  'Ljdk/internal/misc/Unsafe;->compareAndSetLong(Ljava/lang/Object;JJJ)Z',
  'Ljdk/internal/misc/Unsafe;->getIntVolatile(Ljava/lang/Object;J)I',
  'Ljdk/internal/misc/Unsafe;->putIntVolatile(Ljava/lang/Object;JI)V',
  'Ljdk/internal/misc/Unsafe;->getLongVolatile(Ljava/lang/Object;J)J',
  'Ljdk/internal/misc/Unsafe;->putLongVolatile(Ljava/lang/Object;JJ)V',
  null,   // BRIDGE_NATIVES: System.currentTimeMillis()J
  // Batch L4-4 natives
  null,   // BRIDGE_NATIVES: Arrays.copyOf(prim[], int)
  `${STRING}->lastIndexOf(I)I`,
  `${STRING}->lastIndexOf(II)I`,
  'Ljava/lang/Integer;->signum(I)I',
  'Ljava/lang/Long;->signum(J)I',
  'Ljava/lang/Integer;->compare(II)I',
  'Ljava/lang/Long;->compare(JJ)I',
  null,   // BRIDGE_NATIVES: Integer.compareTo(Integer/Object)
  null,   // BRIDGE_NATIVES: Character.isSpaceChar(C/I)Z
  null,   // BRIDGE_NATIVES: Object.toString() (vtableOnly)
  // Wave 4 high-volume natives (all bound via BRIDGE_NATIVES): Random (9), String.valueOf/toString (4), Character.toTitleCase (1), Enum.<init> (1), Integer/Long.parse (4)
  ...new Array(19).fill(null),
  // Wave 10 String natives
  `${STRING}->toUpperCase()Ljava/lang/String;`,
  `${STRING}->toLowerCase()Ljava/lang/String;`,
  `${STRING}->contains(Ljava/lang/CharSequence;)Z`,
  // Wave 14 high-volume natives
  `${STRING}->codePointAt(I)I`,
  `${STRING}->toCharArray()[C`,
  null,   // BRIDGE_NATIVES: String.intern()
  null,   // BRIDGE_NATIVES: Character.charCount(I)I
  null,   // BRIDGE_NATIVES: Arrays.copyOf([Ljava/lang/Object;ILjava/lang/Class;)[Ljava/lang/Object;
  null,   // Framework native: VMRuntime.newUnpaddedArray(Ljava/lang/Class;I)Ljava/lang/Object;
  null,   // BRIDGE_NATIVES: Array.newInstance(Ljava/lang/Class;I)Ljava/lang/Object;
  // Wave 15: boxed String valueOf fast-paths
  null, null, null, null,
];
const BRIDGE_FIRST = NATIVE_KEYS.indexOf(`${STRING}-><init>([CII)V`) + 1;   // natives.h NATIVE_BOX_VALUE_OF_B
const IDENTITY_FIRST = NATIVE_KEYS.indexOf('Ljava/lang/Integer;->hashCode(I)I') + 1;   // natives.h NATIVE_THREAD_CURRENT
const PAINT_FIRST = NATIVE_KEYS.indexOf('Ljava/lang/Double;->compare(DD)I') + 1;   // natives.h NATIVE_PAINT_GET_NATIVE_INSTANCE
export const STRING_BUILDER = 'Ljava/lang/StringBuilder;';
export const STRING_BUFFER = 'Ljava/lang/StringBuffer;';
export const PAINT = 'Landroid/graphics/Paint;';
export const CANVAS = 'Landroid/graphics/Canvas;';
/**
 * The canvas natives (vmcore/canvas.h), in natives.h's order: the canvas hosts' methods (name + signature) they answer from the Canvas record. A DEX class below Canvas gets the
 * record's Class flag only when neither it nor a superclass declares one of these (vmcore/js/host-linking.js), and the natives answer only for receivers with the flag.
 */
export const CANVAS_NATIVES = ['translate(FF)V', 'scale(FF)V', 'save()I', 'restore()V', 'restoreToCount(I)V', 'getSaveCount()I', 'isHardwareAccelerated()Z', 'getNativeCanvasWrapper()J'];
export const ATOMIC_REFERENCE_ARRAY = 'Ljava/util/concurrent/atomic/AtomicReferenceArray;';
export const ATOMIC_LONG = 'Ljava/util/concurrent/atomic/AtomicLong;', ATOMIC_BOOLEAN = 'Ljava/util/concurrent/atomic/AtomicBoolean;';
export const ARFU = 'Ljava/util/concurrent/atomic/AtomicReferenceFieldUpdater;', AIFU = 'Ljava/util/concurrent/atomic/AtomicIntegerFieldUpdater;', ALFU = 'Ljava/util/concurrent/atomic/AtomicLongFieldUpdater;';
/** The field updater classes laid out with the updater payload, by their index in natives.h HostState.updaterClass (UPD_REFERENCE, UPD_INTEGER, UPD_LONG). */
export const UPDATER_CLASSES = new Map([[ARFU, 0], [AIFU, 1], [ALFU, 2]]);
/** The operations of the int and long updaters in natives.h order (NATIVE_AIFU_GET ..): their bridge names (one native answers both of a pair), the parameters after the target and the result, T being the value type. */
const UPDATER_OPERATIONS = [[['get'], '', 'T'], [['set', 'lazySet'], 'T', 'V'], [['getAndSet'], 'T', 'T'], [['compareAndSet', 'weakCompareAndSet'], 'TT', 'Z'], [['getAndIncrement'], '', 'T'],
  [['getAndDecrement'], '', 'T'], [['incrementAndGet'], '', 'T'], [['decrementAndGet'], '', 'T'], [['getAndAdd'], 'T', 'T'], [['addAndGet'], 'T', 'T']];
/**
 * The paint natives (vmcore/paint.h), in natives.h's order: the paint host's methods (name + signature) they answer from the Paint record. A DEX class below Paint gets the
 * record's Class flag only when neither it nor a superclass declares one of these (vmcore/js/host-linking.js), and the natives answer only for receivers with the flag.
 */
export const PAINT_NATIVES = ['getNativeInstance()J', 'setColor(I)V', 'getColor()I', 'getAlpha()I', 'setAlpha(I)V', 'getFlags()I', 'setFlags(I)V', 'isFilterBitmap()Z',
  'getStartHyphenEdit()I', 'getEndHyphenEdit()I', 'setStartHyphenEdit(I)V', 'setEndHyphenEdit(I)V',
  // slice 2: Paint.set, the references, the floats, the enums, hinting and the text flags (natives.h NATIVE_PAINT_SET ..)
  `set(${PAINT})V`, 'setShader(Landroid/graphics/Shader;)Landroid/graphics/Shader;', 'getShader()Landroid/graphics/Shader;',
  'setColorFilter(Landroid/graphics/ColorFilter;)Landroid/graphics/ColorFilter;', 'getColorFilter()Landroid/graphics/ColorFilter;', 'getXfermode()Landroid/graphics/Xfermode;',
  'getMaskFilter()Landroid/graphics/MaskFilter;', 'getTypeface()Landroid/graphics/Typeface;', 'getTextLocales()Landroid/os/LocaleList;',
  'getStrokeWidth()F', 'setStrokeWidth(F)V', 'getStrokeMiter()F', 'getTextSize()F', 'setTextSize(F)V', 'getTextScaleX()F', 'getTextSkewX()F', 'getLetterSpacing()F',
  'setLetterSpacing(F)V', 'getWordSpacing()F', 'getStyle()Landroid/graphics/Paint$Style;', 'setStyle(Landroid/graphics/Paint$Style;)V', 'getStrokeCap()Landroid/graphics/Paint$Cap;',
  'getStrokeJoin()Landroid/graphics/Paint$Join;', 'getTextAlign()Landroid/graphics/Paint$Align;', 'getHinting()I', 'setHinting(I)V', 'isElegantTextHeight()Z',
  'isAntiAlias()Z', 'setAntiAlias(Z)V', 'setDither(Z)V', 'isUnderlineText()Z', 'setUnderlineText(Z)V', 'isStrikeThruText()Z', 'setStrikeThruText(Z)V'];
const UPDATER_FIRST = PAINT_FIRST + PAINT_NATIVES.length;   // natives.h NATIVE_ARFU_GET
const ARRAY_FIRST = UPDATER_FIRST + 24;   // natives.h NATIVE_ARRA_LENGTH
const ATOMICS_FIRST = ARRAY_FIRST + 5;   // natives.h NATIVE_ATOMIC_INTEGER_SET

/**
 * The operations of AtomicInteger, AtomicLong, AtomicBoolean and AtomicReference after the ones that had natives (get and compareAndSet of AtomicInteger, get of AtomicReference), in
 * natives.h order: [owner, value type, [bridge names of one native], parameters, result]; T is the value type. `weakCompareAndSet` and `lazySet` are answered by compareAndSet's and set's.
 */
const ATOMIC_OPERATIONS = (() => {
  const numeric = (owner, type) => [[['getAndIncrement'], '', 'T'], [['getAndDecrement'], '', 'T'], [['incrementAndGet'], '', 'T'], [['decrementAndGet'], '', 'T'], [['getAndAdd'], 'T', 'T'], [['addAndGet'], 'T', 'T'],
    [['intValue'], '', 'I'], [['longValue'], '', 'J']].map(op => [owner, type, ...op]);
  const basic = (owner, type, names) => names.map(name => [owner, type, ...({ get: [['get'], '', 'T'], set: [['set', 'lazySet'], 'T', 'V'], getAndSet: [['getAndSet'], 'T', 'T'], cas: [['compareAndSet', 'weakCompareAndSet'], 'TT', 'Z'] })[name]]);
  return [...basic(ATOMIC_INTEGER, 'I', ['set', 'getAndSet']), ...numeric(ATOMIC_INTEGER, 'I'),
    ...basic(ATOMIC_LONG, 'J', ['get', 'set', 'getAndSet', 'cas']), ...numeric(ATOMIC_LONG, 'J'),
    ...basic(ATOMIC_BOOLEAN, 'Z', ['get', 'set', 'getAndSet', 'cas']),
    ...basic(ATOMIC_REFERENCE, 'Ljava/lang/Object;', ['set', 'getAndSet', 'cas'])];
})();
const BOOLEAN_VALUE_OF = ATOMICS_FIRST + ATOMIC_OPERATIONS.length;   // natives.h NATIVE_BOOLEAN_VALUE_OF
const ENUM_ORDINAL = NATIVE_KEYS.indexOf(`${STRING}->indexOf(II)I`) + 1;   // natives.h NATIVE_ENUM_ORDINAL
const CANVAS_FIRST = ENUM_ORDINAL + 4;   // natives.h NATIVE_CANVAS_TRANSLATE
const EXTRA_FIRST = CANVAS_FIRST + CANVAS_NATIVES.length;   // natives.h NATIVE_STRING_TO_STRING
const PHASE2_FIRST = EXTRA_FIRST + 24;   // natives.h NATIVE_MATH_SIN_D
const PHASE3_FIRST = NATIVE_KEYS.indexOf('Ljava/lang/System;->identityHashCode(Ljava/lang/Object;)I') + 1;
export const NATIVE_TRACE_GET_ENABLED_TAGS = PHASE3_FIRST + 8;
const L1_FIRST = NATIVE_TRACE_GET_ENABLED_TAGS + 3;
const L4_FIRST = L1_FIRST + 18;   // natives.h NATIVE_ENUM_NAME
const W4_FIRST = L4_FIRST + 10;   // natives.h NATIVE_RANDOM_INIT_SEED
const W14_FIRST = NATIVE_KEYS.indexOf(`${STRING}->toCharArray()[C`) + 1;   // natives.h NATIVE_STRING_INTERN
export const NATIVE_VMRUNTIME_NEW_UNPADDED_ARRAY = W14_FIRST + 3;
const W15_FIRST = W14_FIRST + 5;   // natives.h NATIVE_DOUBLE_VALUE_OF_STR
export const ENUM = 'Ljava/lang/Enum;', ENUM_ORDINAL_METHOD = 'ordinal()I';
export const RANDOM = 'Ljava/util/Random;';
export const THREAD_LOCAL = 'Ljava/lang/ThreadLocal;';
export const THREAD = 'Ljava/lang/Thread;', CURRENT_THREAD_KEY = `${THREAD}->currentThread()${THREAD}`, THREAD_GET_ID_KEY = `${THREAD}->getId()J`;
/** The java.lang box classes by kind (natives.h BOX_*: Z B S C I J F D). */
export const BOX_CLASSES = ['Ljava/lang/Boolean;', 'Ljava/lang/Byte;', 'Ljava/lang/Short;', 'Ljava/lang/Character;', 'Ljava/lang/Integer;', 'Ljava/lang/Long;', 'Ljava/lang/Float;', 'Ljava/lang/Double;'];
export const BOX_LETTERS = 'ZBSCIJFD';
/**
 * Natives bound through the host trampoline (vmcore/js/host-bridge.js): when the JavaScript VM's routing selects the bridge of key K for a call the core made through a host
 * record, and K is here, that record's kind becomes the native, so the next calls run in C with that bridge's semantics (natives.h). `anyReceiver`: the native answers for a
 * receiver of any class (Object.getClass); otherwise the record must serve receivers of one final class only (the box classes are final). Each entry is the bridge body it
 * reproduces (src/apk-runtime.js): boxPrimitive for valueOf, `obj.boxed` for xxxValue of the box's own kind, boxedHash, boxedEquals, classObject(typeOf(receiver)).
 */
export const BRIDGE_NATIVES = new Map([
  ...['B', 'S', 'C', 'I', 'J', 'F', 'D'].map((type, i) => [`${BOX_CLASSES[BOX_LETTERS.indexOf(type)]}->valueOf(${type})${BOX_CLASSES[BOX_LETTERS.indexOf(type)]}`, { id: BRIDGE_FIRST + i }]),
  ...[['Z', 'booleanValue'], ['B', 'byteValue'], ['S', 'shortValue'], ['C', 'charValue'], ['I', 'intValue'], ['J', 'longValue'], ['F', 'floatValue'], ['D', 'doubleValue']]
    .map(([type, name]) => [`${BOX_CLASSES[BOX_LETTERS.indexOf(type)]}->${name}()${type}`, { id: BRIDGE_FIRST + 7 }]),
  ...BOX_CLASSES.map(owner => [`${owner}->hashCode()I`, { id: BRIDGE_FIRST + 8 }]),
  ...BOX_CLASSES.map(owner => [`${owner}->equals(Ljava/lang/Object;)Z`, { id: BRIDGE_FIRST + 9 }]),
  [`${OBJECT}->getClass()Ljava/lang/Class;`, { id: NATIVE_KEYS.indexOf(`${OBJECT}->getClass()Ljava/lang/Class;`), anyReceiver: true }],   // NATIVE_OBJECT_GET_CLASS: the receiver's class's Class object, the one classObject(type) answers
  // DIRECT_BRIDGES' AtomicInteger.get and compareAndSet over `atomicValue`; the natives check the receiver's class themselves (a subclass defers to the bridge)
  [`${ATOMIC_INTEGER}->get()I`, { id: BRIDGE_FIRST + 10, anyReceiver: true }], [`${ATOMIC_INTEGER}->compareAndSet(II)Z`, { id: BRIDGE_FIRST + 11, anyReceiver: true }],
  // the thread identity the bridges last answered (natives.h HostState, filled and cleared by host-bridge.js); getId answers only for the current thread's own object
  [CURRENT_THREAD_KEY, { id: IDENTITY_FIRST }], [THREAD_GET_ID_KEY, { id: IDENTITY_FIRST + 1, anyReceiver: true }],
  // the Class bridges' isInstance and getComponentType over the receiver's Class record (java.lang.Class is final: every receiver is a Class object)
  ['Ljava/lang/Class;->isInstance(Ljava/lang/Object;)Z', { id: IDENTITY_FIRST + 2, anyReceiver: true }], ['Ljava/lang/Class;->getComponentType()Ljava/lang/Class;', { id: IDENTITY_FIRST + 3, anyReceiver: true }],
  // the atomics bridge's AtomicReference.get over `atomicValue`, a reference payload (host-linking.js); the native checks the receiver's class itself
  [`${ATOMIC_REFERENCE}->get()Ljava/lang/Object;`, { id: IDENTITY_FIRST + 4, anyReceiver: true }],
  // the field updaters' bridges (DIRECT_BRIDGES' get and compareAndSet, bridgeB's FieldUpdater branch) over the updater payload (host-linking.js, atomics.c); the natives check the receiver's class and the target themselves
  [`${ARFU}->get(Ljava/lang/Object;)Ljava/lang/Object;`, { id: UPDATER_FIRST, anyReceiver: true }],
  [`${ARFU}->set(Ljava/lang/Object;Ljava/lang/Object;)V`, { id: UPDATER_FIRST + 1, anyReceiver: true }], [`${ARFU}->lazySet(Ljava/lang/Object;Ljava/lang/Object;)V`, { id: UPDATER_FIRST + 1, anyReceiver: true }],
  [`${ARFU}->getAndSet(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;`, { id: UPDATER_FIRST + 2, anyReceiver: true }],
  [`${ARFU}->compareAndSet(Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;)Z`, { id: UPDATER_FIRST + 3, anyReceiver: true }],
  [`${ARFU}->weakCompareAndSet(Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;)Z`, { id: UPDATER_FIRST + 3, anyReceiver: true }],
  ...[[AIFU, 'I'], [ALFU, 'J']].flatMap(([owner, type], kind) => UPDATER_OPERATIONS.flatMap(([names, params, result], op) => names.map(name =>
    [`${owner}->${name}(Ljava/lang/Object;${params.replaceAll('T', type)})${result.replace('T', type)}`, { id: UPDATER_FIRST + 4 + 10 * kind + op, anyReceiver: true }]))),
  // AtomicReferenceArray over `atomicArray`, a reference payload (host-linking.js, atomics.c)
  [`${ATOMIC_REFERENCE_ARRAY}->length()I`, { id: ARRAY_FIRST, anyReceiver: true }], [`${ATOMIC_REFERENCE_ARRAY}->get(I)Ljava/lang/Object;`, { id: ARRAY_FIRST + 1, anyReceiver: true }],
  [`${ATOMIC_REFERENCE_ARRAY}->set(ILjava/lang/Object;)V`, { id: ARRAY_FIRST + 2, anyReceiver: true }], [`${ATOMIC_REFERENCE_ARRAY}->lazySet(ILjava/lang/Object;)V`, { id: ARRAY_FIRST + 2, anyReceiver: true }],
  [`${ATOMIC_REFERENCE_ARRAY}->getAndSet(ILjava/lang/Object;)Ljava/lang/Object;`, { id: ARRAY_FIRST + 3, anyReceiver: true }],
  [`${ATOMIC_REFERENCE_ARRAY}->compareAndSet(ILjava/lang/Object;Ljava/lang/Object;)Z`, { id: ARRAY_FIRST + 4, anyReceiver: true }],
  [`${ATOMIC_REFERENCE_ARRAY}->weakCompareAndSet(ILjava/lang/Object;Ljava/lang/Object;)Z`, { id: ARRAY_FIRST + 4, anyReceiver: true }],
  // AtomicInteger (weakCompareAndSet too), AtomicLong, AtomicBoolean and AtomicReference over their payloads: the natives check the receiver's class and state themselves (atomics.c)
  [`${ATOMIC_INTEGER}->weakCompareAndSet(II)Z`, { id: BRIDGE_FIRST + 11, anyReceiver: true }],
  ...ATOMIC_OPERATIONS.flatMap(([owner, type, names, params, result], id) => names.map(name => [`${owner}->${name}(${params.replaceAll('T', type)})${result.replace('T', type)}`, { id: ATOMICS_FIRST + id, anyReceiver: true }])),
  // Boolean.valueOf(boolean): the host's TRUE or FALSE record (host-bridge.js fills HostState.booleanBox when boxPrimitive('Z') answers it)
  ['Ljava/lang/Boolean;->valueOf(Z)Ljava/lang/Boolean;', { id: BOOLEAN_VALUE_OF }],
  // Enum's own ordinal bridge (`enumOrdinal`) over the ordinal payload every record below java.lang.Enum carries (host-linking.js); the native checks the receiver's class and
  // the payload's state itself. ordinal() is final: no class below Enum has another (one that declares it switches the native off, host-linking.js)
  [`${ENUM}->${ENUM_ORDINAL_METHOD}`, { id: ENUM_ORDINAL, anyReceiver: true }],
  // the Number conversions' bridge of Integer.doubleValue (src/system-services-host.js) over the box payload: a final box class's own record
  ['Ljava/lang/Integer;->doubleValue()D', { id: ENUM_ORDINAL + 2 }],
  // the bridge of Arrays.copyOf(Object[], int) (a static call: java.util.Arrays is in the boot DEX without this method)
  ['Ljava/util/Arrays;->copyOf([Ljava/lang/Object;I)[Ljava/lang/Object;', { id: ENUM_ORDINAL + 3 }],
  // the paint host's own bridges (src/paint-host.js) over the Paint record's payload; the natives check the receiver's class flag and the payload's state themselves (paint.h)
  // `superCalls`: also a super call's host-method record (TextPaint.set's super.set(Paint)): its target is Paint's own method whatever the receiver (paint.h)
  ...PAINT_NATIVES.map((method, i) => [`${PAINT}->${method}`, { id: PAINT_FIRST + i, anyReceiver: true, superCalls: true }]),
  // the canvas hosts' own bridges (src/vector-native.js, src/skia-canvas-host.js) over the Canvas record's payload; the natives check the receiver's class flag and the payload's
  // state themselves (canvas.h)
  ...CANVAS_NATIVES.map((method, i) => [`${CANVAS}->${method}`, { id: CANVAS_FIRST + i, anyReceiver: true, superCalls: true }]),
  ['Ljava/lang/Math;->floorMod(II)I', { id: EXTRA_FIRST + 5 }],
  ['Ljava/lang/Class;->isPrimitive()Z', { id: EXTRA_FIRST + 9, anyReceiver: true }],
  [`${ENUM}->compareTo(Ljava/lang/Enum;)I`, { id: EXTRA_FIRST + 10, anyReceiver: true }],
  [`${ENUM}->compareTo(Ljava/lang/Object;)I`, { id: EXTRA_FIRST + 10, anyReceiver: true }],
  ['Ljava/util/Arrays;->fill([Ljava/lang/Object;Ljava/lang/Object;)V', { id: EXTRA_FIRST + 11 }],
  ['Ljava/util/Arrays;->fill([Ljava/lang/Object;IILjava/lang/Object;)V', { id: EXTRA_FIRST + 12 }],
  ['Ljava/util/Arrays;->fill([JJ)V', { id: EXTRA_FIRST + 13 }],
  ['Ljava/util/Arrays;->fill([JIIJ)V', { id: EXTRA_FIRST + 14 }],
  ['Ljava/util/Arrays;->fill([II)V', { id: EXTRA_FIRST + 15 }],
  ['Ljava/util/Arrays;->fill([IIII)V', { id: EXTRA_FIRST + 16 }],
  ['Ljava/util/Arrays;->fill([BB)V', { id: EXTRA_FIRST + 17 }],
  ['Ljava/util/Arrays;->fill([BIIB)V', { id: EXTRA_FIRST + 18 }],
  ...['Lsun/misc/Unsafe;', 'Ljdk/internal/misc/Unsafe;'].flatMap(owner => [
    [`${owner}->getObject(Ljava/lang/Object;J)Ljava/lang/Object;`, { id: EXTRA_FIRST + 19, anyReceiver: true }],
    [`${owner}->getObjectVolatile(Ljava/lang/Object;J)Ljava/lang/Object;`, { id: EXTRA_FIRST + 20, anyReceiver: true }],
    [`${owner}->putObject(Ljava/lang/Object;JLjava/lang/Object;)V`, { id: EXTRA_FIRST + 21, anyReceiver: true }],
    [`${owner}->putObjectVolatile(Ljava/lang/Object;JLjava/lang/Object;)V`, { id: EXTRA_FIRST + 22, anyReceiver: true }],
    [`${owner}->putOrderedObject(Ljava/lang/Object;JLjava/lang/Object;)V`, { id: EXTRA_FIRST + 22, anyReceiver: true }],
    [`${owner}->compareAndSetObject(Ljava/lang/Object;JLjava/lang/Object;Ljava/lang/Object;)Z`, { id: EXTRA_FIRST + 23, anyReceiver: true }],
    [`${owner}->compareAndSwapObject(Ljava/lang/Object;JLjava/lang/Object;Ljava/lang/Object;)Z`, { id: EXTRA_FIRST + 23, anyReceiver: true }],
  ]),
  ['Landroid/view/accessibility/AccessibilityManager;->isEnabled()Z', { id: PHASE2_FIRST + 2, anyReceiver: true }],
  [`${ATOMIC_INTEGER}-><init>()V`, { id: PHASE2_FIRST + 3, anyReceiver: true, directCalls: true }],
  [`${ATOMIC_INTEGER}-><init>(I)V`, { id: PHASE2_FIRST + 4, anyReceiver: true, directCalls: true }],
  ...[STRING_BUILDER, STRING_BUFFER].flatMap(SB => [
    [`${SB}-><init>()V`, { id: PHASE2_FIRST + 5, anyReceiver: true, directCalls: true }],
    [`${SB}-><init>(I)V`, { id: PHASE2_FIRST + 6, anyReceiver: true, directCalls: true }],
    [`${SB}-><init>(Ljava/lang/String;)V`, { id: PHASE2_FIRST + 7, anyReceiver: true, directCalls: true }],
    [`${SB}->append(Ljava/lang/String;)${SB}`, { id: PHASE2_FIRST + 8, anyReceiver: true }],
    [`${SB}->append(C)${SB}`, { id: PHASE2_FIRST + 9, anyReceiver: true }],
    [`${SB}->append(I)${SB}`, { id: PHASE2_FIRST + 10, anyReceiver: true }],
    [`${SB}->append(J)${SB}`, { id: PHASE2_FIRST + 11, anyReceiver: true }],
    [`${SB}->append(Z)${SB}`, { id: PHASE2_FIRST + 12, anyReceiver: true }],
    [`${SB}->append(Ljava/lang/Object;)${SB}`, { id: PHASE2_FIRST + 13, anyReceiver: true }],
    [`${SB}->append([C)${SB}`, { id: PHASE2_FIRST + 14, anyReceiver: true }],
    [`${SB}->append([CII)${SB}`, { id: PHASE2_FIRST + 15, anyReceiver: true }],
    [`${SB}->toString()Ljava/lang/String;`, { id: PHASE2_FIRST + 16, anyReceiver: true }],
    [`${SB}->length()I`, { id: PHASE2_FIRST + 17, anyReceiver: true }],
    [`${SB}->charAt(I)C`, { id: PHASE2_FIRST + 18, anyReceiver: true }],
    [`${SB}->setLength(I)V`, { id: PHASE2_FIRST + 19, anyReceiver: true }],
    [`${SB}->append(Ljava/lang/CharSequence;)${SB}`, { id: NATIVE_TRACE_GET_ENABLED_TAGS + 1, anyReceiver: true }],
    [`${SB}->append(Ljava/lang/CharSequence;II)${SB}`, { id: NATIVE_TRACE_GET_ENABLED_TAGS + 2, anyReceiver: true }],
    [`${SB}->append(Ljava/lang/CharSequence;)Ljava/lang/Appendable;`, { id: NATIVE_TRACE_GET_ENABLED_TAGS + 1, anyReceiver: true }],
    [`${SB}->append(Ljava/lang/CharSequence;II)Ljava/lang/Appendable;`, { id: NATIVE_TRACE_GET_ENABLED_TAGS + 2, anyReceiver: true }],
    [`${SB}->append(C)Ljava/lang/Appendable;`, { id: PHASE2_FIRST + 9, anyReceiver: true }],
  ]),
  [`${STRING}->trim()Ljava/lang/String;`, { id: PHASE2_FIRST + 25, anyReceiver: true, stringReceiver: true }],
  ['Ljava/lang/Integer;->lowestOneBit(I)I', { id: PHASE3_FIRST }],
  ['Ljava/lang/Integer;->highestOneBit(I)I', { id: PHASE3_FIRST + 1 }],
  ['Ljava/lang/Long;->lowestOneBit(J)J', { id: PHASE3_FIRST + 2 }],
  ['Ljava/lang/Long;->highestOneBit(J)J', { id: PHASE3_FIRST + 3 }],
  ['Ljava/lang/System;->nanoTime()J', { id: PHASE3_FIRST + 4, clock: true }],
  ['Landroid/os/SystemClock;->uptimeNanos()J', { id: PHASE3_FIRST + 4, clock: true }],
  ['Landroid/os/SystemClock;->elapsedRealtimeNanos()J', { id: PHASE3_FIRST + 4, clock: true }],
  ['Landroid/os/SystemClock;->uptimeMillis()J', { id: PHASE3_FIRST + 5, clock: true }],
  ['Landroid/os/SystemClock;->elapsedRealtime()J', { id: PHASE3_FIRST + 5, clock: true }],
  ['Ljava/lang/System;->currentTimeMillis()J', { id: L1_FIRST + 17, clock: true }],
  ['Landroid/os/Binder;->clearCallingIdentity()J', { id: PHASE3_FIRST + 6 }],
  ['Landroid/os/Binder;->restoreCallingIdentity(J)V', { id: PHASE3_FIRST + 7 }],
  ['Landroid/os/Trace;->nativeGetEnabledTags()J', { id: NATIVE_TRACE_GET_ENABLED_TAGS }],
  // Batch L1: Object.equals/hashCode on host classes, Enum.name/toString, ThreadLocal, Class.getName, Character.isWhitespace, Box.<init>, Unsafe DEX fields
  [`${OBJECT}->equals(Ljava/lang/Object;)Z`, { id: NATIVE_KEYS.indexOf(`${OBJECT}->equals(Ljava/lang/Object;)Z`), anyReceiver: true, vtableOnly: true }],
  [`${OBJECT}->hashCode()I`, { id: NATIVE_KEYS.indexOf(`${OBJECT}->hashCode()I`), anyReceiver: true, vtableOnly: true }],
  [`${ENUM}->name()Ljava/lang/String;`, { id: L1_FIRST, anyReceiver: true }],
  [`${ENUM}->toString()Ljava/lang/String;`, { id: L1_FIRST, anyReceiver: true, vtableOnly: true, superCalls: true }],
  [`${THREAD_LOCAL}->get()Ljava/lang/Object;`, { id: L1_FIRST + 1, anyReceiver: true }],
  [`${THREAD_LOCAL}->set(Ljava/lang/Object;)V`, { id: L1_FIRST + 2, anyReceiver: true }],
  [`${THREAD_LOCAL}->remove()V`, { id: L1_FIRST + 3, anyReceiver: true }],
  ['Ljava/lang/Class;->getName()Ljava/lang/String;', { id: L1_FIRST + 4, anyReceiver: true }],
  ['Ljava/lang/Character;->isWhitespace(C)Z', { id: L1_FIRST + 6 }],
  ['Ljava/lang/Character;->isWhitespace(I)Z', { id: L1_FIRST + 6 }],
  ...['Z', 'B', 'S', 'C', 'I', 'F'].map(type => [`${BOX_CLASSES[BOX_LETTERS.indexOf(type)]}-><init>(${type})V`, { id: L1_FIRST + 9, anyReceiver: true, directCalls: true }]),
  ...['J', 'D'].map(type => [`${BOX_CLASSES[BOX_LETTERS.indexOf(type)]}-><init>(${type})V`, { id: L1_FIRST + 10, anyReceiver: true, directCalls: true }]),
  ...['Lsun/misc/Unsafe;', 'Ljdk/internal/misc/Unsafe;'].flatMap(owner => [
    [`${owner}->compareAndSetInt(Ljava/lang/Object;JII)Z`, { id: L1_FIRST + 11, anyReceiver: true }],
    [`${owner}->compareAndSwapInt(Ljava/lang/Object;JII)Z`, { id: L1_FIRST + 11, anyReceiver: true }],
    [`${owner}->compareAndSetLong(Ljava/lang/Object;JJJ)Z`, { id: L1_FIRST + 12, anyReceiver: true }],
    [`${owner}->compareAndSwapLong(Ljava/lang/Object;JJJ)Z`, { id: L1_FIRST + 12, anyReceiver: true }],
    [`${owner}->getIntVolatile(Ljava/lang/Object;J)I`, { id: L1_FIRST + 13, anyReceiver: true }],
    [`${owner}->putIntVolatile(Ljava/lang/Object;JI)V`, { id: L1_FIRST + 14, anyReceiver: true }],
    [`${owner}->putOrderedInt(Ljava/lang/Object;JI)V`, { id: L1_FIRST + 14, anyReceiver: true }],
    [`${owner}->getLongVolatile(Ljava/lang/Object;J)J`, { id: L1_FIRST + 15, anyReceiver: true }],
    [`${owner}->putLongVolatile(Ljava/lang/Object;JJ)V`, { id: L1_FIRST + 16, anyReceiver: true }],
    [`${owner}->putOrderedLong(Ljava/lang/Object;JJ)V`, { id: L1_FIRST + 16, anyReceiver: true }],
  ]),
  // Batch L4-4: primitive Arrays.copyOf, Integer.compareTo, Character.isSpaceChar, Object.toString
  ...['[Z', '[B', '[S', '[C', '[I', '[J', '[F', '[D'].map(t => [`Ljava/util/Arrays;->copyOf(${t}I)${t}`, { id: L4_FIRST }]),
  ['Ljava/lang/Integer;->compareTo(Ljava/lang/Integer;)I', { id: L4_FIRST + 7, anyReceiver: true }],
  ['Ljava/lang/Integer;->compareTo(Ljava/lang/Object;)I', { id: L4_FIRST + 7, anyReceiver: true }],
  ['Ljava/lang/Character;->isSpaceChar(C)Z', { id: L4_FIRST + 8 }],
  ['Ljava/lang/Character;->isSpaceChar(I)Z', { id: L4_FIRST + 8 }],
  [`${OBJECT}->toString()Ljava/lang/String;`, { id: L4_FIRST + 9, anyReceiver: true, vtableOnly: true }],
  // Wave 4 high-volume natives
  [`${RANDOM}-><init>(J)V`, { id: W4_FIRST, anyReceiver: true, directCalls: true }],
  [`${RANDOM}->setSeed(J)V`, { id: W4_FIRST + 1, anyReceiver: true }],
  [`${RANDOM}->next(I)I`, { id: W4_FIRST + 2, anyReceiver: true }],
  [`${RANDOM}->nextInt()I`, { id: W4_FIRST + 3, anyReceiver: true }],
  [`${RANDOM}->nextInt(I)I`, { id: W4_FIRST + 4, anyReceiver: true }],
  [`${RANDOM}->nextLong()J`, { id: W4_FIRST + 5, anyReceiver: true }],
  [`${RANDOM}->nextBoolean()Z`, { id: W4_FIRST + 6, anyReceiver: true }],
  [`${RANDOM}->nextFloat()F`, { id: W4_FIRST + 7, anyReceiver: true }],
  [`${RANDOM}->nextDouble()D`, { id: W4_FIRST + 8, anyReceiver: true }],
  [`${STRING}->valueOf(C)${STRING}`, { id: W4_FIRST + 9 }],
  [`${STRING}->valueOf(Z)${STRING}`, { id: W4_FIRST + 10 }],
  [`${STRING}->valueOf(I)${STRING}`, { id: W4_FIRST + 11 }],
  [`Ljava/lang/Integer;->toString(I)${STRING}`, { id: W4_FIRST + 11 }],
  [`${STRING}->valueOf(J)${STRING}`, { id: W4_FIRST + 12 }],
  [`Ljava/lang/Long;->toString(J)${STRING}`, { id: W4_FIRST + 12 }],
  ['Ljava/lang/Character;->toTitleCase(C)C', { id: W4_FIRST + 13 }],
  ['Ljava/lang/Character;->toTitleCase(I)I', { id: W4_FIRST + 13 }],
  [`${ENUM}-><init>(Ljava/lang/String;I)V`, { id: W4_FIRST + 14, anyReceiver: true, directCalls: true }],
  ['Ljava/lang/Integer;->parseInt(Ljava/lang/String;)I', { id: W4_FIRST + 15 }],
  ['Ljava/lang/Integer;->parseInt(Ljava/lang/String;I)I', { id: W4_FIRST + 16 }],
  ['Ljava/lang/Long;->parseLong(Ljava/lang/String;)J', { id: W4_FIRST + 17 }],
  ['Ljava/lang/Long;->parseLong(Ljava/lang/String;I)J', { id: W4_FIRST + 18 }],
  // Wave 14 high-volume natives
  [`${STRING}->intern()${STRING}`, { id: W14_FIRST, anyReceiver: true, stringReceiver: true }],
  ['Ljava/lang/Character;->charCount(I)I', { id: W14_FIRST + 1 }],
  ['Ljava/util/Arrays;->copyOf([Ljava/lang/Object;ILjava/lang/Class;)[Ljava/lang/Object;', { id: W14_FIRST + 2 }],
  ['Ldalvik/system/VMRuntime;->newUnpaddedArray(Ljava/lang/Class;I)Ljava/lang/Object;', { id: NATIVE_VMRUNTIME_NEW_UNPADDED_ARRAY }],
  ['Ljava/lang/reflect/Array;->newInstance(Ljava/lang/Class;I)Ljava/lang/Object;', { id: W14_FIRST + 4 }],
  // Wave 15: boxed String valueOf fast-paths
  ['Ljava/lang/Double;->valueOf(Ljava/lang/String;)Ljava/lang/Double;', { id: W15_FIRST }],
  ['Ljava/lang/Float;->valueOf(Ljava/lang/String;)Ljava/lang/Float;', { id: W15_FIRST + 1 }],
  ['Ljava/lang/Integer;->valueOf(Ljava/lang/String;)Ljava/lang/Integer;', { id: W15_FIRST + 2 }],
  ['Ljava/lang/Long;->valueOf(Ljava/lang/String;)Ljava/lang/Long;', { id: W15_FIRST + 3 }],
]);
/** The String constructors the core serves (the linker rewrites calls of them to INVOKE_STRING_INIT, classes.h). */
export const STRING_CONSTRUCTORS = new Set(NATIVE_KEYS.filter(key => key?.startsWith(`${STRING}-><init>`)));
/** Method key -> native id: every C native. */
export const CORE_NATIVES = new Map(NATIVE_KEYS.flatMap((key, id) => key ? [[key, id]] : []));
export const NATIVE_COUNT = NATIVE_KEYS.length;

/** Instance methods (name + signature) a host class's record gets vtable slots for, in this order after its superclass's. */
export const HOST_VIRTUALS = new Map([
  [OBJECT, ['getClass()Ljava/lang/Class;', 'hashCode()I', 'equals(Ljava/lang/Object;)Z', 'toString()Ljava/lang/String;', 'clone()Ljava/lang/Object;', 'finalize()V',
    'notify()V', 'notifyAll()V', 'wait()V', 'wait(J)V', 'wait(JI)V']],
  [STRING, ['length()I', 'isEmpty()Z', 'charAt(I)C', 'equals(Ljava/lang/Object;)Z', 'hashCode()I', 'toString()Ljava/lang/String;', 'compareTo(Ljava/lang/String;)I',
    'compareTo(Ljava/lang/Object;)I', 'indexOf(I)I', 'indexOf(II)I', 'indexOf(Ljava/lang/String;)I', 'indexOf(Ljava/lang/String;I)I', 'lastIndexOf(I)I', 'lastIndexOf(II)I',
    'lastIndexOf(Ljava/lang/String;)I', 'lastIndexOf(Ljava/lang/String;I)I', 'substring(I)Ljava/lang/String;', 'substring(II)Ljava/lang/String;',
    'subSequence(II)Ljava/lang/CharSequence;', 'concat(Ljava/lang/String;)Ljava/lang/String;', 'startsWith(Ljava/lang/String;)Z', 'startsWith(Ljava/lang/String;I)Z',
    'endsWith(Ljava/lang/String;)Z', 'trim()Ljava/lang/String;', 'contains(Ljava/lang/CharSequence;)Z', 'equalsIgnoreCase(Ljava/lang/String;)Z',
    'compareToIgnoreCase(Ljava/lang/String;)I', 'codePointAt(I)I', 'codePointBefore(I)I', 'codePointCount(II)I', 'offsetByCodePoints(II)I', 'intern()Ljava/lang/String;',
    'repeat(I)Ljava/lang/String;', 'isBlank()Z', 'contentEquals(Ljava/lang/CharSequence;)Z', 'toLowerCase()Ljava/lang/String;', 'toUpperCase()Ljava/lang/String;',
    'toLowerCase(Ljava/util/Locale;)Ljava/lang/String;', 'toUpperCase(Ljava/util/Locale;)Ljava/lang/String;', 'regionMatches(ILjava/lang/String;II)Z',
    'regionMatches(ZILjava/lang/String;II)Z', 'getBytes()[B', 'getBytes(Ljava/lang/String;)[B', 'getBytes(Ljava/nio/charset/Charset;)[B', 'getChars(II[CI)V', 'toCharArray()[C',
    'split(Ljava/lang/String;)[Ljava/lang/String;', 'split(Ljava/lang/String;I)[Ljava/lang/String;', 'replace(CC)Ljava/lang/String;',
    'replace(Ljava/lang/CharSequence;Ljava/lang/CharSequence;)Ljava/lang/String;']],
]);

/**
 * Interfaces without DEX code (APKRuntime.isInterfaceType): the methods the linker gives them as itable columns, in this order, so that invoke-interface on them selects the
 * receiver class's method as the JavaScript VM does (by name and signature). An interface not listed here has no methods in the core.
 */
export const HOST_INTERFACE_METHODS = new Map([
  ['Ljava/lang/Comparable;', ['compareTo(Ljava/lang/Object;)I']],
  ['Ljava/lang/Appendable;', ['append(Ljava/lang/CharSequence;)Ljava/lang/Appendable;', 'append(Ljava/lang/CharSequence;II)Ljava/lang/Appendable;', 'append(C)Ljava/lang/Appendable;']],
]);
