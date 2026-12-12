#import <AudioToolbox/AudioToolbox.h>
#import <AudioToolbox/MusicDevice.h>
#import <AudioUnit/AUCocoaUIView.h>
#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>

#include "../../src/plugin/editor_size.h"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdlib>
#include <future>
#include <iostream>
#include <limits>
#include <memory>
#include <stdexcept>
#include <string>
#include <thread>
#include <type_traits>

namespace {

constexpr UInt32 kFrames = 128;
constexpr float kInputLevels[] = {0.25f, -0.5f};
constexpr float kReplacementLevels[] = {-0.3f, 0.6f};

void require(const bool condition, const char *message) {
  if (!condition) {
    throw std::runtime_error(message);
  }
}

void check(const OSStatus status, const char *operation) {
  if (status != noErr) {
    throw std::runtime_error(std::string(operation) + " returned OSStatus " +
                             std::to_string(status));
  }
}

constexpr UInt32 fourCC(const char (&code)[5]) {
  return (static_cast<UInt32>(code[0]) << 24) | (static_cast<UInt32>(code[1]) << 16) |
         (static_cast<UInt32>(code[2]) << 8) | static_cast<UInt32>(code[3]);
}

AudioComponent registerComponent(CFBundleRef bundle, const char (&type)[5],
                                 const char (&subtype)[5]) {
  NSArray<NSDictionary *> *entries = (__bridge NSArray *)CFBundleGetValueForInfoDictionaryKey(
      bundle, CFSTR("AudioComponents"));
  require(entries.count == 3, "Expected effect, music effect, and instrument entries in the component plist");
  for (NSDictionary *entry in entries) {
    if (![entry[@"type"] isEqualToString:[NSString stringWithUTF8String:type]] ||
        ![entry[@"subtype"] isEqualToString:[NSString stringWithUTF8String:subtype]] ||
        ![entry[@"manufacturer"] isEqualToString:@"Frve"]) {
      continue;
    }
    NSString *factoryName = entry[@"factoryFunction"];
    NSString *name = entry[@"name"];
    NSNumber *version = entry[@"version"];
    require(factoryName.length > 0 && name.length > 0 && version != nil,
            "Missing component registration metadata");
    const auto factory = reinterpret_cast<AudioComponentFactoryFunction>(
        CFBundleGetFunctionPointerForName(bundle, (__bridge CFStringRef)factoryName));
    require(factory != nullptr, "Component factory export is missing");
    const AudioComponentDescription description{fourCC(type), fourCC(subtype), fourCC("Frve"),
                                                0, 0};
    const auto component = AudioComponentRegister(&description, (__bridge CFStringRef)name,
                                                   version.unsignedIntValue, factory);
    require(component != nullptr, "AudioComponentRegister failed");
    return component;
  }
  throw std::runtime_error(std::string("Missing component plist entry for ") + subtype);
}

class Unit {
public:
  explicit Unit(AudioComponent component) {
    check(AudioComponentInstanceNew(component, &handle), "AudioComponentInstanceNew");
  }

  ~Unit() { AudioComponentInstanceDispose(handle); }
  Unit(const Unit &) = delete;
  Unit &operator=(const Unit &) = delete;

