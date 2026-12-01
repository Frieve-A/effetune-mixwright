#include "render_engine.h"

#include <cmath>
#include <limits>
#include <new>

namespace effetune::au {
namespace {

using namespace Steinberg;
using namespace Steinberg::Vst;

constexpr std::array<SpeakerArrangement, RenderEngine::kMaxChannels> kArrangements{
    SpeakerArr::kMono, SpeakerArr::kStereo, SpeakerArr::k30Cine, SpeakerArr::k40Music,
    SpeakerArr::k50, SpeakerArr::k51, SpeakerArr::k70Music, SpeakerArr::k71Music};

bool isInterleaved(const AudioStreamBasicDescription &format) noexcept {
  return (format.mFormatFlags & kAudioFormatFlagIsNonInterleaved) == 0;
}

bool validSampleTime(const double sampleTime) noexcept {
  constexpr auto bound = static_cast<double>(std::numeric_limits<int64>::max());
  return sampleTime >= -bound && sampleTime < bound;
}

} // namespace

bool RenderEngine::supportsFormat(const AudioStreamBasicDescription &format) noexcept {
  if (!std::isfinite(format.mSampleRate) || format.mSampleRate <= 0 ||
      format.mChannelsPerFrame == 0 || format.mChannelsPerFrame > kMaxChannels) {
    return false;
  }
  const auto bytes = sizeof(float) * (isInterleaved(format) ? format.mChannelsPerFrame : 1u);
  constexpr AudioFormatFlags routingFlags = kAudioFormatFlagIsNonInterleaved | kAudioFormatFlagIsNonMixable;
  return format.mFormatID == kAudioFormatLinearPCM &&
         (format.mFormatFlags & ~routingFlags) == kAudioFormatFlagsNativeFloatPacked &&
         format.mFramesPerPacket == 1 && format.mBitsPerChannel == 32 &&
         format.mBytesPerFrame == bytes && format.mBytesPerPacket == bytes;
}

void RenderEngine::publishCallbacks() noexcept {
  callbackSlots_[writeCallbackSlot_] = controlCallbacks_;
  writeCallbackSlot_ = sharedCallbackSlot_.exchange(writeCallbackSlot_ | kCallbacksReady,
                                                    std::memory_order_acq_rel) & ~kCallbacksReady;
}

const RenderEngine::Callbacks &RenderEngine::renderCallbacks() noexcept {
  // The writer and renderer each own their slot for the duration of access.
  // Exchange with the shared slot acquires the newest completed publication.
  if ((sharedCallbackSlot_.load(std::memory_order_acquire) & kCallbacksReady) != 0) {
    readCallbackSlot_ = sharedCallbackSlot_.exchange(readCallbackSlot_, std::memory_order_acq_rel)
                        & ~kCallbacksReady;
  }
  return callbackSlots_[readCallbackSlot_];
}

void RenderEngine::setInputCallback(const AURenderCallbackStruct &value) {
  std::scoped_lock lock{callbackWriter_};
  controlCallbacks_.input = value;
  controlCallbacks_.connection = {};
  publishCallbacks();
}

void RenderEngine::setConnection(const AudioUnitConnection &value) {
  std::scoped_lock lock{callbackWriter_};
  controlCallbacks_.connection = value;
  controlCallbacks_.input = {};
  publishCallbacks();
}

void RenderEngine::setHostCallbacks(const HostCallbackInfo &value) {
  std::scoped_lock lock{callbackWriter_};
  controlCallbacks_.host = value;
  publishCallbacks();
}

AURenderCallbackStruct RenderEngine::inputCallback() {
  std::scoped_lock lock{callbackWriter_};
  return controlCallbacks_.input;
}

AudioUnitConnection RenderEngine::connection() {
  std::scoped_lock lock{callbackWriter_};
  return controlCallbacks_.connection;
}

HostCallbackInfo RenderEngine::hostCallbacks() {
  std::scoped_lock lock{callbackWriter_};
  return controlCallbacks_.host;
}

OSStatus RenderEngine::prepare(IAudioProcessor &processor, IComponent &component,
                               IEditController &controller, const bool instrument,
                               const AudioStreamBasicDescription &input,
                               const AudioStreamBasicDescription &output,
                               const UInt32 maximumFrames) {
  if (processor_ != nullptr) return noErr;
  if (!supportsFormat(output) || (!instrument && (!supportsFormat(input) ||
      input.mChannelsPerFrame != output.mChannelsPerFrame || input.mSampleRate != output.mSampleRate))) {
    return kAudioUnitErr_FormatNotSupported;
  }
  if (maximumFrames == 0 || maximumFrames > std::numeric_limits<UInt32>::max() /
                                                (sizeof(float) * kMaxChannels)) {
    return kAudioUnitErr_InvalidPropertyValue;
  }

  const auto channels = output.mChannelsPerFrame;
  const auto samples = static_cast<std::size_t>(channels) * maximumFrames;
  const auto inputInterleaved = !instrument && isInterleaved(input);
  const auto outputInterleaved = isInterleaved(output);
  try {
    inputStorage_.resize(instrument ? 0 : samples);
    interleavedInput_.resize(inputInterleaved ? samples : 0);
    outputStorage_.resize(samples);
    interleavedOutput_.resize(outputInterleaved ? samples : 0);
  } catch (const std::bad_alloc &) {
    return kAudioUnitErr_FailedInitialization;
  }

  auto arrangement = kArrangements[channels - 1];
  auto outputArrangement = arrangement;
  const auto mode = mode_.load();
  ProcessSetup setup{mode, kSample32, static_cast<int32>(maximumFrames), output.mSampleRate};
  if (processor.setBusArrangements(instrument ? nullptr : &arrangement, instrument ? 0 : 1,
                                   &outputArrangement, 1) != kResultOk ||
      (!instrument && component.activateBus(kAudio, kInput, 0, true) != kResultOk) ||
      component.activateBus(kAudio, kOutput, 0, true) != kResultOk ||
      (component.getBusCount(kEvent, kInput) > 0 &&
       component.activateBus(kEvent, kInput, 0, true) != kResultOk) ||
      processor.setupProcessing(setup) != kResultOk || component.setActive(true) != kResultOk) {
    return kAudioUnitErr_FailedInitialization;
  }
  if (processor.setProcessing(true) != kResultOk) {
    (void)component.setActive(false);
    return kAudioUnitErr_FailedInitialization;
  }

  FUnknownPtr<IMidiMapping> mapping(&controller);
  for (int16 channel = 0; channel < 16; ++channel) {
    for (unsigned number = 0; number < kMidiControllers; ++number) {
      ParamID id = kNoParamId;
      if (mapping && mapping->getMidiControllerAssignment(0, channel, static_cast<CtrlNumber>(number),
                                                         id) != kResultOk) {
        id = kNoParamId;
      }
      midiParameters_[channel][number].store(id, std::memory_order_relaxed);
    }
  }
  for (UInt32 channel = 0; channel < channels; ++channel) {
    const auto offset = static_cast<std::size_t>(channel) * maximumFrames;
    inputChannels_[channel] = instrument ? nullptr : inputStorage_.data() + offset;
    outputChannels_[channel] = outputStorage_.data() + offset;
  }
  component_ = &component;
  sampleRate_ = output.mSampleRate;
  channels_ = channels;
  maximumFrames_ = maximumFrames;
  instrument_ = instrument;
  inputInterleaved_ = inputInterleaved;
  outputInterleaved_ = outputInterleaved;
  processor_ = &processor;
  acceptsMidi_.store(true, std::memory_order_release);
  return noErr;
}

void RenderEngine::unprepare() {
  if (processor_ == nullptr) return;
  acceptsMidi_.store(false, std::memory_order_release);
  (void)processor_->setProcessing(false);
  (void)component_->setActive(false);
  processor_ = nullptr;
  component_ = nullptr;
  parameters_.clear();
  midi_.clear();
}

OSStatus RenderEngine::reset() {
  if (processor_ == nullptr) return noErr;
  parameters_.clear();
  midi_.clear();
  (void)processor_->setProcessing(false);
  (void)component_->setActive(false);
  if (component_->setActive(true) != kResultOk || processor_->setProcessing(true) != kResultOk) {
    unprepare();
    return kAudioUnitErr_FailedInitialization;
  }
  return noErr;
}

OSStatus RenderEngine::setParameter(const AudioUnitParameterID id, const float value,
                                    const UInt32 offset) noexcept {
  if (!std::isfinite(value) || offset > static_cast<UInt32>(std::numeric_limits<int32>::max())) {
    return kAudioUnitErr_InvalidParameter;
  }
  return parameters_.addChange(id, std::clamp(value, 0.0f, 1.0f), static_cast<int32>(offset))
      ? OSStatus{noErr} : OSStatus{kAudioUnitErr_CannotDoInCurrentContext};
}

void RenderEngine::discardPendingParameters() noexcept {
  parameters_.discardPending();
}

OSStatus RenderEngine::note(const bool on, const UInt32 channel, const UInt32 pitch,
                            const float velocity, const UInt32 offset, const int32 noteId) noexcept {
  if (!acceptsMidi_.load(std::memory_order_acquire)) return kAudioUnitErr_Uninitialized;
  if (channel >= 16 || pitch > 127 || !std::isfinite(velocity) || velocity < 0.0f || velocity > 1.0f ||
      offset > static_cast<UInt32>(std::numeric_limits<int32>::max())) {
    return kAudioUnitErr_InvalidParameter;
  }
  Event event{};
  event.sampleOffset = static_cast<int32>(offset);
  if (on) {
    event.type = Event::kNoteOnEvent;
    event.noteOn = {static_cast<int16>(channel), static_cast<int16>(pitch), 0.0f, velocity, 0, noteId};
  } else {
    event.type = Event::kNoteOffEvent;
    event.noteOff = {static_cast<int16>(channel), static_cast<int16>(pitch), velocity, noteId, 0.0f};
  }
  return midi_.push(event) ? OSStatus{noErr} : OSStatus{kAudioUnitErr_CannotDoInCurrentContext};
}

OSStatus RenderEngine::midi(const UInt32 status, const UInt32 data1, const UInt32 data2,
                            const UInt32 offset) noexcept {
  if (status > 0xff || data1 > 127 || data2 > 127 ||
      offset > static_cast<UInt32>(std::numeric_limits<int32>::max())) {
    return kAudioUnitErr_InvalidParameter;
  }
  if (!acceptsMidi_.load(std::memory_order_acquire)) return kAudioUnitErr_Uninitialized;
  const auto channel = static_cast<int16>(status & 0xf);
  const auto pitch = static_cast<int16>(data1);
  const auto pressure = static_cast<float>(data2) / 127.0f;
  const auto message = status & 0xf0u;
  Event event{};
  event.sampleOffset = static_cast<int32>(offset);
  unsigned controllerNumber = 0;
  float normalized = 0.0f;
  switch (message) {
  case 0x80:
  case 0x90:
    return note(message == 0x90 && data2 != 0, channel, pitch, pressure, offset, -1);
  case 0xa0:
    event.type = Event::kPolyPressureEvent;
    event.polyPressure = {channel, pitch, pressure, -1};
    break;
  case 0xb0:
    controllerNumber = data1;
    normalized = pressure;
    break;
  case 0xc0:
    controllerNumber = kCtrlProgramChange;
    normalized = static_cast<float>(data1) / 127.0f;
    break;
  case 0xd0:
    controllerNumber = kAfterTouch;
    normalized = static_cast<float>(data1) / 127.0f;
    break;
  case 0xe0:
    controllerNumber = kPitchBend;
    normalized = static_cast<float>((data2 << 7u) | data1) / 16383.0f;
    break;
  default:
    return noErr;
  }
  if (message < 0xb0u) {
    return midi_.push(event) ? OSStatus{noErr} : OSStatus{kAudioUnitErr_CannotDoInCurrentContext};
  }
  const auto id = midiParameters_[channel][controllerNumber].load(std::memory_order_relaxed);
  return id == kNoParamId ? noErr : setParameter(id, normalized, offset);
}

OSStatus RenderEngine::sysex(const UInt8 *bytes, const UInt32 length) noexcept {
  if (bytes == nullptr || length == 0) return kAudioUnitErr_InvalidParameter;
  if (!acceptsMidi_.load(std::memory_order_acquire)) return kAudioUnitErr_Uninitialized;
  // The shared processor recognizes these GM, GS and XG packet lengths.
  if (length != 6 && length != 9 && length != 11) return noErr;
  return midi_.pushSysEx({bytes, length}) ? OSStatus{noErr} : OSStatus{kAudioUnitErr_CannotDoInCurrentContext};
}

// VST k70Music places the center before the surround pair. AU 7.0 places it after.
static UInt32 hostChannel(UInt32 channels, UInt32 vstChannel) noexcept {
  constexpr UInt32 sevenChannelOrder[]{0, 1, 4, 2, 3, 5, 6};
  return channels == 7 ? sevenChannelOrder[vstChannel] : vstChannel;
}

OSStatus RenderEngine::pullInput(AudioUnitRenderActionFlags flags, const AudioTimeStamp *timestamp,
                                 const UInt32 frames, AudioBusBuffers &input,
                                 const Callbacks &callbacks) noexcept {
  auto *list = reinterpret_cast<AudioBufferList *>(&inputBufferList_);
  const UInt32 bufferCount = inputInterleaved_ ? 1u : channels_;
  const UInt32 bufferChannels = inputInterleaved_ ? channels_ : 1u;
  const auto bytes = static_cast<UInt32>(frames * sizeof(float) * bufferChannels);
  inputBufferList_.mNumberBuffers = bufferCount;
  for (UInt32 index = 0; index < bufferCount; ++index) {
    inputBufferList_.mBuffers[index] = {bufferChannels, bytes,
        inputInterleaved_ ? interleavedInput_.data() : inputStorage_.data() +
                                                           static_cast<std::size_t>(index) * maximumFrames_};
  }

  flags &= ~(kAudioUnitRenderAction_OutputIsSilence | kAudioUnitRenderAction_PreRender |
             kAudioUnitRenderAction_PostRender);
  OSStatus status = kAudioUnitErr_NoConnection;
  if (callbacks.connection.sourceAudioUnit != nullptr) {
    status = AudioUnitRender(callbacks.connection.sourceAudioUnit, &flags, timestamp,
                             callbacks.connection.sourceOutputNumber, frames, list);
  } else if (callbacks.input.inputProc != nullptr) {
    status = callbacks.input.inputProc(callbacks.input.inputProcRefCon, &flags, timestamp, 0, frames, list);
  }
  if (status != noErr) return status;

  input.numChannels = static_cast<int32>(channels_);
  input.channelBuffers32 = inputChannels_.data();
  if ((flags & kAudioUnitRenderAction_OutputIsSilence) != 0) {
    input.silenceFlags = (uint64{1} << channels_) - 1;
    for (UInt32 channel = 0; channel < channels_; ++channel) {
      inputChannels_[channel] = inputStorage_.data() + static_cast<std::size_t>(channel) * maximumFrames_;
      std::fill_n(inputChannels_[channel], frames, 0.0f);
    }
    return noErr;
  }
  if (inputBufferList_.mNumberBuffers != bufferCount) return kAudioUnitErr_FormatNotSupported;
  for (UInt32 index = 0; index < bufferCount; ++index) {
    const auto &buffer = inputBufferList_.mBuffers[index];
    if (buffer.mNumberChannels != bufferChannels || buffer.mData == nullptr || buffer.mDataByteSize < bytes) {
      return kAudioUnitErr_FormatNotSupported;
    }
  }
  if (inputInterleaved_) {
    const auto *samples = static_cast<const float *>(inputBufferList_.mBuffers[0].mData);
    for (UInt32 channel = 0; channel < channels_; ++channel) {
      for (UInt32 frame = 0; frame < frames; ++frame) {
        inputChannels_[channel][frame] = samples[static_cast<std::size_t>(frame) * channels_ + hostChannel(channels_, channel)];
      }
    }
  } else {
    for (UInt32 channel = 0; channel < channels_; ++channel) {
      inputChannels_[channel] = static_cast<float *>(inputBufferList_.mBuffers[hostChannel(channels_, channel)].mData);
    }
  }
  return noErr;
}

bool RenderEngine::makeContext(const AudioTimeStamp &timestamp, ProcessContext &context,
                               const HostCallbackInfo &hostCallbacks) const noexcept {
  const bool hasSampleTime = (timestamp.mFlags & kAudioTimeStampSampleTimeValid) != 0 &&
                             validSampleTime(timestamp.mSampleTime);
  context.sampleRate = sampleRate_;
  if (hasSampleTime) {
    // The render clock is independent of the host's project position.
    context.continousTimeSamples = static_cast<int64>(timestamp.mSampleTime);
    context.state |= ProcessContext::kContTimeValid;
  }

  const auto host = hostCallbacks.hostUserData;
  Boolean playing = false;
  Boolean recording = false;
  Boolean changed = false;
  Boolean cycling = false;
  double position = std::numeric_limits<double>::quiet_NaN();
  double loopStart = position;
  double loopEnd = position;
  OSStatus status = kAudioUnitErr_CannotDoInCurrentContext;
  if (hostCallbacks.transportStateProc2 != nullptr) {
    status = hostCallbacks.transportStateProc2(host, &playing, &recording, &changed, &position,
                                               &cycling, &loopStart, &loopEnd);
  }
  if (status != noErr && hostCallbacks.transportStateProc != nullptr) {
    recording = false;
    status = hostCallbacks.transportStateProc(host, &playing, &changed, &position, &cycling,
                                              &loopStart, &loopEnd);
  }
  const bool hasTransport = status == noErr;
  if (hasTransport) {
    if (validSampleTime(position)) context.projectTimeSamples = static_cast<int64>(position);
    if (playing) context.state |= ProcessContext::kPlaying;
    if (recording) context.state |= ProcessContext::kRecording;
    if (cycling) context.state |= ProcessContext::kCycleActive;
    if (std::isfinite(loopStart) && std::isfinite(loopEnd) && loopEnd > loopStart) {
      context.state |= ProcessContext::kCycleValid;
      context.cycleStartMusic = loopStart;
      context.cycleEndMusic = loopEnd;
    }
  }

  if (hostCallbacks.beatAndTempoProc != nullptr &&
      hostCallbacks.beatAndTempoProc(host, &context.projectTimeMusic, &context.tempo) == noErr) {
    if (std::isfinite(context.projectTimeMusic)) context.state |= ProcessContext::kProjectTimeMusicValid;
    if (std::isfinite(context.tempo) && context.tempo > 0.0) context.state |= ProcessContext::kTempoValid;
  }
  Float32 numerator = 0.0f;
  UInt32 denominator = 0;
  if (hostCallbacks.musicalTimeLocationProc != nullptr &&
      hostCallbacks.musicalTimeLocationProc(host, nullptr, &numerator, &denominator,
                                          &context.barPositionMusic) == noErr) {
    if (std::isfinite(context.barPositionMusic)) context.state |= ProcessContext::kBarPositionValid;
    if (numerator >= 1.0f && static_cast<double>(numerator) <= std::numeric_limits<int32>::max() &&
        denominator > 0 && denominator <= static_cast<UInt32>(std::numeric_limits<int32>::max())) {
      context.timeSigNumerator = static_cast<int32>(numerator);
      context.timeSigDenominator = static_cast<int32>(denominator);
      context.state |= ProcessContext::kTimeSigValid;
    }
  }
  return hasSampleTime || hasTransport || context.state != 0;
}

void RenderEngine::storeOutput(AudioBufferList &output, const UInt32 frames) noexcept {
  if (outputInterleaved_) {
    auto &buffer = output.mBuffers[0];
    auto *samples = buffer.mData == nullptr ? interleavedOutput_.data() : static_cast<float *>(buffer.mData);
    for (UInt32 frame = 0; frame < frames; ++frame) {
      for (UInt32 channel = 0; channel < channels_; ++channel) {
        samples[static_cast<std::size_t>(frame) * channels_ + hostChannel(channels_, channel)] = outputChannels_[channel][frame];
      }
    }
    buffer.mData = samples;
    buffer.mDataByteSize = static_cast<UInt32>(frames * sizeof(float) * channels_);
  } else {
    for (UInt32 channel = 0; channel < channels_; ++channel) {
      auto &buffer = output.mBuffers[hostChannel(channels_, channel)];
      buffer.mData = outputChannels_[channel];
      buffer.mDataByteSize = static_cast<UInt32>(frames * sizeof(float));
    }
  }
}

OSStatus RenderEngine::render(AudioUnitRenderActionFlags *flags, const AudioTimeStamp *timestamp,
                              const UInt32 bus, const UInt32 frames, AudioBufferList *output) noexcept {
  if (processor_ == nullptr) return kAudioUnitErr_Uninitialized;
  if (bus != 0) return kAudioUnitErr_InvalidElement;
  if (frames > maximumFrames_) return kAudioUnitErr_TooManyFramesToProcess;
  if (timestamp == nullptr || output == nullptr) return kAudioUnitErr_InvalidParameter;
  const auto outputCount = outputInterleaved_ ? 1u : channels_;
  const auto outputWidth = outputInterleaved_ ? channels_ : 1u;
  const auto outputBytes = frames * sizeof(float) * outputWidth;
  if (output->mNumberBuffers != outputCount) return kAudioUnitErr_FormatNotSupported;
  for (UInt32 index = 0; index < outputCount; ++index) {
    const auto &buffer = output->mBuffers[index];
    if (buffer.mNumberChannels != outputWidth ||
        (buffer.mData != nullptr && buffer.mDataByteSize < outputBytes)) {
      return kAudioUnitErr_FormatNotSupported;
    }
  }
  if (frames == 0) return noErr;

  const auto &callbacks = renderCallbacks();
  AudioBusBuffers input;
  if (!instrument_) {
    const auto status = pullInput(flags != nullptr ? *flags : 0, timestamp, frames, input,
                                  callbacks);
    if (status != noErr) return status;
  }
  if (!outputInterleaved_) {
    for (UInt32 channel = 0; channel < channels_; ++channel) {
      auto *provided = static_cast<float *>(output->mBuffers[hostChannel(channels_, channel)].mData);
      outputChannels_[channel] = provided != nullptr ? provided : outputStorage_.data() +
                                        static_cast<std::size_t>(channel) * maximumFrames_;
    }
  }
  AudioBusBuffers wet;
  wet.numChannels = static_cast<int32>(channels_);
  wet.channelBuffers32 = outputChannels_.data();
  ProcessContext context{};
  const auto useContext = makeContext(*timestamp, context, callbacks.host);
  const auto frames32 = static_cast<int32>(frames);
  parameters_.prepareBlock(frames32);
  midi_.prepareBlock(frames32);

  ProcessData data;
  data.processMode = mode_.load();
  data.symbolicSampleSize = kSample32;
  data.numSamples = frames32;
  data.numInputs = instrument_ ? 0 : 1;
  data.numOutputs = 1;
  data.inputs = instrument_ ? nullptr : &input;
  data.outputs = &wet;
  data.inputParameterChanges = &parameters_;
  data.inputEvents = &midi_;
  data.processContext = useContext ? &context : nullptr;
  if (processor_->process(data) != kResultOk) return kAudioUnitErr_CannotDoInCurrentContext;
  storeOutput(*output, frames);
  if (flags != nullptr) {
    *flags &= ~kAudioUnitRenderAction_OutputIsSilence;
    if (wet.silenceFlags == (uint64{1} << channels_) - 1) *flags |= kAudioUnitRenderAction_OutputIsSilence;
  }
  return noErr;
}

} // namespace effetune::au
