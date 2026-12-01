#include "cocoa_view.h"

#include "../editor_size.h"
#include "pluginterfaces/gui/iplugview.h"
#include "pluginterfaces/vst/ivsteditcontroller.h"

#import <AudioUnit/AUCocoaUIView.h>
#import <Cocoa/Cocoa.h>

#include <cmath>
#include <utility>

namespace {

Steinberg::ViewRect editorRect(NSSize size) {
  using effetune::vst::plugin::scaleEditorDimension;
  return {0, 0, scaleEditorDimension(1, size.width), scaleEditorDimension(1, size.height)};
}

bool hasEditorSize(NSSize size) {
  return std::isfinite(size.width) && std::isfinite(size.height) &&
         size.width > 0 && size.height > 0;
}

} // namespace

@interface FrieveMixwrightAUView : NSView
- (instancetype)initWithController:(Steinberg::Vst::IEditController *)controller
                     preferredSize:(NSSize)size;
@end

@implementation FrieveMixwrightAUView {
  Steinberg::IPtr<Steinberg::Vst::IEditController> controller_;
  Steinberg::IPtr<Steinberg::IPlugView> editor_;
  bool attached_;
}

- (instancetype)initWithController:(Steinberg::Vst::IEditController *)controller
                     preferredSize:(NSSize)size {
  auto editor = Steinberg::owned(controller->createView(Steinberg::Vst::ViewType::kEditor));
  Steinberg::ViewRect rect{};
  if (!editor || editor->getSize(&rect) != Steinberg::kResultOk) {
    return nil;
  }
  if (hasEditorSize(size)) {
    auto preferred = editorRect(size);
    if (editor->checkSizeConstraint(&preferred) == Steinberg::kResultOk) {
      rect = preferred;
    }
  }
  self = [super initWithFrame:NSMakeRect(0, 0, rect.getWidth(), rect.getHeight())];
  if (self != nil) {
    controller_ = controller;
    editor_ = std::move(editor);
    editor_->onSize(&rect);
    if (![self attachEditor]) {
      return nil;
    }
  }
  return self;
}

- (BOOL)attachEditor {
  if (editor_ && !attached_) {
    attached_ = editor_->attached((__bridge void *)self, Steinberg::kPlatformTypeNSView) ==
                Steinberg::kResultOk;
  }
  return attached_;
}

- (void)detachEditor {
  if (attached_) {
    attached_ = false;
    editor_->removed();
  }
}

- (void)viewDidMoveToSuperview {
  [super viewDidMoveToSuperview];
  if (self.superview != nil) {
    [self attachEditor];
  } else {
    [self detachEditor];
  }
}

- (void)setFrameSize:(NSSize)size {
  [super setFrameSize:size];
  if (editor_ && hasEditorSize(size)) {
    auto rect = editorRect(size);
    editor_->onSize(&rect);
  }
}

- (void)dealloc {
  [self detachEditor];
}
@end

@interface FrieveMixwrightAUViewFactory : NSObject <AUCocoaUIBase>
@end

@implementation FrieveMixwrightAUViewFactory
- (unsigned)interfaceVersion {
  return 0;
}

- (NSView *)uiViewForAudioUnit:(AudioUnit)unit withSize:(NSSize)size {
  if (unit == nullptr || ![NSThread isMainThread]) {
    return nil;
  }
  Steinberg::Vst::IEditController *controller = nullptr;
  UInt32 propertySize = sizeof(controller);
  if (AudioUnitGetProperty(unit, effetune::au::kEditorControllerProperty, kAudioUnitScope_Global,
                           0, &controller, &propertySize) != noErr ||
      propertySize != sizeof(controller) || controller == nullptr) {
    return nil;
  }
  return [[FrieveMixwrightAUView alloc] initWithController:controller preferredSize:size];
}
@end

namespace effetune::au {

OSStatus getCocoaViewInfo(AudioUnitCocoaViewInfo &info) {
  @autoreleasepool {
    const Class factory = [FrieveMixwrightAUViewFactory class];
    NSURL *url = [NSBundle bundleForClass:factory].bundleURL;
    if (url == nil) {
      return kAudioUnitErr_InvalidProperty;
    }
    info = {(__bridge_retained CFURLRef)url, {(__bridge_retained CFStringRef)NSStringFromClass(factory)}};
    return noErr;
  }
}

} // namespace effetune::au
