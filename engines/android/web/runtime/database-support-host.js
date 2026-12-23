import { createHostRegistry } from './host-contract.js?v=c69b9d5d6e0e';
import { fieldOffset } from './unsafe-native.js?v=c69b9d5d6e0e';

// Platform contract for the hidden/internal framework APIs that android.database and android.database.sqlite (Android 13 sources, compiled into the
// framework DEX) call: dalvik.system.CloseGuard, dalvik.system.BlockGuard, android.os.FileUtils.setPermissions, android.os.StrictMode SQLite leak
// reporting, and the few android.os/app/provider lookups the SQLite classes perform. Each follows the libcore/framework behaviour for a process
// with no StrictMode policy, no ActivityManager service and no Settings provider (see the per-definition notes).
const OBJECT = 'Ljava/lang/Object;', STRING = 'Ljava/lang/String;', THROWABLE = 'Ljava/lang/Throwable;';
const FILE_UTILS = 'Landroid/os/FileUtils;';

export function createDatabaseSupportHost(platform) {
  const registry = createHostRegistry(), { def, type, staticField } = registry;
  const fs = () => platform.javaIo.fs();

  // dalvik.system.CloseGuard is the original libcore class in framework.dex (its reporter is StrictMode's once a VM policy is set).
  // dalvik.system.BlockGuard is the original libcore class in framework.dex (LAX_POLICY by default; StrictMode installs its own policy).

  // ---- android.os.FileUtils.setPermissions(path, mode, uid, gid): chmod over the virtual filesystem, returns an errno (0 = success).
  type(FILE_UTILS, OBJECT);
  def(FILE_UTILS, 'setPermissions', `(${STRING}III)I`, (r, _m, [path, mode]) => {
    const files = fs(), node = files.node(r.stringCharacters(path)); if (!node) return 2; // ENOENT
    if (files.isReadOnly(path)) return 1; // EPERM
    node.mode = mode & 0o7777; return 0;
  }, { static: true });

  // FileUtils.sync(FileOutputStream): fsync the stream's descriptor; false when the descriptor cannot be synced (the framework catches the IOException and answers false).
  def(FILE_UTILS, 'sync', '(Ljava/io/FileOutputStream;)Z', (r, _m, [stream]) => {
    if (stream === null) r.throwJava('Ljava/lang/NullPointerException;', null);
    const fd = r.dispatch({ owner: 'Ljava/io/FileOutputStream;', name: 'getFD', parameters: [], result: 'Ljava/io/FileDescriptor;', signature: '()Ljava/io/FileDescriptor;' }, [stream], 'virtual');
    try { r.dispatch({ owner: 'Ljava/io/FileDescriptor;', name: 'sync', parameters: [], result: 'V', signature: '()V' }, [fd], 'virtual'); return 1; }
    catch (error) { if (error?.constructor?.name === 'JavaException') return 0; throw error; }
  }, { static: true });
  // FileUtils.convertToModernFd(fd): MediaProvider's redirected (FUSE) descriptor for a legacy external-storage file; the virtual device has no MediaProvider redirection, so the answer is the documented "none" (null).
  def(FILE_UTILS, 'convertToModernFd', '(Ljava/io/FileDescriptor;)Landroid/os/ParcelFileDescriptor;', () => null, { static: true });
  for (const [name, value] of Object.entries({ S_IRWXU: 0o700, S_IRWXG: 0o70, S_IRWXO: 0o7, S_IRUSR: 0o400, S_IWUSR: 0o200, S_IXUSR: 0o100, S_IRGRP: 0o40, S_IWGRP: 0o20, S_IXGRP: 0o10, S_IROTH: 0o4, S_IWOTH: 0o2, S_IXOTH: 0o1 })) staticField(FILE_UTILS, name, 'I', () => value);

  // ---- android.app.ActivityManager.isLowRamDeviceStatic(): SystemProperties.getBoolean("ro.config.low_ram", false) on a device that does not set it.
  def('Landroid/app/ActivityManager;', 'isLowRamDeviceStatic', '()Z', () => 0, { static: true });

  // ---- android.os.StatFs: only the block size (statvfs f_frsize of the f2fs/ext4 /data partition: 4096) is modelled; capacity queries are not provided.
  const STATFS = 'Landroid/os/StatFs;';
  type(STATFS, OBJECT, [], { allocatable: true });
  def(STATFS, '<init>', `(${STRING})V`, (r, _m, [self, path]) => {
    const name = r.stringCharacters(path);
    if (!fs().stat(name)) r.throwJava('Ljava/lang/IllegalArgumentException;', `Invalid path: ${name}`);
    r.object(self).statFsPath = name;
  });
  def(STATFS, 'getBlockSize', '()I', () => 4096);
  def(STATFS, 'getBlockSizeLong', '()J', () => 4096n);

  // ---- java.util.Locale.Category / getDefault(Category) / extension accessors, for the original java.time sources (the Locale object itself is the platform's)
  const CATEGORY = 'Ljava/util/Locale$Category;', LOCALE = 'Ljava/util/Locale;';
  type(CATEGORY, 'Ljava/lang/Enum;', [], { allocatable: true });
  ['DISPLAY', 'FORMAT'].forEach((name, ordinal) => staticField(CATEGORY, name, CATEGORY, r => { const value = r.allocate(CATEGORY), o = r.object(value); o.enumName = name; o.enumOrdinal = ordinal; return value; }));
  def(LOCALE, 'getDefault', `(${CATEGORY})${LOCALE}`, (r, _m, [category]) => { r.object(category); return platform.locale(r, platform.device.locale); }, { static: true }); // one default for every category, as Locale.getDefault()
  def(LOCALE, 'hasExtensions', '()Z', () => 0);
  def(LOCALE, 'getUnicodeLocaleType', `(${STRING})${STRING}`, (r, _m, [, key]) => { r.stringCharacters(key); return null; });

  // ---- Resources.getSystem(): framework resources (the lab's framework table serves android.R / com.android.internal.R ids through the same Resources object)
  def('Landroid/content/res/Resources;', 'getSystem', '()Landroid/content/res/Resources;', r => platform.resourcesForContext(r, null), { static: true });

  // ---- sun.reflect.Reflection.getCallerClass() and Field.getOffset() for the original Unsafe/Bits/Buffer classes.
  // getCallerClass: the class of the method that called the caller-sensitive method (stack = [..., caller, caller-sensitive method]).
  // On the WebAssembly core the frames are the core's (APKRuntime.captureStack, innermost first: [caller-sensitive method, caller, ...]); the JavaScript VM keeps methodStack.
  def('Lsun/reflect/Reflection;', 'getCallerClass', '()Ljava/lang/Class;', r => { const caller = r.engine === 'wasm' && r.captureStack ? r.captureStack()[1] : r.methodStack.at(-2); return caller ? r.classObject(caller.owner) : null; }, { static: true });
  def('Ljava/lang/reflect/Field;', 'getOffset', '()I', (r, _m, [self]) => fieldOffset(r, r.object(self).member.field.key));

  // ---- android.app.ActivityThread: the process's single thread object exists before Application creation; getApplication() is mInitialApplication
  // (assigned after Application.attach(), so null until then).
  const THREAD = 'Landroid/app/ActivityThread;', APPLICATION = 'Landroid/app/Application;';
  type(THREAD, OBJECT, [], { allocatable: true });
  // Code the lab runs on behalf of another process (the launcher loading the installed app's label and icon, src/launcher-info.js) is not in the app's process: there
  // ActivityThread.currentActivityThread() is null, and framework code takes its own no-app branch (AdaptiveIconDrawable falls back to Resources.getSystem()).
  // android.app.Instrumentation: the process's instance is ActivityThread.mInstrumentation (src/hidden-members.js). The lab starts activities and calls their lifecycle itself, not
  // through Instrumentation: an app that installs its own subclass there is recorded once at the next activity launch (src/apk-runtime.js launchActivity).
  const INSTRUMENTATION = 'Landroid/app/Instrumentation;';
  type(INSTRUMENTATION, OBJECT, [], { allocatable: true }); def(INSTRUMENTATION, '<init>', '()V', () => {});
  platform.instrumentationReplaced = r => r.instrumentation && r.instrumentation.ref !== r.defaultInstrumentation?.ref ? r.typeOf(r.instrumentation) : null;
  def(THREAD, 'currentActivityThread', `()${THREAD}`, r => r.platform?.outsideAppProcess ? null : (r.activityThread ??= r.allocate(THREAD)), { static: true });
  // ActivityThread.H (the main Handler, ActivityThread.mH) and the MessageQueue object of a Looper: host types whose state lives in src/hidden-members.js
  type('Landroid/app/ActivityThread$H;', 'Landroid/os/Handler;', [], { allocatable: true }); type('Landroid/os/MessageQueue;', OBJECT, [], { allocatable: true });
  // FragmentManager.FragmentLifecycleCallbacks (deprecated android.app family): an abstract-in-spirit base class whose callbacks are empty; the platform calls them around fragment lifecycle steps.
  const CALLBACKS = 'Landroid/app/FragmentManager$FragmentLifecycleCallbacks;', FM = 'Landroid/app/FragmentManager;', FR = 'Landroid/app/Fragment;', CTX = 'Landroid/content/Context;', BUNDLE = 'Landroid/os/Bundle;', VIEW = 'Landroid/view/View;';
  type(CALLBACKS, OBJECT, [], { allocatable: true }); def(CALLBACKS, '<init>', '()V', () => {});
  for (const [name, extra] of [['onFragmentPreAttached', [CTX]], ['onFragmentAttached', [CTX]], ['onFragmentPreCreated', [BUNDLE]], ['onFragmentCreated', [BUNDLE]], ['onFragmentActivityCreated', [BUNDLE]], ['onFragmentViewCreated', [VIEW, BUNDLE]], ['onFragmentStarted', []], ['onFragmentResumed', []], ['onFragmentPaused', []], ['onFragmentStopped', []], ['onFragmentSaveInstanceState', [BUNDLE]], ['onFragmentViewDestroyed', []], ['onFragmentDestroyed', []], ['onFragmentDetached', []]]) def(CALLBACKS, name, `(${FM}${FR}${extra.join('')})V`, () => {});
  def(THREAD, 'getApplication', `()${APPLICATION}`, () => platform.applicationAttached ? platform.application : null);
  // getProcessName(): mBoundApplication.processName, set by handleBindApplication before the Application exists: android:process of <application> (":name" is private to the package), else the package
  def(THREAD, 'getProcessName', '()Ljava/lang/String;', () => { const process = platform.manifest?.application?.process; return process ? (process.startsWith(':') ? platform.packageName + process : process) : platform.packageName; });

  return registry;
}
