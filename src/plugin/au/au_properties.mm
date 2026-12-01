#include "audio_unit.h"

#include "public.sdk/source/common/memorystream.h"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <limits>

namespace effetune::au {
using namespace Steinberg;
using namespace Steinberg::Vst;

namespace {
bool inputScope(AudioUnitScope scope) { return scope == kAudioUnitScope_Input; }
bool validBus(const Unit &unit, AudioUnitScope scope) {
  return scope == kAudioUnitScope_Global || scope == kAudioUnitScope_Output ||
         (inputScope(scope) && !unit.instrument);
}

// Seven-channel AudioUnit order is mapped at the render boundary.
AudioChannelLayout busLayout(UInt32 channels) {
  constexpr AudioChannelLayoutTag tags[] = {
      kAudioChannelLayoutTag_Mono, kAudioChannelLayoutTag_Stereo, kAudioChannelLayoutTag_MPEG_3_0_A,
      kAudioChannelLayoutTag_Quadraphonic, kAudioChannelLayoutTag_MPEG_5_0_A, kAudioChannelLayoutTag_MPEG_5_1_A,
      kAudioChannelLayoutTag_AudioUnit_7_0, kAudioChannelLayoutTag_AudioUnit_7_1};
  AudioChannelLayout layout{};
  layout.mChannelLayoutTag = tags[channels - 1];
  return layout;
}

CFStringRef retainedText(const String128 &text) {
  const auto end = std::find(std::begin(text), std::end(text), 0);
  return CFStringCreateWithCharacters(nullptr, reinterpret_cast<const UniChar *>(text),
                                      end - std::begin(text));
}

OSStatus parameterInfo(Unit &unit, AudioUnitParameterID id, AudioUnitParameterInfo &out) {
  const auto index = parameterIndex(id);
  if (index == parameterCount) return kAudioUnitErr_InvalidParameter;
  ParameterInfo info{};
  if (unit.processor->getParameterInfo(static_cast<int32>(index), info) != kResultTrue)
    return kAudioUnitErr_InvalidParameter;
  out = {};
  out.cfNameString = retainedText(info.title);
  if (!out.cfNameString) return memFullErr;
  CFStringGetCString(out.cfNameString, out.name, sizeof(out.name), kCFStringEncodingUTF8);
  out.flags = kAudioUnitParameterFlag_IsReadable | kAudioUnitParameterFlag_IsWritable |
              kAudioUnitParameterFlag_HasCFNameString | kAudioUnitParameterFlag_CFNameRelease |
              kAudioUnitParameterFlag_ValuesHaveStrings;
  if (index != 0 && info.stepCount == 0) out.flags |= kAudioUnitParameterFlag_CanRamp;
  out.unit = info.stepCount == 1 ? kAudioUnitParameterUnit_Boolean : kAudioUnitParameterUnit_Generic;
  out.minValue = 0;
  out.maxValue = 1;
  out.defaultValue = static_cast<float>(info.defaultNormalizedValue);
  return noErr;
}

OSStatus copyState(Unit &unit, CFPropertyListRef &out) {
  unit.serviceController();
  MemoryStream stream;
  if (unit.processor->getState(&stream) != kResultOk) return kAudioUnitErr_CannotDoInCurrentContext;
  NSData *data = [NSData dataWithBytes:stream.getData() length:stream.getSize()];
  NSDictionary *dictionary = @{
    @"version": @0,
    @"type": @(unit.componentType),
    @"subtype": @(unit.instrument ? instrumentSubtype : effectSubtype),
    @"manufacturer": @(manufacturer),
    @"name": unit.presetName,
    @"data": data
  };
  out = (__bridge_retained CFPropertyListRef)dictionary;
  return noErr;
}

OSStatus restoreState(Unit &unit, CFPropertyListRef value) {
  if (!value || CFGetTypeID(value) != CFDictionaryGetTypeID()) return kAudioUnitErr_InvalidPropertyValue;
  NSDictionary *dict = (__bridge NSDictionary *)value;
  if (![@0 isEqual:dict[@"version"]] ||
      ![@(unit.componentType) isEqual:dict[@"type"]] ||
      ![@(unit.instrument ? instrumentSubtype : effectSubtype) isEqual:dict[@"subtype"]] ||
      ![@(manufacturer) isEqual:dict[@"manufacturer"]]) return kAudioUnitErr_InvalidPropertyValue;
  NSData *data = dict[@"data"];
  if (![data isKindOfClass:[NSData class]] || !data.length) return kAudioUnitErr_InvalidPropertyValue;
  MemoryStream stream(const_cast<void *>(data.bytes), data.length);
  unit.serviceController();
  if (unit.processor->restoreState(&stream, false) != kResultOk) return kAudioUnitErr_InvalidPropertyValue;
  // A runtime first started after this restore reads the current native state
  // at bootstrap. An already-running page must reload on its own thread.
  unit.reloadPending.store(unit.editorStarted.load());
  unit.render.discardPendingParameters();
  if ([dict[@"name"] isKindOfClass:[NSString class]]) unit.presetName = [dict[@"name"] copy];
  unit.syncValues();
  return noErr;
}

template <typename T> void put(void *out, const T &value) { std::memcpy(out, &value, sizeof(T)); }
template <typename T> T read(const void *data) {
  T value;
  std::memcpy(&value, data, sizeof(T));
  return value;
}
} // namespace

OSStatus propertyInfo(Unit &unit, AudioUnitPropertyID id, AudioUnitScope scope, AudioUnitElement elem,
                      UInt32 &size, bool &writable) {
  writable = false;
  if (id == kAudioUnitProperty_ParameterInfo) {
    if (scope != kAudioUnitScope_Global) return kAudioUnitErr_InvalidScope;
    if (parameterIndex(elem) == parameterCount) return kAudioUnitErr_InvalidParameter;
    size = sizeof(AudioUnitParameterInfo);
    return noErr;
  }
  if (elem) return kAudioUnitErr_InvalidElement;
  if (id == kAudioUnitProperty_ElementCount || id == kAudioUnitProperty_ParameterList) {
    if (scope != kAudioUnitScope_Global && scope != kAudioUnitScope_Input &&
        scope != kAudioUnitScope_Output && scope != kAudioUnitScope_Group) return kAudioUnitErr_InvalidScope;
    size = id == kAudioUnitProperty_ElementCount ? sizeof(UInt32) :
           (scope == kAudioUnitScope_Global ? (parameterCount - 1) * sizeof(AudioUnitParameterID) : 0);
    return noErr;
  }
  if (id == kAudioUnitProperty_AudioChannelLayout || id == kAudioUnitProperty_SupportedChannelLayoutTags) {
    if (scope == kAudioUnitScope_Global || !validBus(unit, scope)) return kAudioUnitErr_InvalidScope;
    writable = id == kAudioUnitProperty_AudioChannelLayout;
    size = writable ? offsetof(AudioChannelLayout, mChannelDescriptions) : sizeof(AudioChannelLayoutTag);
    return noErr;
  }
  if (id == kAudioUnitProperty_StreamFormat || id == kAudioUnitProperty_SampleRate) {
    if (!validBus(unit, scope)) return kAudioUnitErr_InvalidScope;
    size = id == kAudioUnitProperty_StreamFormat ? sizeof(AudioStreamBasicDescription) : sizeof(Float64);
    writable = !unit.initialized.load();
    return noErr;
  }
  if (id == kAudioUnitProperty_MakeConnection || id == kAudioUnitProperty_SetRenderCallback) {
    if (unit.instrument || (scope != kAudioUnitScope_Global && !inputScope(scope)))
      return kAudioUnitErr_InvalidScope;
    size = id == kAudioUnitProperty_MakeConnection ? sizeof(AudioUnitConnection) : sizeof(AURenderCallbackStruct);
    writable = true;
    return noErr;
  }
  if (scope != kAudioUnitScope_Global) return kAudioUnitErr_InvalidScope;
  switch (id) {
    case kAudioUnitProperty_ClassInfo:
    case kAudioUnitProperty_ClassInfoFromDocument: size = sizeof(CFPropertyListRef); writable = true; break;
    case kAudioUnitProperty_ParameterStringFromValue: size = sizeof(AudioUnitParameterStringFromValue); break;
    case kAudioUnitProperty_ParameterValueFromString: size = sizeof(AudioUnitParameterValueFromString); break;
    case kAudioUnitProperty_CocoaUI: size = sizeof(AudioUnitCocoaViewInfo); break;
    case kEditorControllerProperty: size = sizeof(IEditController *); break;
    case kAudioUnitProperty_MaximumFramesPerSlice:
    case kAudioUnitProperty_OfflineRender:
    case kAudioUnitProperty_BypassEffect: size = sizeof(UInt32); writable = true; break;
    case kAudioUnitProperty_HostCallbacks: size = sizeof(HostCallbackInfo); writable = true; break;
    case kAudioUnitProperty_PresentPreset: size = sizeof(AUPreset); writable = true; break;
    case kAudioUnitProperty_LastRenderError: size = sizeof(OSStatus); break;
    case kAudioUnitProperty_Latency:
    case kAudioUnitProperty_TailTime: size = sizeof(Float64); break;
    case kAudioUnitProperty_SupportedNumChannels: size = RenderEngine::kMaxChannels * sizeof(AUChannelInfo); break;
    case kMusicDeviceProperty_InstrumentCount:
      if (!unit.instrument) return kAudioUnitErr_InvalidProperty;
      size = sizeof(UInt32);
      break;
    default: return kAudioUnitErr_InvalidProperty;
  }
  return noErr;
}

OSStatus readProperty(Unit &u, AudioUnitPropertyID id, AudioUnitScope scope, AudioUnitElement elem,
                      void *out, UInt32) {
  switch (id) {
    case kAudioUnitProperty_ElementCount:
      put(out, UInt32(scope == kAudioUnitScope_Group || (inputScope(scope) && u.instrument) ? 0 : 1));
      break;
    case kAudioUnitProperty_ParameterList: {
      auto *ids = static_cast<AudioUnitParameterID *>(out);
      for (size_t i = 1; i < parameterCount; ++i) ids[i - 1] = parameterId(i);
      break;
    }
    case kAudioUnitProperty_ParameterInfo: return parameterInfo(u, elem, *static_cast<AudioUnitParameterInfo *>(out));
    case kAudioUnitProperty_ParameterStringFromValue: {
      auto &request = *static_cast<AudioUnitParameterStringFromValue *>(out);
      const auto index = parameterIndex(request.inParamID);
      if (index == parameterCount) return kAudioUnitErr_InvalidParameter;
      String128 text{};
      const float value = request.inValue ? *request.inValue : u.values[index].load();
      if (u.processor->getParamStringByValue(request.inParamID, value, text) != kResultOk)
        return kAudioUnitErr_InvalidPropertyValue;
      request.outString = retainedText(text);
      break;
    }
    case kAudioUnitProperty_ParameterValueFromString: {
      auto &request = *static_cast<AudioUnitParameterValueFromString *>(out);
      if (parameterIndex(request.inParamID) == parameterCount) return kAudioUnitErr_InvalidParameter;
      if (!request.inString || CFGetTypeID(request.inString) != CFStringGetTypeID())
        return kAudioUnitErr_InvalidPropertyValue;
      String128 text{};
      const auto length = CFStringGetLength(request.inString);
      if (length >= 128) return kAudioUnitErr_InvalidPropertyValue;
      CFStringGetCharacters(request.inString, CFRangeMake(0, length), reinterpret_cast<UniChar *>(text));
      ParamValue value{};
      if (u.processor->getParamValueByString(request.inParamID, text, value) != kResultOk)
        return kAudioUnitErr_InvalidPropertyValue;
      request.outValue = static_cast<float>(value);
      break;
    }
    case kAudioUnitProperty_AudioChannelLayout:
    case kAudioUnitProperty_SupportedChannelLayoutTags: {
      const auto layout = busLayout((inputScope(scope) ? u.input : u.output).mChannelsPerFrame);
      if (id == kAudioUnitProperty_SupportedChannelLayoutTags) put(out, layout.mChannelLayoutTag);
      else std::memcpy(out, &layout, offsetof(AudioChannelLayout, mChannelDescriptions));
      break;
    }
    case kAudioUnitProperty_StreamFormat: put(out, inputScope(scope) ? u.input : u.output); break;
    case kAudioUnitProperty_SampleRate: put(out, (inputScope(scope) ? u.input : u.output).mSampleRate); break;
    case kAudioUnitProperty_MaximumFramesPerSlice: put(out, u.maximumFrames); break;
    case kAudioUnitProperty_BypassEffect: put(out, UInt32(u.values[0].load() >= .5f)); break;
    case kAudioUnitProperty_OfflineRender: put(out, UInt32(u.render.offline())); break;
    case kAudioUnitProperty_MakeConnection: put(out, u.render.connection()); break;
    case kAudioUnitProperty_SetRenderCallback: put(out, u.render.inputCallback()); break;
    case kAudioUnitProperty_HostCallbacks: put(out, u.render.hostCallbacks()); break;
    case kAudioUnitProperty_LastRenderError: put(out, u.lastError.exchange(noErr)); break;
    case kAudioUnitProperty_Latency: put(out, u.processor->getLatencySamples() / u.output.mSampleRate); break;
    case kAudioUnitProperty_TailTime: put(out, u.processor->getTailSamples() / u.output.mSampleRate); break;
    case kMusicDeviceProperty_InstrumentCount: put(out, UInt32{1}); break;
    case kAudioUnitProperty_SupportedNumChannels: {
      auto *configs = static_cast<AUChannelInfo *>(out);
      for (SInt16 i = 1; i <= RenderEngine::kMaxChannels; ++i)
        configs[i - 1] = {static_cast<SInt16>(u.instrument ? 0 : i), i};
      break;
    }
    case kAudioUnitProperty_PresentPreset: {
      AUPreset preset{-1, (__bridge_retained CFStringRef)u.presetName};
      put(out, preset);
      break;
    }
    case kAudioUnitProperty_CocoaUI: return getCocoaViewInfo(*static_cast<AudioUnitCocoaViewInfo *>(out));
    case kEditorControllerProperty:
      if ([NSThread isMainThread]) u.startEditorRuntime();
      put(out, static_cast<IEditController *>(u.processor.get()));
      break;
    case kAudioUnitProperty_ClassInfo:
    case kAudioUnitProperty_ClassInfoFromDocument: return copyState(u, *static_cast<CFPropertyListRef *>(out));
    default: return kAudioUnitErr_InvalidProperty;
  }
  return noErr;
}

OSStatus writeProperty(Unit &u, AudioUnitPropertyID id, AudioUnitScope scope, AudioUnitElement,
                       const void *data, UInt32 size) {
  switch (id) {
    case kAudioUnitProperty_ClassInfo:
    case kAudioUnitProperty_ClassInfoFromDocument: return restoreState(u, read<CFPropertyListRef>(data));
    case kAudioUnitProperty_BypassEffect:
      return u.setParameter(vst::plugin::kBypassParameterId, read<UInt32>(data) != 0 ? 1.f : 0.f, 0);
    case kAudioUnitProperty_PresentPreset: {
      const auto preset = read<AUPreset>(data);
      if (preset.presetNumber >= 0 || !preset.presetName || CFGetTypeID(preset.presetName) != CFStringGetTypeID())
        return kAudioUnitErr_InvalidPropertyValue;
      u.presetName = [(__bridge NSString *)preset.presetName copy];
      return noErr;
    }
    case kAudioUnitProperty_AudioChannelLayout: {
      AudioChannelLayout layout{};
      std::memcpy(&layout, data, offsetof(AudioChannelLayout, mChannelDescriptions));
      const auto expected = busLayout((inputScope(scope) ? u.input : u.output).mChannelsPerFrame);
      if (layout.mChannelLayoutTag != expected.mChannelLayoutTag ||
          (layout.mChannelLayoutTag == kAudioChannelLayoutTag_UseChannelBitmap &&
           layout.mChannelBitmap != expected.mChannelBitmap)) return kAudioUnitErr_FormatNotSupported;
      return noErr;
    }
    case kAudioUnitProperty_SampleRate:
    case kAudioUnitProperty_StreamFormat: {
      if (u.initialized.load()) return kAudioUnitErr_Initialized;
      auto &current = inputScope(scope) ? u.input : u.output;
      auto requested = current;
      if (id == kAudioUnitProperty_StreamFormat) requested = read<AudioStreamBasicDescription>(data);
      else requested.mSampleRate = read<Float64>(data);
      if (!RenderEngine::supportsFormat(requested)) return kAudioUnitErr_FormatNotSupported;
      current = requested;
      break;
    }
    case kAudioUnitProperty_MaximumFramesPerSlice: {
      const auto frames = read<UInt32>(data);
      if (frames == u.maximumFrames) return noErr;
      if (u.initialized.load()) return kAudioUnitErr_Initialized;
      if (!frames || frames > static_cast<UInt32>(std::numeric_limits<int32>::max())) return kAudioUnitErr_InvalidPropertyValue;
      u.maximumFrames = frames;
      break;
    }
    case kAudioUnitProperty_OfflineRender:
      u.render.setOffline(read<UInt32>(data) != 0);
      break;
    case kAudioUnitProperty_SetRenderCallback:
      u.render.setInputCallback(read<AURenderCallbackStruct>(data));
      break;
    case kAudioUnitProperty_MakeConnection: {
      const auto connection = read<AudioUnitConnection>(data);
      if (connection.destInputNumber || connection.sourceAudioUnit == u.handle) return kAudioUnitErr_InvalidPropertyValue;
      if (connection.sourceAudioUnit) {
        AudioStreamBasicDescription format{};
        UInt32 bytes = sizeof(format);
        const auto result = AudioUnitGetProperty(connection.sourceAudioUnit, kAudioUnitProperty_StreamFormat,
            kAudioUnitScope_Output, connection.sourceOutputNumber, &format, &bytes);
        if (result != noErr) return result;
        if (!RenderEngine::supportsFormat(format)) return kAudioUnitErr_FormatNotSupported;
        if (u.initialized.load()) {
          if (format.mSampleRate != u.input.mSampleRate || format.mChannelsPerFrame != u.input.mChannelsPerFrame ||
              format.mFormatFlags != u.input.mFormatFlags) return kAudioUnitErr_FormatNotSupported;
        } else {
          u.input = format;
        }
      }
      u.render.setConnection(connection);
      break;
    }
    case kAudioUnitProperty_HostCallbacks: {
      if (size < sizeof(void *) || size > sizeof(HostCallbackInfo) || size % sizeof(void *))
        return kAudioUnitErr_InvalidPropertyValue;
      HostCallbackInfo callbacks{};
      std::memcpy(&callbacks, data, size);
      u.render.setHostCallbacks(callbacks);
      break;
    }
    default: return kAudioUnitErr_InvalidProperty;
  }
  return noErr;
}
} // namespace effetune::au
