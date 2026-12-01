add_executable(effetune_vst_unit_tests unit/engine_tests.cpp)
target_link_libraries(effetune_vst_unit_tests PRIVATE effetune_engine)
target_compile_features(effetune_vst_unit_tests PRIVATE cxx_std_20)

if(MSVC)
  target_compile_options(effetune_vst_unit_tests PRIVATE /W4 /WX /utf-8)
else()
  target_compile_options(effetune_vst_unit_tests PRIVATE -Wall -Wextra -Wpedantic -Werror)
endif()

add_test(NAME effetune_vst_unit_tests COMMAND effetune_vst_unit_tests)

add_executable(effetune_upstream_integration_tests unit/upstream_integration_tests.cpp)
target_link_libraries(effetune_upstream_integration_tests PRIVATE effetune_engine)
target_include_directories(effetune_upstream_integration_tests PRIVATE
  "${EFFETUNE_UPSTREAM_SOURCE_DIR}/dsp/core"
  "${EFFETUNE_UPSTREAM_SOURCE_DIR}/dsp/generated/cpp")
target_compile_features(effetune_upstream_integration_tests PRIVATE cxx_std_20)
if(MSVC)
  target_compile_options(effetune_upstream_integration_tests PRIVATE /W4 /WX /utf-8)
else()
  target_compile_options(effetune_upstream_integration_tests PRIVATE -Wall -Wextra -Wpedantic -Werror)
endif()
add_test(NAME effetune_upstream_integration_tests COMMAND effetune_upstream_integration_tests)
set_tests_properties(effetune_upstream_integration_tests PROPERTIES TIMEOUT 600)

add_executable(effetune_automation_binding_tests unit/automation_binding_tests.cpp)
target_link_libraries(effetune_automation_binding_tests PRIVATE effetune_engine)
target_compile_features(effetune_automation_binding_tests PRIVATE cxx_std_20)
if(MSVC)
  target_compile_options(effetune_automation_binding_tests PRIVATE /W4 /WX /utf-8)
else()
  target_compile_options(effetune_automation_binding_tests PRIVATE
    -Wall -Wextra -Wpedantic -Werror)
endif()
add_test(NAME effetune_automation_binding_tests COMMAND effetune_automation_binding_tests)

add_executable(effetune_automation_scheduler_tests
  unit/automation_scheduler_tests.cpp)
target_link_libraries(effetune_automation_scheduler_tests PRIVATE effetune_engine)
target_compile_features(effetune_automation_scheduler_tests PRIVATE cxx_std_20)
if(MSVC)
  target_compile_options(effetune_automation_scheduler_tests PRIVATE /W4 /WX /utf-8)
else()
  target_compile_options(effetune_automation_scheduler_tests PRIVATE
    -Wall -Wextra -Wpedantic -Werror)
endif()
add_test(NAME effetune_automation_scheduler_tests
  COMMAND effetune_automation_scheduler_tests)

add_executable(effetune_engine_batch_tests unit/engine_batch_tests.cpp)
target_link_libraries(effetune_engine_batch_tests PRIVATE effetune_engine)
target_compile_features(effetune_engine_batch_tests PRIVATE cxx_std_20)
if(MSVC)
  target_compile_options(effetune_engine_batch_tests PRIVATE /W4 /WX /utf-8)
else()
  target_compile_options(effetune_engine_batch_tests PRIVATE
    -Wall -Wextra -Wpedantic -Werror)
endif()
add_test(NAME effetune_engine_batch_tests COMMAND effetune_engine_batch_tests)

add_executable(effetune_automation_parameter_bank_tests
  unit/automation_parameter_bank_tests.cpp
  ${PROJECT_SOURCE_DIR}/src/plugin/automation_parameters.cpp)
target_link_libraries(effetune_automation_parameter_bank_tests PRIVATE sdk effetune_engine)
if(APPLE)
  # The SDK's string and UUID helpers use CoreFoundation on macOS.
  target_link_libraries(effetune_automation_parameter_bank_tests PRIVATE
    "-framework CoreFoundation")
endif()
target_include_directories(effetune_automation_parameter_bank_tests PRIVATE
  ${PROJECT_SOURCE_DIR}/src)
target_compile_features(effetune_automation_parameter_bank_tests PRIVATE cxx_std_20)
if(MSVC)
  target_compile_options(effetune_automation_parameter_bank_tests PRIVATE /W4 /WX /utf-8)
else()
  target_compile_options(effetune_automation_parameter_bank_tests PRIVATE
    -Wall -Wextra -Wpedantic -Werror)
