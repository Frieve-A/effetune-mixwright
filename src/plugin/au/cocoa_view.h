#pragma once

#include <AudioToolbox/AudioToolbox.h>

namespace effetune::au {

// The Cocoa factory reads a borrowed IEditController pointer from its audio unit.
inline constexpr AudioUnitPropertyID kEditorControllerProperty = 'MxEC';

OSStatus getCocoaViewInfo(AudioUnitCocoaViewInfo &info);

} // namespace effetune::au