  AudioUnit handle = nullptr;
};

OSStatus renderInput(void *userData, AudioUnitRenderActionFlags *, const AudioTimeStamp *, UInt32,
                     UInt32 frames, AudioBufferList *buffers) {
  if (userData == nullptr || buffers == nullptr || buffers->mNumberBuffers != 2) {
    return kAudioUnitErr_FormatNotSupported;
  }
  for (UInt32 channel = 0; channel < buffers->mNumberBuffers; ++channel) {
    auto &buffer = buffers->mBuffers[channel];
    if (buffer.mData == nullptr || buffer.mDataByteSize < frames * sizeof(float)) {
      return kAudioUnitErr_InvalidPropertyValue;
    }
    std::fill_n(static_cast<float *>(buffer.mData), frames,
                static_cast<const float *>(userData)[channel]);
  }
  return noErr;
}

void connectInput(AudioUnit unit, const float (&levels)[2]) {
  const AURenderCallbackStruct callback{renderInput, const_cast<float *>(levels)};
  check(AudioUnitSetProperty(unit, kAudioUnitProperty_SetRenderCallback, kAudioUnitScope_Input,
                             0, &callback, sizeof(callback)), "Connect AU effect input");
}

void setOffline(AudioUnit unit, const UInt32 enabled) {
  check(AudioUnitSetProperty(unit, kAudioUnitProperty_OfflineRender, kAudioUnitScope_Global, 0,
                             &enabled, sizeof(enabled)), "Set AU offline render mode");
  UInt32 current = 0;
  UInt32 size = sizeof(current);
  check(AudioUnitGetProperty(unit, kAudioUnitProperty_OfflineRender, kAudioUnitScope_Global, 0,
                             &current, &size), "Read AU offline render mode");
  require(current == enabled, "The live AU did not retain its offline render mode");
}

void configure(AudioUnit unit, const UInt32 inputCount, const bool interleavedOutput = false) {
  for (const auto scope : {kAudioUnitScope_Input, kAudioUnitScope_Output}) {
    UInt32 elementCount = 0;
    UInt32 size = sizeof(elementCount);
    check(AudioUnitGetProperty(unit, kAudioUnitProperty_ElementCount, scope, 0, &elementCount,
                               &size), "Read AU bus count");
    require(elementCount == (scope == kAudioUnitScope_Input ? inputCount : 1),
            "Wrong AU input or output bus count");
    if (elementCount != 0) {
      AudioStreamBasicDescription format{};
      const bool interleaved = scope == kAudioUnitScope_Output && interleavedOutput;
      const UInt32 bytes = sizeof(float) * (interleaved ? 2 : 1);
      format.mSampleRate = 48000;
      format.mFormatID = kAudioFormatLinearPCM;
      format.mFormatFlags = kAudioFormatFlagsNativeFloatPacked;
      if (!interleaved) {
        format.mFormatFlags |= kAudioFormatFlagIsNonInterleaved;
      }
      format.mBytesPerPacket = bytes;
      format.mFramesPerPacket = 1;
      format.mBytesPerFrame = bytes;
      format.mChannelsPerFrame = 2;
      format.mBitsPerChannel = 8 * sizeof(float);
      check(AudioUnitSetProperty(unit, kAudioUnitProperty_StreamFormat, scope, 0, &format,
                                 sizeof(format)), "Set AU stereo format");
    }
  }
  if (inputCount != 0) {
    connectInput(unit, kInputLevels);
  }
  check(AudioUnitInitialize(unit), "AudioUnitInitialize");
}

bool renderMatches(AudioUnit unit, const Float64 sampleTime, const float left, const float right,
                   const bool interleaved = false) {
  float output[2 * kFrames];
  std::fill_n(output, 2 * kFrames, std::numeric_limits<float>::quiet_NaN());
  struct StereoBufferList {
    UInt32 mNumberBuffers;
    AudioBuffer mBuffers[2];
  } buffers{};
  constexpr UInt32 channelBytes = kFrames * sizeof(float);
  buffers.mNumberBuffers = interleaved ? 1 : 2;
  buffers.mBuffers[0] = {interleaved ? 2u : 1u, interleaved ? 2 * channelBytes : channelBytes,
                         output};
  buffers.mBuffers[1] = {1, channelBytes, output + kFrames};
  AudioTimeStamp timestamp{};
  timestamp.mSampleTime = sampleTime;
  timestamp.mFlags = kAudioTimeStampSampleTimeValid;
  AudioUnitRenderActionFlags flags = 0;
  check(AudioUnitRender(unit, &flags, &timestamp, 0, kFrames,
                        reinterpret_cast<AudioBufferList *>(&buffers)), "AudioUnitRender");
  const float expected[] = {left, right};
  bool matches = true;
  for (unsigned channel = 0; channel < 2; ++channel) {
    const auto *samples = static_cast<const float *>(buffers.mBuffers[interleaved ? 0 : channel].mData);
    require(samples != nullptr, "AudioUnitRender returned a null audio buffer");
    for (unsigned frame = 0; frame < kFrames; ++frame) {
      const float sample = samples[interleaved ? (2 * frame + channel) : frame];
      require(std::isfinite(sample), "AudioUnitRender left samples unwritten or returned non-finite audio");
      matches = matches && std::abs(sample - expected[channel]) < 1.0e-4f;
    }
  }
  return matches;
}

Float64 verifyInputCallbackRemoval(AudioUnit unit, Float64 sampleTime) {
  std::promise<void> started;
  auto ready = started.get_future();
  OSStatus publishStatus = noErr;
  {
    std::atomic_bool stop{false};
    std::thread publisher([&] {
      const HostCallbackInfo callbacks{};
      const auto publish = [&] {
        return AudioUnitSetProperty(unit, kAudioUnitProperty_HostCallbacks, kAudioUnitScope_Global,
                                    0, &callbacks, sizeof(callbacks));
      };
      publishStatus = publish();
      started.set_value();
      while (publishStatus == noErr && !stop.load(std::memory_order_relaxed)) publishStatus = publish();
    });
    // Join before the referenced state is destroyed, including on assertion failure.
    const struct JoinPublisher {
      std::atomic_bool &stop;
      std::thread &thread;
      ~JoinPublisher() {
        stop.store(true, std::memory_order_relaxed);
        thread.join();
      }
    } joinPublisher{stop, publisher};
    ready.wait();

    for (unsigned attempt = 0; attempt < 256; ++attempt) {
      connectInput(unit, kReplacementLevels);
      require(renderMatches(unit, sampleTime, kReplacementLevels[0], kReplacementLevels[1], true),
              "The AU effect did not use the installed input callback");
      sampleTime += kFrames;

      const AURenderCallbackStruct removed{};
      check(AudioUnitSetProperty(unit, kAudioUnitProperty_SetRenderCallback, kAudioUnitScope_Input,
                                 0, &removed, sizeof(removed)), "Remove AU effect input callback");
      float samples[2 * kFrames]{};
      AudioBufferList output{1, {{2, sizeof(samples), samples}}};
      AudioTimeStamp timestamp{};
      timestamp.mSampleTime = sampleTime;
      timestamp.mFlags = kAudioTimeStampSampleTimeValid;
      AudioUnitRenderActionFlags flags = 0;
      require(AudioUnitRender(unit, &flags, &timestamp, 0, kFrames, &output) == kAudioUnitErr_NoConnection,
              "The AU effect reused a removed callback during a concurrent publication");
      sampleTime += kFrames;
    }
  }
  check(publishStatus, "Publish AU host callbacks concurrently");
  connectInput(unit, kReplacementLevels);
  return sampleTime;
}

NSDictionary *readState(AudioUnit unit) {
  CFPropertyListRef state = nullptr;
  UInt32 size = sizeof(state);
  check(AudioUnitGetProperty(unit, kAudioUnitProperty_ClassInfo, kAudioUnitScope_Global, 0,
                             &state, &size), "Save AU document state");
  id propertyList = CFBridgingRelease(state);
  require([propertyList isKindOfClass:[NSDictionary class]], "Expected an AU state dictionary");
  return propertyList;
}

NSDictionary *processorState(NSDictionary *state) {
  NSData *data = state[@"data"];
  require([data isKindOfClass:[NSData class]], "AU state is missing the processor document");
  id document = [NSJSONSerialization JSONObjectWithData:data options:0 error:nullptr];
  require([document isKindOfClass:[NSDictionary class]], "Invalid AU processor document");
  return document;
}

void verifyScheduledBypass(AudioUnit unit) {
  constexpr AudioUnitParameterID bypass = 0;
  check(AudioUnitSetParameter(unit, bypass, kAudioUnitScope_Global, 0, 1, 0),
        "Set stopped AU bypass");
  AudioUnitParameterEvent point{};
  point.parameter = bypass;
  point.scope = kAudioUnitScope_Global;
  point.eventType = kParameterEvent_Immediate;
  point.eventValues.immediate.bufferOffset = kFrames / 2;
  point.eventValues.immediate.value = 0;
  check(AudioUnitScheduleParameters(unit, &point, 1), "Schedule mid-block AU bypass");
  require([processorState(readState(unit))[@"masterBypass"] isEqualToNumber:@YES],
          "Reading stopped AU state applied the scheduled bypass before its sample offset");
}

void restoreState(AudioUnit unit, NSDictionary *state) {
  CFPropertyListRef saved = (__bridge CFPropertyListRef)state;
  check(AudioUnitSetProperty(unit, kAudioUnitProperty_ClassInfoFromDocument, kAudioUnitScope_Global,
                             0, &saved, sizeof(saved)), "Restore AU document state");
}

void restoreGain(AudioUnit unit) {
  NSMutableDictionary *state = [readState(unit) mutableCopy];
  NSMutableDictionary *document = [processorState(state) mutableCopy];
  document[@"pipelineA"] = @[@{ @"id": @1, @"name": @"Volume", @"type": @"VolumePlugin",
                               @"enabled": @YES, @"parameters": @{ @"vl": @(-12) } }];
  state[@"data"] =
      [NSJSONSerialization dataWithJSONObject:document options:0 error:nullptr];
  require(state[@"data"] != nil, "Could not write the effect's processor document");
  restoreState(unit, state);
  NSArray *plugins = processorState(readState(unit))[@"pipelineA"];
  require(plugins.count == 1 && [plugins[0][@"parameters"][@"vl"] isEqualToNumber:@(-12)],
          "The restored effect gain was not saved back to host state");
}

Class cocoaFactory(AudioUnit unit, NSURL *expectedBundleURL) {
  AudioUnitCocoaViewInfo info{};
  UInt32 size = sizeof(info);
  check(AudioUnitGetProperty(unit, kAudioUnitProperty_CocoaUI, kAudioUnitScope_Global, 0,
                             &info, &size), "Read AU Cocoa editor registration");
  NSURL *viewBundleURL = CFBridgingRelease(info.mCocoaAUViewBundleLocation);
  NSString *className = CFBridgingRelease(info.mCocoaAUViewClass[0]);
  require([viewBundleURL.path.stringByStandardizingPath
              isEqualToString:expectedBundleURL.path.stringByStandardizingPath],
          "AU Cocoa editor is not part of the component bundle");
  return [[NSBundle bundleWithURL:viewBundleURL] classNamed:className];
}

NSView *openEditor(AudioUnit unit, NSURL *expectedBundleURL) {
  id<AUCocoaUIBase> factory = [[cocoaFactory(unit, expectedBundleURL) alloc] init];
  NSView *view = [factory uiViewForAudioUnit:unit withSize:NSMakeSize(960, 700)];
  require(view != nil && view.frame.size.width > 0 && view.frame.size.height > 0,
          "AU Cocoa editor did not open");
  return view;
}

WKWebView *editorWebView(NSView *editor) {
  for (NSView *subview in editor.subviews) {
    if ([subview isKindOfClass:[WKWebView class]]) {
      return (WKWebView *)subview;
    }
  }
  throw std::runtime_error("AU Cocoa editor did not attach its WebView");
}

id runEditorScript(WKWebView *webView, NSString *script) {
  __block bool done = false;
  __block id result = nil;
  __block NSError *failure = nil;
  const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(30);
  while ((webView.URL == nil || webView.loading) && std::chrono::steady_clock::now() < deadline) {
    CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.015, false);
  }
  [webView callAsyncJavaScript:script arguments:@{} inFrame:nil inContentWorld:WKContentWorld.pageWorld
            completionHandler:^(id value, NSError *error) {
              result = value;
              failure = error;
              done = true;
            }];
  while (!done && std::chrono::steady_clock::now() < deadline) {
    CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.015, false);
  }
  require(done, "Timed out waiting for the AU editor script");
  if (failure != nil) {
    throw std::runtime_error(std::string("AU editor script failed: ") + failure.localizedDescription.UTF8String);
  }
  return result;
}