endif()
add_test(NAME effetune_automation_parameter_bank_tests
  COMMAND effetune_automation_parameter_bank_tests)

add_executable(effetune_resampler_tests audio/resampler_tests.cpp)
target_link_libraries(effetune_resampler_tests PRIVATE effetune_engine)
target_compile_features(effetune_resampler_tests PRIVATE cxx_std_20)
if(MSVC)
  target_compile_options(effetune_resampler_tests PRIVATE /W4 /WX /utf-8)
else()
  target_compile_options(effetune_resampler_tests PRIVATE -Wall -Wextra -Wpedantic -Werror)
endif()
add_test(NAME effetune_resampler_tests COMMAND effetune_resampler_tests)

add_executable(effetune_file_exchange_tests
  unit/file_exchange_tests.cpp
  ${PROJECT_SOURCE_DIR}/src/plugin/native_file_dialog.cpp
  ${PROJECT_SOURCE_DIR}/src/plugin/native_file_dialog.h)
target_include_directories(effetune_file_exchange_tests PRIVATE ${PROJECT_SOURCE_DIR}/src)
target_compile_features(effetune_file_exchange_tests PRIVATE cxx_std_20)
if(MSVC)
  target_compile_options(effetune_file_exchange_tests PRIVATE /W4 /WX /utf-8)
  target_link_libraries(effetune_file_exchange_tests PRIVATE ole32)
else()
  target_compile_options(effetune_file_exchange_tests PRIVATE -Wall -Wextra -Wpedantic -Werror)
  if(APPLE)
    target_link_libraries(effetune_file_exchange_tests PRIVATE "-framework Cocoa")
  endif()
endif()
add_test(NAME effetune_file_exchange_tests COMMAND effetune_file_exchange_tests)

if(WIN32 AND TARGET effetune_plugin)
  add_executable(effetune_now_playing_metadata_tests
    unit/now_playing_metadata_tests.cpp
    ${vst3sdk_SOURCE_DIR}/public.sdk/source/vst/vstsinglecomponenteffect.cpp
    ${PROJECT_SOURCE_DIR}/src/plugin/automation_parameters.cpp
    ${PROJECT_SOURCE_DIR}/src/plugin/external_url.cpp
    ${PROJECT_SOURCE_DIR}/src/plugin/native_file_dialog.cpp
    ${PROJECT_SOURCE_DIR}/src/plugin/plugin_processor.cpp
    ${PROJECT_SOURCE_DIR}/src/plugin/plugin_view.cpp
    ${PROJECT_SOURCE_DIR}/src/bridge/webview_host.cpp)
  target_link_libraries(effetune_now_playing_metadata_tests PRIVATE
    sdk sdk_hosting effetune_engine user32 ole32 shell32 shlwapi)
  target_include_directories(effetune_now_playing_metadata_tests PRIVATE
    ${PROJECT_SOURCE_DIR}/src
    ${EFFETUNE_UPSTREAM_SOURCE_DIR}/dsp/core)
  target_compile_features(effetune_now_playing_metadata_tests PRIVATE cxx_std_20)
  target_compile_options(effetune_now_playing_metadata_tests PRIVATE /W4 /WX /utf-8)
  add_test(NAME effetune_now_playing_metadata_tests
    COMMAND effetune_now_playing_metadata_tests)
  set_tests_properties(effetune_now_playing_metadata_tests PROPERTIES TIMEOUT 120)

  add_executable(effetune_plugin_processing_lifecycle_tests
    unit/plugin_processing_lifecycle_tests.cpp
    ${vst3sdk_SOURCE_DIR}/public.sdk/source/vst/hosting/eventlist.cpp
    ${vst3sdk_SOURCE_DIR}/public.sdk/source/vst/hosting/parameterchanges.cpp
    ${vst3sdk_SOURCE_DIR}/public.sdk/source/vst/vstsinglecomponenteffect.cpp
    ${PROJECT_SOURCE_DIR}/src/plugin/automation_parameters.cpp
    ${PROJECT_SOURCE_DIR}/src/plugin/external_url.cpp
    ${PROJECT_SOURCE_DIR}/src/plugin/native_file_dialog.cpp
    ${PROJECT_SOURCE_DIR}/src/plugin/plugin_processor.cpp
    ${PROJECT_SOURCE_DIR}/src/plugin/plugin_view.cpp
    ${PROJECT_SOURCE_DIR}/src/bridge/webview_host.cpp)
  target_link_libraries(effetune_plugin_processing_lifecycle_tests PRIVATE
    sdk effetune_engine user32 ole32 shell32 shlwapi)
  target_include_directories(effetune_plugin_processing_lifecycle_tests PRIVATE
    ${PROJECT_SOURCE_DIR}/src
    ${EFFETUNE_UPSTREAM_SOURCE_DIR}/dsp/core)
  target_compile_features(effetune_plugin_processing_lifecycle_tests PRIVATE cxx_std_20)
  target_compile_definitions(effetune_plugin_processing_lifecycle_tests PRIVATE
    EFFETUNE_PROCESSOR_TEST_HOOKS=1)
  target_compile_options(effetune_plugin_processing_lifecycle_tests PRIVATE /W4 /WX /utf-8)
  add_test(NAME effetune_plugin_processing_lifecycle_tests
    COMMAND effetune_plugin_processing_lifecycle_tests)

  add_executable(effetune_plugin_view_scaling_tests
    unit/plugin_view_scaling_tests.cpp)
  target_link_libraries(effetune_plugin_view_scaling_tests PRIVATE sdk)
  target_include_directories(effetune_plugin_view_scaling_tests PRIVATE
    ${PROJECT_SOURCE_DIR}/src)
  target_compile_features(effetune_plugin_view_scaling_tests PRIVATE cxx_std_20)
  target_compile_options(effetune_plugin_view_scaling_tests PRIVATE /W4 /WX /utf-8)
  add_dependencies(effetune_plugin_view_scaling_tests effetune_plugin)
  add_test(NAME effetune_plugin_view_scaling_tests
    COMMAND effetune_plugin_view_scaling_tests $<TARGET_FILE:effetune_plugin>)
