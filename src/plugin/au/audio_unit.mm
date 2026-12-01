#include "audio_unit.h"

#import <AudioToolbox/AudioUnitUtilities.h>
#import <AudioToolbox/MusicDevice.h>

#include <algorithm>
#include <cmath>
#include <limits>
#include <memory>
#include <utility>

namespace effetune::au {
using namespace Steinberg;
using namespace Steinberg::Vst;

namespace {
// A controller operation can publish several edits. Deliver them in order
// after the native state is committed and a host worker can query it.
class ControllerCall {
public:
  explicit ControllerCall(Unit &unit)
      : owner_(unit), lock_(unit.controllerMutex), outer_(current_) { current_ = this; }
  ~ControllerCall() { finish(); }

  void finish() {
    if (!lock_.owns_lock()) return;
    current_ = outer_;
    lock_.unlock();
    for (auto &notify : notifications_) {
      if (owner_.closing.load()) break;
      notify();
    }
  }

  template <typename F> static void notify(Unit &owner, F &&fn) {
    if (owner.closing.load()) return;
    if (current_ && &current_->owner_ == &owner)
      current_->notifications_.emplace_back(std::forward<F>(fn));
    else
      fn();
  }

private:
  Unit &owner_;
  std::unique_lock<std::mutex> lock_;
  ControllerCall *outer_;
  std::vector<std::function<void()>> notifications_;
  static inline thread_local ControllerCall *current_ = nullptr;
};
} // namespace

Unit::Unit(AudioUnit instance, bool isInstrument)
    : handle(instance), instrument(isInstrument),
      processor(owned(new EffeTuneProcessor(isInstrument, vst::HostAutomationTiming::immediate))) {
  output = {44100., kAudioFormatLinearPCM,
            static_cast<AudioFormatFlags>(kAudioFormatFlagsNativeFloatPacked) | kAudioFormatFlagIsNonInterleaved,
            sizeof(float), 1, sizeof(float), 2, 32, 0};
  input = output;
}

OSStatus Unit::open() {
  const auto weak = weak_from_this();
  auto message = [weak](std::string_view request) -> std::string {
    if (const auto owner = weak.lock()) {
      ControllerCall call(*owner);
      if (!owner->closing.load())
        return owner->processor->handleUiMessage(request, [&call] { call.finish(); });
    }
    return "null";
  };
  if (processor->initializeCore(nullptr, std::move(message)) != kResultOk)
    return kAudioUnitErr_FailedInitialization;
  coreInitialized = true;
  processor->setComponentHandler(this);
  syncValues();
  if ([NSThread isMainThread]) startEditorRuntime();
  // A host can synchronously wait for its instantiation worker on the main
  // thread. The main run loop starts WebKit as soon as the host releases it.
  controllerTimer = CFRunLoopTimerCreateWithHandler(nullptr, CFAbsoluteTimeGetCurrent(), 0.05, 0, 0,
      ^(CFRunLoopTimerRef) {
        if (const auto owner = weak.lock()) {
          if (owner->closing.load()) return;
          owner->startEditorRuntime();
          if (owner->reloadPending.exchange(false)) owner->processor->reloadEditor();
          ControllerCall call(*owner);
          if (owner->closing.load()) return;
          owner->serviceController();
          owner->processor->serviceControl();
          const auto tail = owner->processor->getTailSamples();
          if (std::exchange(owner->notifiedTailSamples, tail) != tail)
            owner->propertyChanged(kAudioUnitProperty_TailTime);
        }
      });
  if (!controllerTimer) {
    close();
    return memFullErr;
  }
  CFRunLoopAddTimer(CFRunLoopGetMain(), controllerTimer, kCFRunLoopCommonModes);
  return noErr;
}

void Unit::startEditorRuntime() {
  if (editorStarted.exchange(true)) return;
  processor->startEditorRuntime();
}

void Unit::close() {
  closing.store(true);
  if (controllerTimer) {
    CFRunLoopTimerInvalidate(controllerTimer);
    CFRelease(controllerTimer);
    controllerTimer = nullptr;
  }
}

Unit::~Unit() {
  // A WebKit callback retains its unit, including while a chooser pumps the
  // host loop. Disposing the AudioUnit can return immediately and the final
  // callback releases the native controller once it has finished using it.
  if (!coreInitialized) return;
  uninitialize();
  processor->setComponentHandler(nullptr);
  processor->terminate();
}

OSStatus Unit::initialize() {
  if (initialized.load()) return noErr;
  auto result = render.prepare(*processor, *processor, *processor, instrument,
                               input, output, maximumFrames);
  if (result == noErr) initialized.store(true);
  return result;
}
OSStatus Unit::uninitialize() {
  if (initialized.exchange(false)) render.unprepare();
  return noErr;
}
OSStatus Unit::setParameter(AudioUnitParameterID id, float value, UInt32 offset) {
  const auto i = parameterIndex(id);
  if (i == parameterCount) return kAudioUnitErr_InvalidParameter;
  if (!std::isfinite(value) || value < 0.f || value > 1.f) return kAudioUnitErr_InvalidPropertyValue;
  if (offset > static_cast<UInt32>(std::numeric_limits<Steinberg::int32>::max()))
    return kAudioUnitErr_InvalidParameter;
  if (processor->classifyHostInput(id) == EffeTuneProcessor::HostInputDisposition::suppress) return noErr;
  const auto generation = offset == 0 ? processor->hostInputGeneration(id) : 0u;
  auto result = render.setParameter(id, value, offset);
  if (result == noErr) {
    values[i].store(value);
    if (offset == 0) immediateWrites[i].store({value, generation});
    dirty[i].store(true);
    controllerPending.store(true);
  }
  return result;
}
void Unit::serviceController() {
  if (!controllerPending.exchange(false)) return;
  for (size_t i = 0; i < parameterCount; ++i) {
    if (!dirty[i].exchange(false)) continue;
    const auto immediate = immediateWrites[i].exchange({});
    processor->applyDeferredHostParameter(parameterId(i), values[i].load(),
        immediate.value >= 0.f ? std::optional{immediate.value} : std::nullopt, immediate.generation);
  }
}
void Unit::syncValues() {
  for (size_t i = 0; i < parameterCount; ++i) {
    values[i].store(static_cast<float>(processor->getParamNormalized(parameterId(i))));
  }
}
void Unit::propertyChanged(AudioUnitPropertyID property, AudioUnitScope scope, AudioUnitElement element) {
  ControllerCall::notify(*this, [this, property, scope, element] {
  std::vector<Listener> copy;
  {
    std::lock_guard guard(listenerMutex);
    copy = listeners;
  }
  for (const auto &listener : copy) {
    if (closing.load()) break;
    if (listener.property == property) listener.proc(listener.user, handle, property, scope, element);
  }
  });
}
tresult Unit::notifyEdit(AudioUnitParameterID id, AudioUnitEventType type) {
  ControllerCall::notify(*this, [this, id, type] {
    AudioUnitEvent event{};
    event.mEventType = type;
    event.mArgument.mParameter = {handle, id, kAudioUnitScope_Global, 0};
    AUEventListenerNotify(nullptr, nullptr, &event);
  });
  return kResultOk;
}
tresult PLUGIN_API Unit::beginEdit(ParamID id) { return notifyEdit(id, kAudioUnitEvent_BeginParameterChangeGesture); }
tresult PLUGIN_API Unit::endEdit(ParamID id) { return notifyEdit(id, kAudioUnitEvent_EndParameterChangeGesture); }
tresult PLUGIN_API Unit::performEdit(ParamID id, ParamValue value) {
  const auto index = parameterIndex(id);
  if (index == parameterCount) return kInvalidArgument;
  const auto current = static_cast<float>(value);
  const auto previous = values[index].exchange(current);
  if (id == vst::plugin::kBypassParameterId && (previous >= 0.5f) != (current >= 0.5f))
    propertyChanged(kAudioUnitProperty_BypassEffect);
  return notifyEdit(id, kAudioUnitEvent_ParameterValueChange);
}
tresult PLUGIN_API Unit::restartComponent(int32 flags) {
  if (flags & kLatencyChanged) propertyChanged(kAudioUnitProperty_Latency);
  if (flags & kParamTitlesChanged) propertyChanged(kAudioUnitProperty_ParameterList);
  if (flags & kParamValuesChanged) {
    syncValues();
    ControllerCall::notify(*this, [this] {
      const AudioUnitParameter all{handle, kAUParameterListener_AnyParameter, kAudioUnitScope_Global, 0};
      AUParameterListenerNotify(nullptr, nullptr, &all);
    });
  }
  return kResultOk;
}

OSStatus Unit::changeRenderListener(AURenderCallback callback, void *user, bool add) {
  if (!callback) return kAudio_ParamError;
  std::lock_guard guard(listenerMutex);
  RenderListener *unused = nullptr;
  for (auto &entry : renderListeners) {
    if (entry.proc.load() == callback && entry.user.load() == user) {
      if (!add) {
        ++entry.revision;
        entry.proc.store(nullptr);
        ++entry.revision;
      }
      return noErr;
    }
    if (!unused && !entry.proc.load()) unused = &entry;
  }
  if (!add) return noErr;
  if (!unused) return kAudioUnitErr_CannotDoInCurrentContext;
  ++unused->revision;
  unused->user.store(user);
  unused->proc.store(callback);
  ++unused->revision;
  return noErr;
}
OSStatus Unit::renderBlock(AudioUnitRenderActionFlags *flags, const AudioTimeStamp *time,
                           UInt32 bus, UInt32 frames, AudioBufferList *buffers) {
  if (!initialized.load()) return kAudioUnitErr_Uninitialized;
  if (!time || !buffers) return kAudio_ParamError;
  AudioUnitRenderActionFlags localFlags{};
  if (!flags) flags = &localFlags;
  std::array<AURenderCallbackStruct, 16> callbacks{};
  size_t count = 0;
  for (auto &entry : renderListeners) {
    const auto before = entry.revision.load();
    AURenderCallbackStruct callback{entry.proc.load(), entry.user.load()};
    if (callback.inputProc && !(before & 1) && before == entry.revision.load())
      callbacks[count++] = callback;
  }
  auto notify = [&](AudioUnitRenderActionFlags extra) {
    auto callbackFlags = *flags | extra;
    for (size_t i = 0; i < count; ++i)
      callbacks[i].inputProc(callbacks[i].inputProcRefCon, &callbackFlags, time, bus, frames, buffers);
  };
  notify(kAudioUnitRenderAction_PreRender);
  const auto result = render.render(flags, time, bus, frames, buffers);
  if (result != noErr) lastError.store(result);
  else if (frames) render.visitRampEnds([this](AudioUnitParameterID id, float value) {
    if (processor->classifyHostInput(id) != EffeTuneProcessor::HostInputDisposition::suppress)
      values[parameterIndex(id)].store(value);
  });
  notify(kAudioUnitRenderAction_PostRender | (result == noErr ? 0 : kAudioUnitRenderAction_PostRenderError));
  return result;
}

namespace {
struct Component {
  AudioComponentPlugInInterface api;
  OSType componentType;
  std::shared_ptr<Unit> unit;
};
Unit &unit(void *self) { return *static_cast<Component *>(self)->unit; }

template <typename F> OSStatus control(F &&call) noexcept {
  try { return call(); }
  catch (const std::bad_alloc &) { return memFullErr; }
  catch (...) { return kAudioUnitErr_FailedInitialization; }
}
OSStatus open(void *self, AudioComponentInstance handle) {
  auto *instance = static_cast<Component *>(self);
  const auto result = control([&]() -> OSStatus {
    instance->unit = std::make_shared<Unit>(handle, instance->componentType == kAudioUnitType_MusicDevice);
    instance->unit->componentType = instance->componentType;
    return instance->unit->open();
  });
  if (result != noErr) delete instance;
  return result;
}
OSStatus close(void *self) {
  auto *instance = static_cast<Component *>(self);
  return control([&]() -> OSStatus {
    std::unique_ptr<Component> owner(instance);
    if (owner->unit) owner->unit->close();
    return noErr;
  });
}
OSStatus initialize(void *self) { return control([&] { return unit(self).initialize(); }); }
OSStatus uninitialize(void *self) { return control([&] { return unit(self).uninitialize(); }); }
OSStatus getInfo(void *self, AudioUnitPropertyID id, AudioUnitScope scope, AudioUnitElement elem,
                 UInt32 *size, Boolean *writable) {
  UInt32 bytes = 0;
  bool canWrite = false;
  auto result = propertyInfo(unit(self), id, scope, elem, bytes, canWrite);
  if (size) *size = bytes;
  if (writable) *writable = canWrite;
  return result;
}
OSStatus getProperty(void *self, AudioUnitPropertyID id, AudioUnitScope scope, AudioUnitElement elem,
                     void *out, UInt32 *size) {
  if (!size) return kAudio_ParamError;
  UInt32 needed = 0;
  if (const auto result = getInfo(self, id, scope, elem, &needed, nullptr)) return result;
  if (out && *size < needed) return kAudioUnitErr_InvalidPropertyValue;
  *size = needed;
  if (!out || !needed) return noErr;
  return control([&] {
    const auto owner = static_cast<Component *>(self)->unit;
    auto &u = *owner;
    if (id == kAudioUnitProperty_ClassInfo || id == kAudioUnitProperty_ClassInfoFromDocument ||
        id == kAudioUnitProperty_PresentPreset ||
        id == kAudioUnitProperty_ParameterInfo || id == kAudioUnitProperty_ParameterStringFromValue ||
        id == kAudioUnitProperty_ParameterValueFromString) {
      ControllerCall call(u);
      return readProperty(u, id, scope, elem, out, needed);
    }
    return readProperty(u, id, scope, elem, out, needed);
  });
}
OSStatus setProperty(void *self, AudioUnitPropertyID id, AudioUnitScope scope, AudioUnitElement elem,
                     const void *data, UInt32 size) {
  UInt32 needed = 0;
  Boolean writable = false;
  if (const auto result = getInfo(self, id, scope, elem, &needed, &writable)) return result;
  if (!writable) return kAudioUnitErr_PropertyNotWritable;
  if (!data || (size != needed && id != kAudioUnitProperty_HostCallbacks &&
                !(id == kAudioUnitProperty_AudioChannelLayout && size >= needed))) return kAudioUnitErr_InvalidPropertyValue;
  return control([&] {
    const auto owner = static_cast<Component *>(self)->unit;
    auto &u = *owner;
    OSStatus result;
    if (id == kAudioUnitProperty_ClassInfo || id == kAudioUnitProperty_ClassInfoFromDocument ||
        id == kAudioUnitProperty_PresentPreset) {
      ControllerCall call(u);
      result = writeProperty(u, id, scope, elem, data, size);
    } else {
      result = writeProperty(u, id, scope, elem, data, size);
    }
    if (result == noErr) u.propertyChanged(id, scope, elem);
    return result;
  });
}
OSStatus getParameter(void *self, AudioUnitParameterID id, AudioUnitScope scope, AudioUnitElement elem,
                      AudioUnitParameterValue *value) {
  if (!value) return kAudio_ParamError;
  if (scope != kAudioUnitScope_Global) return kAudioUnitErr_InvalidScope;
  if (elem) return kAudioUnitErr_InvalidElement;
  const auto index = parameterIndex(id);
  if (index == parameterCount) return kAudioUnitErr_InvalidParameter;
  *value = unit(self).values[index].load();
  return noErr;
}
OSStatus setParameter(void *self, AudioUnitParameterID id, AudioUnitScope scope, AudioUnitElement elem,
                      AudioUnitParameterValue value, UInt32 offset) {
  if (scope != kAudioUnitScope_Global) return kAudioUnitErr_InvalidScope;
  if (elem) return kAudioUnitErr_InvalidElement;
  return unit(self).setParameter(id, value, offset);
}
OSStatus schedule(void *self, const AudioUnitParameterEvent *events, UInt32 count) {
  if (!events && count) return kAudio_ParamError;
  for (UInt32 i = 0; i < count; ++i) {
    const auto &e = events[i];
    if (e.eventType == kParameterEvent_Ramped) {
      const auto &r = e.eventValues.ramp;
      auto &u = unit(self);
      if (e.scope != kAudioUnitScope_Global) return kAudioUnitErr_InvalidScope;
      if (e.element) return kAudioUnitErr_InvalidElement;
      if (!parameterIndex(e.parameter) || parameterIndex(e.parameter) == parameterCount ||
          !r.durationInFrames || !(r.startValue >= 0 && r.startValue <= 1) ||
          !(r.endValue >= 0 && r.endValue <= 1)) return kAudioUnitErr_InvalidParameter;
      if (u.processor->classifyHostInput(e.parameter) != EffeTuneProcessor::HostInputDisposition::suppress &&
          !u.render.scheduleRamp(e.parameter, r.startBufferOffset, r.durationInFrames,
                                 r.startValue, r.endValue)) return kAudioUnitErr_CannotDoInCurrentContext;
      continue;
    }
    if (e.eventType != kParameterEvent_Immediate) return kAudioUnitErr_InvalidParameter;
    if (auto result = setParameter(self, e.parameter, e.scope, e.element, e.eventValues.immediate.value,
                                   e.eventValues.immediate.bufferOffset)) return result;
  }
  return noErr;
}
OSStatus addPropertyListener(void *self, AudioUnitPropertyID id, AudioUnitPropertyListenerProc fn, void *user) {
  if (!fn) return kAudio_ParamError;
  return control([&]() -> OSStatus {
    auto &u = unit(self);
    std::lock_guard guard(u.listenerMutex);
    u.listeners.push_back({id, fn, user});
    return noErr;
  });
}
OSStatus removeListener(void *self, AudioUnitPropertyID id, AudioUnitPropertyListenerProc fn, void *user,
                        bool matchUser) {
  auto &u = unit(self);
  std::lock_guard guard(u.listenerMutex);
  std::erase_if(u.listeners, [&](const Listener &entry) {
    return entry.property == id && entry.proc == fn && (!matchUser || entry.user == user);
  });
  return noErr;
}
OSStatus removePropertyListener(void *s, AudioUnitPropertyID id, AudioUnitPropertyListenerProc fn) {
  return removeListener(s, id, fn, nullptr, false);
}
OSStatus removePropertyListenerWithUser(void *s, AudioUnitPropertyID id, AudioUnitPropertyListenerProc fn, void *user) {
  return removeListener(s, id, fn, user, true);
}
OSStatus addRenderNotify(void *s, AURenderCallback fn, void *user) { return unit(s).changeRenderListener(fn, user, true); }
OSStatus removeRenderNotify(void *s, AURenderCallback fn, void *user) { return unit(s).changeRenderListener(fn, user, false); }
OSStatus render(void *s, AudioUnitRenderActionFlags *flags, const AudioTimeStamp *time, UInt32 bus,
                UInt32 frames, AudioBufferList *buffers) {
  return unit(s).renderBlock(flags, time, bus, frames, buffers);
}
OSStatus reset(void *s, AudioUnitScope scope, AudioUnitElement elem) {
  if (elem != 0) return kAudioUnitErr_InvalidElement;
  if (scope != kAudioUnitScope_Global && scope != kAudioUnitScope_Input && scope != kAudioUnitScope_Output)
    return kAudioUnitErr_InvalidScope;
  return control([&] { return unit(s).render.reset(); });
}
OSStatus midi(void *s, UInt32 status, UInt32 d1, UInt32 d2, UInt32 offset) {
  return unit(s).render.midi(status, d1, d2, offset);
}
OSStatus sysex(void *s, const UInt8 *bytes, UInt32 count) { return unit(s).render.sysex(bytes, count); }

OSStatus startNote(void *self, MusicDeviceInstrumentID, MusicDeviceGroupID channel,
                   NoteInstanceID *outId, UInt32 offset, const MusicDeviceNoteParams *params) {
  if (!params || params->argCount < 2 || channel >= 16 || !std::isfinite(params->mPitch) ||
      params->mPitch < 0 || params->mPitch > 127 || !std::isfinite(params->mVelocity) ||
      params->mVelocity < 0 || params->mVelocity > 127) return kAudioUnitErr_InvalidParameter;
  auto &u = unit(self);
  const auto pitch = static_cast<UInt32>(std::lround(params->mPitch));
  const auto noteId = ((u.nextNoteId.fetch_add(1) & 0x00ffffffu) << 7) | pitch;
  const auto result = u.render.note(true, channel, pitch, params->mVelocity / 127.f, offset, noteId);
  if (result == noErr && outId) *outId = noteId;
  return result;
}
OSStatus stopNote(void *self, MusicDeviceGroupID channel, NoteInstanceID noteId, UInt32 offset) {
  if (channel >= 16) return kAudioUnitErr_InvalidParameter;
  return unit(self).render.note(false, channel, noteId & 127u, 0, offset, noteId);
}

AudioComponentMethod lookup(SInt16 selector) {
  switch (selector) {
#define AU_METHOD(sel, method) case sel: return reinterpret_cast<AudioComponentMethod>(method)
    AU_METHOD(kAudioUnitInitializeSelect, initialize);
    AU_METHOD(kAudioUnitUninitializeSelect, uninitialize);
    AU_METHOD(kAudioUnitGetPropertyInfoSelect, getInfo);
    AU_METHOD(kAudioUnitGetPropertySelect, getProperty);
    AU_METHOD(kAudioUnitSetPropertySelect, setProperty);
    AU_METHOD(kAudioUnitAddPropertyListenerSelect, addPropertyListener);
    AU_METHOD(kAudioUnitRemovePropertyListenerSelect, removePropertyListener);
    AU_METHOD(kAudioUnitRemovePropertyListenerWithUserDataSelect, removePropertyListenerWithUser);
    AU_METHOD(kAudioUnitAddRenderNotifySelect, addRenderNotify);
    AU_METHOD(kAudioUnitRemoveRenderNotifySelect, removeRenderNotify);
    AU_METHOD(kAudioUnitGetParameterSelect, getParameter);
    AU_METHOD(kAudioUnitSetParameterSelect, setParameter);
    AU_METHOD(kAudioUnitScheduleParametersSelect, schedule);
    AU_METHOD(kAudioUnitRenderSelect, render);
    AU_METHOD(kAudioUnitResetSelect, reset);
#undef AU_METHOD
    default: return nullptr;
  }
}
AudioComponentMethod midiLookup(SInt16 selector) {
  if (selector == kMusicDeviceMIDIEventSelect) return reinterpret_cast<AudioComponentMethod>(midi);
  if (selector == kMusicDeviceSysExSelect) return reinterpret_cast<AudioComponentMethod>(sysex);
  return lookup(selector);
}
AudioComponentMethod instrumentLookup(SInt16 selector) {
  if (selector == kMusicDeviceStartNoteSelect) return reinterpret_cast<AudioComponentMethod>(startNote);
  if (selector == kMusicDeviceStopNoteSelect) return reinterpret_cast<AudioComponentMethod>(stopNote);
  return midiLookup(selector);
}
} // namespace
} // namespace effetune::au

extern "C" __attribute__((visibility("default"))) void *MixwrightAUFactory(const AudioComponentDescription *desc) {
  using namespace effetune::au;
  if (!desc || desc->componentManufacturer != manufacturer) return nullptr;
  const bool instrument = desc->componentType == kAudioUnitType_MusicDevice && desc->componentSubType == instrumentSubtype;
  const bool musicEffect = desc->componentType == kAudioUnitType_MusicEffect;
  const bool effect = (desc->componentType == kAudioUnitType_Effect || musicEffect) &&
                      desc->componentSubType == effectSubtype;
  if (!effect && !instrument) return nullptr;
  return new (std::nothrow) effetune::au::Component{
      {effetune::au::open, effetune::au::close, instrument ? instrumentLookup : musicEffect ? midiLookup : lookup, nullptr}, desc->componentType, nullptr};
}