void verifyEditorSizing(NSView *editor, WKWebView *webView) {
  using effetune::vst::plugin::kDefaultEditorWidth;
  const CGFloat defaultWidth = kDefaultEditorWidth;
  NSScreen *screen = NSScreen.mainScreen;
  const CGFloat expectedWidth = screen ? std::min(defaultWidth, std::round(screen.visibleFrame.size.width))
                                        : defaultWidth;
  require(editor.frame.size.width == expectedWidth,
          "The AU Cocoa editor used a narrow host hint as its initial width");
  const auto checkColumnsFit = [&] {
    const NSSize layoutSize = editor.bounds.size;
    if (std::abs(layoutSize.width - std::max(editor.frame.size.width, defaultWidth)) >= 0.01 ||
        std::abs(webView.frame.size.width - layoutSize.width) >= 0.01 ||
        std::abs(webView.frame.size.height - layoutSize.height) >= 0.01) {
      throw std::runtime_error(std::string("The AU WebView lost the layout width needed for one column: frame ") +
                               NSStringFromSize(editor.frame.size).UTF8String + ", bounds " +
                               NSStringFromSize(layoutSize).UTF8String + ", WebView " +
                               NSStringFromSize(webView.frame.size).UTF8String);
    }
    const auto rendered = [editor convertRect:webView.frame toView:editor.superview];
    require(std::abs(NSWidth(rendered) - NSWidth(editor.frame)) < 0.01 &&
                std::abs(NSHeight(rendered) - NSHeight(editor.frame)) < 0.01,
            "The AU WebView did not fit the host's frame");
    NSString *script = [NSString stringWithUTF8String:R"JS(
      for (let attempt = 0; !window.app?.initialized && attempt < 100; ++attempt)
        await new Promise(resolve => setTimeout(resolve, 20));
      const sidebar = document.getElementById('pluginList');
      const column = document.querySelector('.pipeline-column');
      if (!sidebar || !column) return { fits: false, sidebarFound: !!sidebar, columnFound: !!column };
      // Ask WebKit to intersect the rendered panels with the viewport. Compare
      // widths so a panel can extend vertically while still fitting horizontally.
      return await new Promise(resolve => {
        const bounds = new Map();
        const observer = new IntersectionObserver(entries => {
          for (const entry of entries) {
            bounds.set(entry.target, {
              visible: entry.intersectionRect.width,
              total: entry.boundingClientRect.width
            });
          }
          if (!bounds.has(sidebar) || !bounds.has(column)) return;
          observer.disconnect();
          const sidebarBounds = bounds.get(sidebar);
          const columnBounds = bounds.get(column);
          const fits = [sidebarBounds, columnBounds].every(({ visible, total }) =>
            total > 0 && visible > 0 && visible + 1 >= total);
          resolve({ fits, sidebar: sidebarBounds, column: columnBounds });
        });
        observer.observe(sidebar);
        observer.observe(column);
      });
    )JS"];
    NSDictionary *result = runEditorScript(webView, script);
    if (![result[@"fits"] isEqualToNumber:@YES]) {
      throw std::runtime_error(std::string("The effect list and first column must fit: ") +
                               [[result description] UTF8String]);
    }
  };
  checkColumnsFit();
  const auto resize = [&](const NSSize size) {
    [editor setFrameSize:size];
    require(NSEqualSizes(editor.frame.size, size), "The AU editor did not accept the host's frame");
    checkColumnsFit();
  };
  resize(NSMakeSize(960, 560));
  resize(NSMakeSize(640, 480));
  resize(NSMakeSize(defaultWidth, 700));
}