endif()

if(WIN32 AND TARGET effetune_ui_assets)
  add_library(effetune_webview_loader_fixture SHARED
    webview/webview_loader_fixture.cpp
    webview/webview_loader_fixture.def)
  target_link_libraries(effetune_webview_loader_fixture PRIVATE effetune_choc)
  target_compile_features(effetune_webview_loader_fixture PRIVATE cxx_std_20)
  target_compile_options(effetune_webview_loader_fixture PRIVATE /W4 /WX /utf-8)

  add_executable(effetune_webview_initialisation_tests
    webview/webview_initialisation_tests.cpp)
  target_link_libraries(effetune_webview_initialisation_tests PRIVATE
    effetune_choc user32 ole32 shell32 shlwapi)
  target_compile_features(effetune_webview_initialisation_tests PRIVATE cxx_std_20)
  target_compile_options(effetune_webview_initialisation_tests PRIVATE /W4 /WX /utf-8)
  target_compile_definitions(effetune_webview_initialisation_tests PRIVATE
    EFFETUNE_WEBVIEW_LOADER_FIXTURE="$<TARGET_FILE:effetune_webview_loader_fixture>")
  add_dependencies(effetune_webview_initialisation_tests effetune_webview_loader_fixture)
  add_test(NAME effetune_webview_initialisation_tests COMMAND effetune_webview_initialisation_tests)
  set_tests_properties(effetune_webview_initialisation_tests PROPERTIES TIMEOUT 120)

  add_executable(effetune_webview_smoke
    webview/webview_smoke.cpp
    ${PROJECT_SOURCE_DIR}/src/bridge/webview_host.cpp
    ${PROJECT_SOURCE_DIR}/src/bridge/webview_host.h)
  target_link_libraries(effetune_webview_smoke PRIVATE effetune_engine effetune_choc user32 ole32 shell32 shlwapi)
  target_include_directories(effetune_webview_smoke PRIVATE ${PROJECT_SOURCE_DIR}/src)
  target_compile_features(effetune_webview_smoke PRIVATE cxx_std_20)
  target_compile_definitions(effetune_webview_smoke PRIVATE
    EFFETUNE_WEBVIEW_ASSET_DIR="${CMAKE_BINARY_DIR}/webview-assets")
  target_compile_options(effetune_webview_smoke PRIVATE /W4 /WX /utf-8)
  add_dependencies(effetune_webview_smoke effetune_ui_assets)
  add_test(NAME effetune_webview_smoke COMMAND "${EFFETUNE_NODE_EXECUTABLE}"
    "${PROJECT_SOURCE_DIR}/tests/webview/run-smoke.mjs" "$<TARGET_FILE:effetune_webview_smoke>")
  # Local runs have taken under four minutes, including concurrent analysis.
  # Leave at least ten times that upper bound, including child-process cleanup.
  set_tests_properties(effetune_webview_smoke PROPERTIES TIMEOUT 2400)
endif()

