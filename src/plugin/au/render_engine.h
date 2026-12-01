#pragma once

#include "render_events.h"

#include <AudioToolbox/AudioToolbox.h>

#include "pluginterfaces/vst/ivstaudioprocessor.h"
#include "pluginterfaces/vst/ivstcomponent.h"
#include "pluginterfaces/vst/ivsteditcontroller.h"
#include "pluginterfaces/vst/ivstmidicontrollers.h"
#include "pluginterfaces/vst/ivstprocesscontext.h"

#include <array>
#include <mutex>
#include <vector>

namespace effetune::au {

class RenderEngine {
public:
  static constexpr UInt32 kMaxChannels = 8;

  static bool supportsFormat(const AudioStreamBasicDescription &format) noexcept;

  OSStatus prepare(Steinberg::Vst::IAudioProcessor &processor, Steinberg::Vst::IComponent &component,
                   Steinberg::Vst::IEditController &controller, bool instrument,
                   const AudioStreamBasicDescription &input, const AudioStreamBasicDescription &output,
                   UInt32 maximumFrames);
  void setOffline(bool offline) noexcept { mode_.store(offline ? Steinberg::Vst::kOffline : Steinberg::Vst::kRealtime); }
  bool offline() const noexcept { return mode_.load() == Steinberg::Vst::kOffline; }
  void unprepare();
  OSStatus render(AudioUnitRenderActionFlags *flags, const AudioTimeStamp *timestamp,
                  UInt32 bus, UInt32 frames, AudioBufferList *output) noexcept;
  OSStatus setParameter(AudioUnitParameterID id, float value, UInt32 offset) noexcept;
  bool scheduleRamp(AudioUnitParameterID id, SInt32 start, UInt32 duration, float from, float to) noexcept {
    return parameters_.addChange(id, from, start, duration, to);
  }
  template<class F> void visitRampEnds(F update) const noexcept { parameters_.visitRampEnds(update); }
  void discardPendingParameters() noexcept;
  OSStatus note(bool on, UInt32 channel, UInt32 pitch, float velocity, UInt32 offset,
                Steinberg::int32 noteId) noexcept;
  OSStatus midi(UInt32 status, UInt32 data1, UInt32 data2, UInt32 offset) noexcept;
  OSStatus sysex(const UInt8 *bytes, UInt32 length) noexcept;
  OSStatus reset();

  void setInputCallback(const AURenderCallbackStruct &value);
  void setConnection(const AudioUnitConnection &value);
  void setHostCallbacks(const HostCallbackInfo &value);
  AURenderCallbackStruct inputCallback();
  AudioUnitConnection connection();
  HostCallbackInfo hostCallbacks();

private:
  static constexpr unsigned kMidiControllers = Steinberg::Vst::kCtrlProgramChange + 1u;

  struct InputBufferList {
    UInt32 mNumberBuffers = 0;
    AudioBuffer mBuffers[kMaxChannels]{};
  };

  struct Callbacks {
    AURenderCallbackStruct input{};
    AudioUnitConnection connection{};
    HostCallbackInfo host{};
  };

  OSStatus pullInput(AudioUnitRenderActionFlags flags, const AudioTimeStamp *timestamp,
                     UInt32 frames, Steinberg::Vst::AudioBusBuffers &input,
                     const Callbacks &callbacks) noexcept;
  bool makeContext(const AudioTimeStamp &timestamp, Steinberg::Vst::ProcessContext &context,
                   const HostCallbackInfo &hostCallbacks) const noexcept;
  void storeOutput(AudioBufferList &output, UInt32 frames) noexcept;
  void publishCallbacks() noexcept;
  const Callbacks &renderCallbacks() noexcept;

  std::mutex callbackWriter_;
  Callbacks controlCallbacks_;
  std::array<Callbacks, 3> callbackSlots_{};
  static_assert(std::atomic<unsigned>::is_always_lock_free);
  static constexpr unsigned kCallbacksReady = 4;
  std::atomic<unsigned> sharedCallbackSlot_{1};
  unsigned readCallbackSlot_ = 0;
  unsigned writeCallbackSlot_ = 2;

  Steinberg::Vst::IAudioProcessor *processor_ = nullptr;
  Steinberg::Vst::IComponent *component_ = nullptr;
  std::atomic<Steinberg::int32> mode_{Steinberg::Vst::kRealtime};
  double sampleRate_ = 0.0;
  UInt32 channels_ = 0;
  UInt32 maximumFrames_ = 0;
  bool instrument_ = false;
  bool inputInterleaved_ = false;
  bool outputInterleaved_ = false;
  InputBufferList inputBufferList_;
  std::vector<float> inputStorage_;
  std::vector<float> interleavedInput_;
  std::vector<float> outputStorage_;
  std::vector<float> interleavedOutput_;
  std::array<float *, kMaxChannels> inputChannels_{};
  std::array<float *, kMaxChannels> outputChannels_{};
  std::atomic_bool acceptsMidi_{false};
  std::array<std::array<std::atomic<Steinberg::Vst::ParamID>, kMidiControllers>, 16> midiParameters_{};
  RenderParameters parameters_;
  RenderMidi midi_;
};

} // namespace effetune::au