void verifyEditorResizeHandle(NSView *editor, WKWebView *webView) {
  using effetune::vst::plugin::kMinimumEditorHeight;
  using effetune::vst::plugin::kMinimumEditorWidth;
  NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 960, 560)
                                                styleMask:NSWindowStyleMaskBorderless
                                                  backing:NSBackingStoreBuffered defer:YES];
  NSView *hostView = editor.superview;
  window.contentView = hostView;
  [editor setFrameSize:NSMakeSize(960, 560)];
  const NSPoint corner = NSMakePoint(NSMaxX(editor.bounds) - 4, NSMinY(editor.bounds) + 4);
  NSView *handle = [editor hitTest:[editor convertPoint:corner toView:hostView]];
  require(handle.superview == editor && handle != webView,
          "The AU resize handle did not receive input above the WebView");

  __block NSSize notifiedSize = NSZeroSize;
  NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
  id observer = [center addObserverForName:NSViewFrameDidChangeNotification object:editor
                                     queue:nil usingBlock:^(NSNotification *) {
    notifiedSize = editor.frame.size;
  }];
  const NSPoint start = [editor convertPoint:corner toView:nil];
  const auto mouseEvent = [&](NSEventType type, NSPoint point) {
    return [NSEvent mouseEventWithType:type location:point modifierFlags:0 timestamp:0
                         windowNumber:window.windowNumber context:nil eventNumber:0
                            clickCount:1 pressure:1];
  };
  [handle mouseDown:mouseEvent(NSEventTypeLeftMouseDown, start)];
  [handle mouseDragged:mouseEvent(NSEventTypeLeftMouseDragged,
                                  NSMakePoint(start.x - 120, start.y + 50))];
  const NSSize dragSize = editor.frame.size;
  const NSSize layoutSize = editor.bounds.size;
  const NSSize webViewSize = webView.frame.size;
  const bool sentFrameChange = NSEqualSizes(notifiedSize, dragSize);
  [handle mouseDragged:mouseEvent(NSEventTypeLeftMouseDragged,
                                  NSMakePoint(start.x - 960, start.y + 560))];
  const NSSize minimumSize = editor.frame.size;
  NSScreen *windowScreen = window.screen;
  NSScreen *screen = windowScreen != nil ? windowScreen : NSScreen.mainScreen;
  const auto limitToScreen = [&](NSSize size) {
    if (screen != nil) {
      size.width = std::min(size.width, std::floor(screen.visibleFrame.size.width));
      size.height = std::min(size.height, std::floor(screen.visibleFrame.size.height));
    }
    return size;
  };
  [center removeObserver:observer];
  window.contentView = nil;

  require(NSEqualSizes(dragSize, limitToScreen(NSMakeSize(840, 510))),
          "Dragging did not change the AU editor size");
  require(sentFrameChange, "The AU resize handle did not notify the host");
  if (std::abs(webViewSize.width - layoutSize.width) >= 0.01 ||
      std::abs(webViewSize.height - layoutSize.height) >= 0.01) {
    throw std::runtime_error(std::string("The AU WebView did not follow the resize handle: frame ") +
                             NSStringFromSize(webViewSize).UTF8String + ", editor bounds " +
                             NSStringFromSize(layoutSize).UTF8String);
  }
  require(NSEqualSizes(minimumSize, limitToScreen(NSMakeSize(kMinimumEditorWidth, kMinimumEditorHeight))),
          "The AU resize handle did not enforce the editor's minimum size");
}

