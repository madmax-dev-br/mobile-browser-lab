// OS objects (os_log_t, dispatch objects) are Objective-C objects on Darwin: classes OS_object (an NSObject subclass), OS_os_log, OS_dispatch_object,
// OS_dispatch_queue, ... (the hierarchy measured on macOS's libdispatch) and Swift and Objective-C code retains and releases them through objc_retain / swift_unknownObjectRetain. The lab's libSystem makes
// those classes in the process's real libobjc once it is initialized (objc_allocateClassPair / objc_registerClassPair), with retain/release methods of the
// lab's: a dispatch object is reference counted by libdispatch's rules (libsystem/dispatch.js, ctx.dispatchObjects: -release of its last reference frees it,
// -autorelease puts it in the current pool), the lab's other OS objects (os_log, workgroups, the global queues) are immortal; and gives every
// such object a raw isa pointing at its class. Objects made before libobjc is ready get their isa when it is. Without libobjc in the process the objects keep
// isa 0, and a retain through objc then fails as it would on a device without the runtime.
export function addOsObjects(lib, data, ctx) {
  const pending = [];   // [address, className]
  const classes = new Map();
  ctx.osObject = (p, address, className) => { ctx.dispatchObjects?.reused(address); const cls = classes.get(className); if (cls) p.memory.writePtr(address, cls); else pending.push([address, className]); return address; };
  const HIERARCHY = { OS_object: 'NSObject', OS_os_log: 'OS_object', OS_os_activity: 'OS_object', OS_dispatch_object: 'OS_object', OS_dispatch_queue: 'OS_dispatch_object', OS_dispatch_queue_serial_executor: 'OS_dispatch_queue', OS_dispatch_queue_serial: 'OS_dispatch_queue_serial_executor', OS_dispatch_queue_concurrent: 'OS_dispatch_queue', OS_dispatch_queue_main: 'OS_dispatch_queue_serial', OS_dispatch_queue_global: 'OS_dispatch_queue', OS_dispatch_source: 'OS_dispatch_object', OS_dispatch_group: 'OS_dispatch_object', OS_dispatch_semaphore: 'OS_dispatch_object', OS_dispatch_data: 'OS_dispatch_object', OS_dispatch_io: 'OS_dispatch_object', OS_dispatch_workloop: 'OS_dispatch_queue_serial_executor', OS_dispatch_queue_attr: 'OS_dispatch_object', OS_dispatch_data_empty: 'OS_dispatch_data', OS_os_workgroup: 'OS_object', OS_os_workgroup_interval: 'OS_os_workgroup', OS_os_workgroup_parallel: 'OS_os_workgroup', OS_nw_object: 'OS_object', OS_nw_path_monitor: 'OS_nw_object', OS_nw_path: 'OS_nw_object' };
  // the classes as data symbols (_OBJC_CLASS_$_OS_os_log, its metaclass, ...): code binds their address at load, before libobjc runs, so the lab reserves
  // the class and metaclass memory then and has objc lay the classes out in it (objc_initializeClassPair) when it is ready, as for a class an image defines
  const reserved = new Map();   // class name -> { cls, meta }
  const reserve = (p, name) => { let r = reserved.get(name); if (!r) { const cls = p.malloc(64), meta = p.malloc(64); p.memory.fill(cls, 0, 64); p.memory.fill(meta, 0, 64); r = { cls, meta }; reserved.set(name, r); } return r; };
  for (const name of Object.keys(HIERARCHY)) { data[`OBJC_CLASS_$_${name}`] = p => reserve(p, name).cls; data[`OBJC_METACLASS_$_${name}`] = p => reserve(p, name).meta; }
  (ctx.objcReady ??= []).push(p => {
    const dy = p.dyld, objc = dy.images.find(i => i.installName === '/usr/lib/libobjc.A.dylib'); if (!objc) return;
    const fn = name => { const a = dy.lookupIn(objc, name); if (a === null) throw new Error(`libobjc does not export ${name}`); return a; };
    const call = (name, args) => Number(p.call(fn(name), args));
    const str = s => p.allocString(s);
    const imp = (name, body) => p.hostEntry(`OS_object.${name}`, body);
    // a counted object (a dispatch object libsystem/dispatch.js made, live or freed) goes to its counts; any other is immortal
    const D = () => ctx.dispatchObjects, self = c => Number(c.x[0]), counted = c => D()?.counted(self(c));
    const methods = [['retain', '@16@0:8', (pp, c) => { if (counted(c)) D().retain(pp, self(c)); return c.x[0]; }],
      ['release', 'v16@0:8', (pp, c) => counted(c) ? D().release(pp, c, self(c)) : undefined],
      ['autorelease', '@16@0:8', (pp, c) => counted(c) && D().autorelease(pp, c, self(c)) ? undefined : c.x[0]],
      ['retainCount', 'Q16@0:8', (pp, c) => counted(c) ? BigInt(D().retainCount(self(c)) ?? 0) : 0xffffffffffffffffn],
      ['_tryRetain', 'B16@0:8', (pp, c) => counted(c) ? D().tryRetain(pp, self(c)) : 1], ['_isDeallocating', 'B16@0:8', (pp, c) => counted(c) && D().deallocating(self(c)) ? 1 : 0],
      ['allowsWeakReference', 'B16@0:8', (pp, c) => counted(c) ? (D().allowsWeak(self(c)) ? 1 : 0) : 1], ['retainWeakReference', 'B16@0:8', (pp, c) => counted(c) ? D().tryRetain(pp, self(c)) : 1]];
    const make = name => {
      if (classes.has(name)) return classes.get(name);
      let cls = call('_objc_lookUpClass', [str(name)]);
      if (!cls) {
        // dispatch data are NSData where Foundation is in the process: OS_dispatch_data's superclass is Foundation's _NSDispatchData (macOS: OS_dispatch_data <
        // _NSDispatchData < NSData < NSObject), which keeps them out of OS_object; they get OS_object's retain/release methods themselves
        const nsDispatchData = name === 'OS_dispatch_data' ? call('_objc_lookUpClass', [str('_NSDispatchData')]) : 0;
        const sup = nsDispatchData || (HIERARCHY[name] === 'NSObject' ? call('_objc_lookUpClass', [str('NSObject')]) : make(HIERARCHY[name]));
        const r = reserved.get(name);
        cls = r ? call('_objc_initializeClassPair', [sup, str(name), r.cls, r.meta]) : call('_objc_allocateClassPair', [sup, str(name), 0]);
        if (name === 'OS_object' || nsDispatchData) for (const [sel, types, body] of methods) call('_class_addMethod', [cls, call('_sel_registerName', [str(sel)]), imp(sel, body), str(types)]);
        call('_objc_registerClassPair', [cls]);
      }
      classes.set(name, cls); return cls;
    };
    for (const name of Object.keys(HIERARCHY)) make(name);
    for (const [address, className] of pending.splice(0)) p.memory.writePtr(address, classes.get(className));
  });
}