if(TARGET effetune_ui_assets)
  add_test(NAME effetune_vst_upstream_ui_tests
    COMMAND "${EFFETUNE_NODE_EXECUTABLE}"
            "${PROJECT_SOURCE_DIR}/tests/esm/vst-upstream-ui.test.mjs"
            --assets "${CMAKE_BINARY_DIR}/webview-assets")
  add_test(NAME effetune_vst_audio_manager_tests
    COMMAND "${EFFETUNE_NODE_EXECUTABLE}" --test
            "${PROJECT_SOURCE_DIR}/tests/esm/vst-audio-manager.test.mjs")
  add_test(NAME effetune_ui_asset_contract
    COMMAND "${EFFETUNE_NODE_EXECUTABLE}"
            "${PROJECT_SOURCE_DIR}/tools/verify-ui-assets.mjs"
            --assets "${CMAKE_BINARY_DIR}/webview-assets"
            --source "${EFFETUNE_UPSTREAM_SOURCE_DIR}")
endif()

if(TARGET effetune_plugin_bundle_assets)
  add_test(NAME effetune_vst3_ui_asset_contract
    COMMAND "${EFFETUNE_NODE_EXECUTABLE}"
            "${PROJECT_SOURCE_DIR}/tools/verify-ui-assets.mjs"
            --assets
            "${CMAKE_BINARY_DIR}/VST3/$<CONFIG>/${EFFETUNE_PLUGIN_PACKAGE_NAME}.vst3/Contents/Resources/webview"
            --source "${EFFETUNE_UPSTREAM_SOURCE_DIR}")
endif()

if(APPLE AND TARGET effetune_plugin)
  add_test(NAME effetune_macos_bundle_info
    COMMAND "${CMAKE_COMMAND}"
            "-DBUNDLE_PATH=$<TARGET_BUNDLE_DIR:effetune_plugin>"
            "-DEXPECTED_EXECUTABLE=${EFFETUNE_PLUGIN_PACKAGE_NAME}"
            "-DEXPECTED_IDENTIFIER=com.frieve.effetune.plugin"
            "-DEXPECTED_VERSION=${PROJECT_VERSION}"
            -P "${CMAKE_CURRENT_SOURCE_DIR}/cmake/verify_macos_bundle_info.cmake")
endif()

if(APPLE AND TARGET effetune_au_bundle)
  add_executable(effetune_au_smoke audio/au_smoke.mm)
  set_target_properties(effetune_au_smoke PROPERTIES
    OBJCXX_STANDARD 20 OBJCXX_STANDARD_REQUIRED YES)
  target_compile_options(effetune_au_smoke PRIVATE -fobjc-arc -Wall -Wextra -Wpedantic -Werror)
  target_link_libraries(effetune_au_smoke PRIVATE
    "-framework AudioToolbox" "-framework Cocoa" "-framework WebKit")
  add_dependencies(effetune_au_smoke effetune_au_bundle)
  add_test(NAME effetune_au_smoke
    COMMAND effetune_au_smoke $<TARGET_BUNDLE_DIR:effetune_au>)
  set_tests_properties(effetune_au_smoke PROPERTIES TIMEOUT 300)
endif()

if(WIN32 AND TARGET validator AND TARGET effetune_plugin)
  add_test(NAME effetune_vst3_validator
    COMMAND $<TARGET_FILE:validator>
            "${CMAKE_BINARY_DIR}/VST3/$<CONFIG>/${EFFETUNE_PLUGIN_PACKAGE_NAME}.vst3")
  set_tests_properties(effetune_vst3_validator PROPERTIES TIMEOUT 120)
elseif(APPLE AND TARGET validator AND TARGET effetune_plugin)
  add_test(NAME effetune_vst3_validator
    COMMAND $<TARGET_FILE:validator> $<TARGET_BUNDLE_DIR:effetune_plugin>)
  set_tests_properties(effetune_vst3_validator PROPERTIES TIMEOUT 120)
endif()

add_executable(effetune_sfz_library_tests unit/sfz_library_tests.cpp)
target_link_libraries(effetune_sfz_library_tests PRIVATE effetune_engine)
target_compile_features(effetune_sfz_library_tests PRIVATE cxx_std_20)
if(MSVC)
  target_compile_options(effetune_sfz_library_tests PRIVATE /W4 /WX /utf-8)
else()
  target_compile_options(effetune_sfz_library_tests PRIVATE -Wall -Wextra -Wpedantic -Werror)
endif()
add_test(NAME effetune_sfz_library_tests COMMAND effetune_sfz_library_tests)
set_tests_properties(effetune_sfz_library_tests PROPERTIES TIMEOUT 1200)