void verifyTransportPosition(AudioUnit unit, WKWebView *webView, Float64 &sampleTime) {
  HostCallbackInfo callbacks{};
  callbacks.beatAndTempoProc = [](void *, Float64 *beat, Float64 *tempo) -> OSStatus {
    *beat = 8.0;
    *tempo = 100.0;
    return noErr;
  };
  const auto readTransport = [&] {
    check(AudioUnitSetProperty(unit, kAudioUnitProperty_HostCallbacks, kAudioUnitScope_Global,
                               0, &callbacks, sizeof(callbacks)), "Set AU transport callbacks");
    (void)renderMatches(unit, sampleTime, 0.0f, 0.0f, true);
    sampleTime += kFrames;
    id result = runEditorScript(webView, @"return (await window.__effetuneHostCall('host/getInfo')).hostTransport;");
    require([result isKindOfClass:[NSDictionary class]], "Missing AU transport data");
    return (NSDictionary *)result;
  };

  NSDictionary *transport = readTransport();
  require([transport[@"projectTimeSamples"] isEqualToNumber:@0],
          "The AU reported the render timestamp as the unknown project position");
  require([transport[@"tempoBpm"] isEqualToNumber:@100] && [transport[@"ppqPosition"] isEqualToNumber:@8],
          "The AU dropped host tempo or beat position when project time was absent");

  callbacks.transportStateProc = [](void *, Boolean *playing, Boolean *changed, Float64 *position,
                                    Boolean *cycling, Float64 *, Float64 *) -> OSStatus {
    *playing = false;
    *changed = false;
    *position = 96000.0;
    *cycling = false;
    return noErr;
  };
  transport = readTransport();
  require([transport[@"projectTimeSamples"] isEqualToNumber:@96000] &&
              [transport[@"playing"] isEqualToNumber:@NO],
          "The AU did not preserve the stopped host project position");
  callbacks = {};
  check(AudioUnitSetProperty(unit, kAudioUnitProperty_HostCallbacks, kAudioUnitScope_Global,
                             0, &callbacks, sizeof(callbacks)), "Clear AU transport callbacks");
}

