#pragma once

// The single-component header must precede the other VST declarations.
#include "plugin/plugin_processor.h"
#include "cocoa_view.h"
#include "render_engine.h"

#import <AudioToolbox/AudioToolbox.h>
#import <Foundation/Foundation.h>
#include "pluginterfaces/base/funknownimpl.h"

#include <array>
#include <atomic>
#include <mutex>
#include <vector>

namespace effetune::au {

using vst::plugin::EffeTuneProcessor;
inline constexpr UInt32 manufacturer = 'Frve';
inline constexpr UInt32 effectSubtype = 'Mxwr';
inline constexpr UInt32 instrumentSubtype = 'Mxwi';
inline constexpr size_t parameterCount = vst::kAutomationSlotCount + 1;
inline constexpr size_t parameterIndex(AudioUnitParameterID id) {
  if (id == vst::plugin::kBypassParameterId) return 0;
  if (id >= vst::plugin::kFirstAutomationParameterId && id <= vst::plugin::kLastAutomationParameterId)
    return 1 + id - vst::plugin::kFirstAutomationParameterId;
  return parameterCount;
}
inline constexpr AudioUnitParameterID parameterId(size_t i) {
  return i == 0 ? vst::plugin::kBypassParameterId : vst::plugin::automationParameterId(static_cast<UInt32>(i - 1));
}

struct Listener {
  AudioUnitPropertyID property;
  AudioUnitPropertyListenerProc proc;
  void *user;
};

struct RenderListener {
  std::atomic<unsigned> revision{};
  std::atomic<AURenderCallback> proc{};
  std::atomic<void *> user{};
};

struct Unit final : Steinberg::U::ImplementsNonDestroyable<
                        Steinberg::U::Directly<Steinberg::Vst::IComponentHandler>>,
                    std::enable_shared_from_this<Unit> {
  Unit(AudioUnit handle, bool instrument);
  ~Unit();
  OSStatus open();
  void close();
  OSStatus initialize();
  OSStatus uninitialize();
  OSStatus setParameter(AudioUnitParameterID id, float value, UInt32 offset);
  void serviceController();
  void startEditorRuntime();
  void syncValues();
  void propertyChanged(AudioUnitPropertyID property, AudioUnitScope scope = kAudioUnitScope_Global,
                       AudioUnitElement element = 0);
  OSStatus changeRenderListener(AURenderCallback callback, void *user, bool add);
  OSStatus renderBlock(AudioUnitRenderActionFlags *flags, const AudioTimeStamp *time, UInt32 bus,
                       UInt32 frames, AudioBufferList *buffers);

  Steinberg::tresult PLUGIN_API beginEdit(Steinberg::Vst::ParamID id) override;
  Steinberg::tresult PLUGIN_API performEdit(Steinberg::Vst::ParamID id, Steinberg::Vst::ParamValue value) override;
  Steinberg::tresult PLUGIN_API endEdit(Steinberg::Vst::ParamID id) override;
  Steinberg::tresult PLUGIN_API restartComponent(Steinberg::int32 flags) override;
  Steinberg::tresult notifyEdit(AudioUnitParameterID id, AudioUnitEventType type);

  AudioUnit handle;
  bool instrument;
  OSType componentType;
  Steinberg::IPtr<EffeTuneProcessor> processor;
  RenderEngine render;
  AudioStreamBasicDescription input{}, output{};
  UInt32 maximumFrames = 4096;
  std::atomic<bool> initialized{};
  std::atomic<OSStatus> lastError{};
  std::atomic<UInt32> nextNoteId{};
  // Only offset-zero changes can become stopped controller writes. Publish
  // their value and the authority at submission in one lock-free operation.
  struct ImmediateWrite {
    float value = -1.f;
    std::uint32_t generation = 0;
  };
  static_assert(std::atomic<ImmediateWrite>::is_always_lock_free);
  std::array<std::atomic<ImmediateWrite>, parameterCount> immediateWrites{};
  std::array<std::atomic<float>, parameterCount> values{};
  std::array<std::atomic<bool>, parameterCount> dirty{};
  std::atomic<bool> controllerPending{};
  std::mutex listenerMutex;
  std::vector<Listener> listeners;
  std::array<RenderListener, 16> renderListeners{};
  // Serializes the native controller bank, never rendering, UI or host calls.
  std::mutex controllerMutex;
  CFRunLoopTimerRef controllerTimer = nullptr;
  bool coreInitialized = false;
  UInt32 notifiedTailSamples = 0;
  std::atomic<bool> editorStarted{};
  std::atomic<bool> reloadPending{};
  std::atomic<bool> closing{};
  NSString *presetName = @"Untitled";
};

OSStatus propertyInfo(Unit &, AudioUnitPropertyID, AudioUnitScope, AudioUnitElement, UInt32 &, bool &);
OSStatus readProperty(Unit &, AudioUnitPropertyID, AudioUnitScope, AudioUnitElement, void *, UInt32);
OSStatus writeProperty(Unit &, AudioUnitPropertyID, AudioUnitScope, AudioUnitElement, const void *, UInt32);

} // namespace effetune::au
