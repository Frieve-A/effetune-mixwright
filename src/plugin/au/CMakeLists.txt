add_library(effetune_au MODULE audio_unit.mm au_properties.mm cocoa_view.mm render_engine.cpp
  "${public_sdk_SOURCE_DIR}/source/common/memorystream.cpp")
target_compile_features(effetune_au PRIVATE cxx_std_20)
target_compile_options(effetune_au PRIVATE $<$<COMPILE_LANGUAGE:OBJCXX>:-fobjc-arc>)
target_link_libraries(effetune_au PRIVATE sdk sdk_hosting effetune_engine
  "-framework AudioUnit" "-framework AudioToolbox" "-framework CoreAudio"
  "-framework Cocoa" "-framework WebKit")
math(EXPR au_version
  "(${PROJECT_VERSION_MAJOR} << 16) | (${PROJECT_VERSION_MINOR} << 8) | ${PROJECT_VERSION_PATCH}")
set_target_properties(effetune_au PROPERTIES
  OBJCXX_STANDARD 20 OBJCXX_STANDARD_REQUIRED YES
  BUNDLE YES BUNDLE_EXTENSION component
  OUTPUT_NAME "${EFFETUNE_PLUGIN_PACKAGE_NAME}"
  LIBRARY_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/AU/$<CONFIG>"
  MACOSX_BUNDLE_INFO_PLIST "${CMAKE_CURRENT_SOURCE_DIR}/Info.plist.in")

set(au_resources "${CMAKE_BINARY_DIR}/AU/$<CONFIG>/${EFFETUNE_PLUGIN_PACKAGE_NAME}.component/Contents/Resources")
set(au_stamp "${CMAKE_CURRENT_BINARY_DIR}/$<CONFIG>/bundle.stamp")
add_custom_command(OUTPUT "${au_stamp}"
  COMMAND "${CMAKE_COMMAND}" -E make_directory "${au_resources}" "${CMAKE_CURRENT_BINARY_DIR}/$<CONFIG>"
  COMMAND "${CMAKE_COMMAND}" -E rm -rf "${au_resources}/webview"
  COMMAND "${CMAKE_COMMAND}" -E copy_directory "${effetune_webview_assets}" "${au_resources}/webview"
  COMMAND "${CMAKE_COMMAND}" -E copy_if_different "${PROJECT_SOURCE_DIR}/THIRD-PARTY-NOTICES.txt" "${au_resources}"
  COMMAND /usr/bin/codesign --force --sign - "$<TARGET_BUNDLE_DIR:effetune_au>"
  COMMAND "${CMAKE_COMMAND}" -E touch "${au_stamp}"
  DEPENDS effetune_au "${effetune_webview_assets}/.stamp" "${PROJECT_SOURCE_DIR}/THIRD-PARTY-NOTICES.txt"
          "${CMAKE_CURRENT_SOURCE_DIR}/Info.plist.in"
  COMMENT "Bundling the Mixwright Audio Unit editor and signing the component"
  VERBATIM)
add_custom_target(effetune_au_bundle ALL DEPENDS "${au_stamp}")
add_dependencies(effetune_au_bundle effetune_ui_assets)