void waitForWorker(std::future<void> worker, const char *timeoutMessage) {
  if (worker.wait_for(std::chrono::seconds(20)) != std::future_status::ready) {
    std::cerr << timeoutMessage << '\n';
    std::quick_exit(1);
  }
  worker.get();
}

void verifyReentrantListener(AudioUnit unit, WKWebView *webView) {
  struct Probe {
    unsigned calls = 0;
    std::exception_ptr failure;
  } probe;
  const auto listener = +[](void *context, AudioUnit source, AudioUnitPropertyID,
                            AudioUnitScope scope, AudioUnitElement element) noexcept {
    auto &probe = *static_cast<Probe *>(context);
    ++probe.calls;
    try {
      require(scope == kAudioUnitScope_Global && element == 0, "Wrong AU bypass listener scope");
      waitForWorker(std::async(std::launch::async, [source] {
        @autoreleasepool {
          require([processorState(readState(source))[@"masterBypass"] isEqualToNumber:@YES],
                  "The AU listener observed state before the bypass edit was committed");
          AudioUnitParameterInfo info{};
          UInt32 size = sizeof(info);
          check(AudioUnitGetProperty(source, kAudioUnitProperty_ParameterInfo,
                                     kAudioUnitScope_Global, 0, &info, &size),
                "Read AU parameter metadata during the bypass listener");
          require(info.cfNameString != nullptr, "The AU bypass parameter is missing a name");
          if ((info.flags & kAudioUnitParameterFlag_CFNameRelease) != 0) {
            CFRelease(info.cfNameString);
          }
        }
      }), "AU bypass listener blocked waiting for its worker to read state and metadata");
    } catch (...) {
      probe.failure = std::current_exception();
    }
  };
  constexpr auto property = kAudioUnitProperty_BypassEffect;
  check(AudioUnitAddPropertyListener(unit, property, listener, &probe), "Add AU bypass listener");
  try {
    (void)runEditorScript(webView, @"while (!window.app?.initialized) "
        "await new Promise(resolve => setTimeout(resolve, 20)); "
        "return await window.__effetuneHostCall('pipeline/masterBypass', { value: true });");
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(2);
    while (probe.calls == 0 && std::chrono::steady_clock::now() < deadline) {
      CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.015, false);
    }
  } catch (...) {
    (void)AudioUnitRemovePropertyListenerWithUserData(unit, property, listener, &probe);
    throw;
  }
  check(AudioUnitRemovePropertyListenerWithUserData(unit, property, listener, &probe),
        "Remove AU bypass listener");
  if (probe.failure) {
    std::rethrow_exception(probe.failure);
  }
  if (probe.calls != 1) {
    throw std::runtime_error("Expected one AU bypass notification, received " +
                             std::to_string(probe.calls));
  }
  (void)runEditorScript(webView, @"return await window.__effetuneHostCall('pipeline/masterBypass', { value: false });");
}

void verifyGestureReadback(AudioUnit unit, WKWebView *webView) {
  id opened = runEditorScript(webView, @"const target = {pipeline: 'A', pluginId: 83, "
      "pluginType: 'DCOffsetPlugin', parameterKey: 'of', elementIndex: 0}; "
      "await window.__effetuneHostCall('pipeline/rebuild', {pipeline: 'A', plugins: [{id: 83, "
      "type: 'DCOffsetPlugin', name: 'DC Offset', enabled: true, parameters: {of: 0.5}, "
      "wasmParams: [0.5], wasmParamsHash: 1104945464}]}); "
      "const edit = await window.__effetuneHostCall('automation/edit', {...target, normalized: 0.75}); "
      "if (!edit.bound) return false; "
      "return (await window.__effetuneHostCall('automation/beginGesture', {targets: [target]})).ok;");
  require([opened isEqual:@YES], "Could not open the bound AU offset gesture");
  NSNumber *slot = nil;
  for (NSDictionary *binding in processorState(readState(unit))[@"automation"][@"bindings"]) {
    if ([binding[@"pluginId"] isEqual:@83] && [binding[@"parameterKey"] isEqual:@"of"]) {
      slot = binding[@"slot"];
      break;
    }
  }
  require(slot != nil, "The AU offset gesture is missing its automation slot");
  const AudioUnitParameterID id = 0x10000u + slot.unsignedIntValue;
  const auto writeAndRead = [&] {
    check(AudioUnitSetParameter(unit, id, kAudioUnitScope_Global, 0, 0.25f, 0),
          "Restate the AU offset lane");
    float value = 0;
    check(AudioUnitGetParameter(unit, id, kAudioUnitScope_Global, 0, &value), "Read the AU offset lane");
    return value;
  };
  require(writeAndRead() == 0.75f, "AU readback lost the value held by the editor gesture");
  (void)runEditorScript(webView, @"return await window.__effetuneHostCall('automation/endGesture', "
      "{targets: [{pipeline: 'A', pluginId: 83, pluginType: 'DCOffsetPlugin', "
      "parameterKey: 'of', elementIndex: 0}]});");
  require(writeAndRead() == 0.25f, "AU readback ignored the first host edit after gesture release");

  // Allow the bound pipeline to become active before testing its actual output.
  for (int i = 0; i < 32; ++i) {
    CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.002, false);
    (void)renderMatches(unit, i * kFrames, 0.f, 0.f, true);
  }
  for (int slice = 0; slice < 2; ++slice) {
    AudioUnitParameterEvent event{};
    event.scope = kAudioUnitScope_Global;
    event.parameter = id;
    event.eventType = kParameterEvent_Ramped;
    event.eventValues.ramp = {-16 * slice, 32, .5f, .75f};
    check(AudioUnitScheduleParameters(unit, &event, 1), "Schedule DC offset ramp");
    float samples[32]{};
    AudioBufferList output{1, {{2, sizeof(samples), samples}}};
    AudioTimeStamp stamp{};
    stamp.mFlags = kAudioTimeStampSampleTimeValid;
    stamp.mSampleTime = 32 * kFrames + slice * 16;
    AudioUnitRenderActionFlags flags = 0;
    check(AudioUnitRender(unit, &flags, &stamp, 0, 16, &output), "Render DC offset ramp");
    for (int frame = 0; frame < 16; ++frame) {
      const float offset = (slice * 2 + frame / 8) * .125f;
      for (int ch = 0; ch < 2; ++ch)
        require(std::abs(samples[2 * frame + ch] - kReplacementLevels[ch] - offset) < 1e-5f,
                "Incorrect interpolated AU output across render slices");
    }
    float value = 0;
    check(AudioUnitGetParameter(unit, id, kAudioUnitScope_Global, 0, &value), "Read ramp endpoint");
    require(value == .625f + slice * .125f, "AU readback did not follow the rendered ramp");
  }
}

void verifyWorkerLifecycle(AudioComponent component, NSURL *url) {
  // Model a host waiting on its worker without servicing the main run loop.
  waitForWorker(std::async(std::launch::async, [component, url] {
    @autoreleasepool {
      const Unit instance{component};
      require(cocoaFactory(instance.handle, url) != Nil, "Worker could not read AU editor metadata");
      restoreState(instance.handle, readState(instance.handle));
      (void)processorState(readState(instance.handle));
    }
  }), "AU lifecycle blocked while the main thread waited on the host worker");
  CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.1, false);
}

void verifyMidiAudio(AudioUnit instrument, WKWebView *webView) {
  const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(30);
  Float64 sampleTime = 0;
  auto renderSilence = [&] {
    require(renderMatches(instrument, sampleTime, 0.0f, 0.0f),
            "The idle AU instrument did not render silence");
    sampleTime += kFrames;
    CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.015, false);
  };
  while ((webView.URL == nil || webView.loading) && std::chrono::steady_clock::now() < deadline) {
    renderSilence();
  }
  require(webView.URL != nil && !webView.loading, "The AU instrument editor did not finish loading");

  // The bundled SFZ parser provides a resident sine generator without an external sample file.
  NSString *script = [NSString stringWithUTF8String:R"JS(
    const pause = () => new Promise(resolve => setTimeout(resolve, 20));
    while (!window.app?.initialized) await pause();
    const player = window.audioManager.pipelineA.find(plugin =>
      plugin.constructor === window.SoundFontPlayerPlugin);
    if (!player) throw new Error('The default SoundFont Player is missing');
    const { parseSfz } = await import('./js/sfz/parser.js');
    const { prepareSfzSamples } = await import('./js/sfz/service.js');
    const parsed = await parseSfz({ selectedPath: 'au-smoke.sfz',
      readText: async () => '<region> sample=*sine key=60 ampeg_attack=0 ampeg_release=0.005',
      hasSample: async () => false });
    const { descriptor } = await prepareSfzSamples(parsed, null, null, 1024 * 1024);
    player.setWasmAsset(0, descriptor);
    for (;;) {
      const { state } = await window.__effetuneHostCall('pipeline/assetState', { pluginId: player.id, slot: 0 });
      if ((state & 0xff) === 3) return true;
      if ((state & 0xff) === 4) throw new Error('Native sine bank failed to load');
      await pause();
    }
  )JS"];
  __block bool ready = false;
  __block NSError *failure = nil;
  [webView callAsyncJavaScript:script arguments:@{} inFrame:nil inContentWorld:WKContentWorld.pageWorld
            completionHandler:^(id result, NSError *error) {
              ready = [result isEqual:@YES];
              failure = error;
            }];
  while (!ready && failure == nil && std::chrono::steady_clock::now() < deadline) {
    renderSilence();
  }
  if (failure != nil) {
    throw std::runtime_error(std::string("Could not prepare the AU MIDI fixture: ") +
                             failure.localizedDescription.UTF8String);
  }
  require(ready, "The AU MIDI sine bank did not become ready");
  renderSilence();

  check(MusicDeviceMIDIEvent(instrument, 0x90, 60, 100, 0), "Send instrument note-on");
  for (int block = 0; block < 8; ++block) {
    require(!renderMatches(instrument, sampleTime, 0.0f, 0.0f),
            "The held MIDI note did not produce instrument audio");
    sampleTime += kFrames;
  }
  for (unsigned event = 0; event < 1024; ++event)
    check(MusicDeviceMIDIEvent(instrument, 0xa0, 60, 25, 0), "Fill AU MIDI input");
  check(MusicDeviceMIDIEvent(instrument, 0x80, 60, 0, 0), "Send instrument note-off");
  for (int block = 0; block < 16; ++block) {
    (void)renderMatches(instrument, sampleTime, 0.0f, 0.0f);
    sampleTime += kFrames;
  }
  require(renderMatches(instrument, sampleTime, 0.0f, 0.0f), "The released MIDI note kept sounding");
}

void verifyComponent(const char *path) {
  [NSApplication sharedApplication];
  NSURL *url = [NSURL fileURLWithPath:[NSString stringWithUTF8String:path] isDirectory:YES];
  const std::unique_ptr<std::remove_pointer_t<CFBundleRef>, decltype(&CFRelease)> bundle{
      CFBundleCreate(nullptr, (__bridge CFURLRef)url), &CFRelease};
  require(bundle != nullptr && CFBundleLoadExecutable(bundle.get()), "Could not load AU bundle");
  const auto effectComponent = registerComponent(bundle.get(), "aufx", "Mxwr");
  const Unit effect{effectComponent};
  const Unit musicEffect{registerComponent(bundle.get(), "aumf", "Mxwr")};
  configure(musicEffect.handle, 1);
  check(MusicDeviceMIDIEvent(musicEffect.handle, 0x80, 60, 0, 0), "Route MIDI to the AU music effect");
  const Unit instrument{registerComponent(bundle.get(), "aumu", "Mxwi")};
  configure(effect.handle, 1, true);
  configure(instrument.handle, 0);
  verifyScheduledBypass(effect.handle);
  // Exercise the fresh effect before its UI installs the default pipeline.
  require(renderMatches(effect.handle, 0, kInputLevels[0], kInputLevels[1], true),
          "The AU effect did not pass through planar input to interleaved output");
  require([processorState(readState(effect.handle))[@"masterBypass"] isEqualToNumber:@NO],
          "AU state did not retain the bypass reached during render");
  connectInput(effect.handle, kReplacementLevels);
  setOffline(effect.handle, 1);
  require(renderMatches(effect.handle, kFrames, kReplacementLevels[0], kReplacementLevels[1], true),
          "The offline AU effect did not use the replacement input callback");
  setOffline(effect.handle, 0);
  auto sampleTime = verifyInputCallbackRemoval(effect.handle, 2 * kFrames);
  @autoreleasepool {
    __attribute__((objc_precise_lifetime)) NSView *hostView =
        [[NSView alloc] initWithFrame:NSMakeRect(0, 0, 1600, 1000)];
    __attribute__((objc_precise_lifetime)) NSView *effectEditor = openEditor(effect.handle, url);
    [hostView addSubview:effectEditor];
    WKWebView *effectWebView = editorWebView(effectEditor);
    verifyEditorSizing(effectEditor, effectWebView);
    verifyEditorResizeHandle(effectEditor, effectWebView);
    verifyTransportPosition(effect.handle, effectWebView, sampleTime);
    verifyReentrantListener(effect.handle, effectWebView);
    verifyGestureReadback(effect.handle, effectWebView);
    __attribute__((objc_precise_lifetime)) NSView *editor = openEditor(instrument.handle, url);
    verifyMidiAudio(instrument.handle, editorWebView(editor));
  }
  verifyWorkerLifecycle(effectComponent, url);
  restoreGain(effect.handle);
  constexpr float gain = 0.25118864f;
  const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(30);
  for (; std::chrono::steady_clock::now() < deadline; sampleTime += kFrames) {
    if (renderMatches(effect.handle, sampleTime, gain * kReplacementLevels[0],
                      gain * kReplacementLevels[1], true)) {
      check(AudioUnitUninitialize(instrument.handle), "Uninitialize AU instrument");
      check(AudioUnitUninitialize(effect.handle), "Uninitialize AU effect");
      return;
    }
    CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.025, false);
  }
  throw std::runtime_error("The AU effect did not render the restored -12 dB gain");
}

} // namespace

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    try {
      require(argc == 2, "Usage: effetune_au_smoke <bundle.component>");
      verifyComponent(argv[1]);
      std::cout << "AU effect and instrument smoke passed\n";
      return 0;
    } catch (const std::exception &failure) {
      std::cerr << failure.what() << '\n';
      return 1;
    }
  }
}
