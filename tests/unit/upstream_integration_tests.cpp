#include "bridge/backup_export.h"
#include "bridge/message_router.h"
#include "engine/engine_host.h"
#include "engine/output_analyzers.h"
#include "engine/frequency_preview.h"
#include "engine.h"
#include "BassManagementPluginParams.h"
#include "OscilloscopePluginParams.h"
#include "PhaseSelectEqPluginParams.h"
#include "AnalogMeterPluginParams.h"
#include "RhythmAnalyzerPluginParams.h"
#include "SwingPluginParams.h"
#include "TonalBalanceEQPluginParams.h"
#include "FiveBandPEQPluginParams.h"
#include "JustIntonationPluginParams.h"
#include "TubeSimulatorPluginParams.h"
#include "NoteSpectrogramPluginParams.h"
#include "TuningMeterPluginParams.h"
#include "SpeakerVirtualizerPluginParams.h"
#include "SFZNotePlayerPluginParams.h"
#include "SoundFontPlayerPluginParams.h"
#include "../../external/effetune/dsp/plugins/others/sfz_note_player/bank.h"
#include "../../external/effetune/dsp/plugins/others/soundfont_player/sf2_fixture.h"
#include <bit>
#include "allocation_guard.h"
#include <choc/memory/choc_Base64.h>

#include <array>
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <iterator>
#include <limits>
#include <stdexcept>
#include <thread>
#include <unordered_set>

namespace effetune::vst {
class EngineHostTestAccess {
public:
  static bool processRawTelemetry(EngineHost &host, std::uint32_t logicalId,
                                  float *audio, double time) {
    return host.engine_->processInstance(host.resolveInstance(logicalId), audio, 2, 1024, time) == ET_OK;
  }
  static std::uint32_t readRawTelemetry(EngineHost &host, std::span<std::uint8_t> output) {
    std::uint32_t dropped = 0;
    return host.engine_->readTelemetry(output.data(), static_cast<std::uint32_t>(output.size()), &dropped);
  }
  static bool analysisSource(const EngineHost &host, std::uint32_t consumer,
                             std::uint32_t producer) {
    const auto found = host.instances_.find(consumer);
    return found != host.instances_.end() &&
        found->second.analysisSource == (producer == 0 ? 0 : host.resolveInstance(producer));
  }
  static void invalidateCachedBank(EngineHost &host, const std::uint32_t logicalId) {
    host.assets_.at(static_cast<std::uint64_t>(logicalId) << 32u).asset.payload.at(0) = 0;
  }
  static std::uint32_t cachedBankChannels(const EngineHost &host, const std::uint32_t logicalId) {
    return host.assets_.at(static_cast<std::uint64_t>(logicalId) << 32u).asset.processingChannels;
  }
  static std::uint32_t midiState(const EngineHost &host, const std::uint32_t logicalId) {
    return host.engine_->instanceMidiState(host.resolveInstance(logicalId));
  }
};
}

namespace {
using namespace effetune::vst;
void expect(bool value, const char *message) { if (!value) throw std::runtime_error(message); }

template <typename Params> auto packedFixtureArray(const Params &params) {
  return std::bit_cast<std::array<float, Params::kFloatCount>>(params);
}

template <typename Params> std::vector<float> packedFixture(const Params &params) {
  const auto values = packedFixtureArray(params);
  return {values.begin(), values.end()};
}

effetune::generated::SFZNotePlayerPluginParams sfzDefaults() {
  return {.5f, -30, 3, 28, 91, 32, 0, 100, 0, 0, 1, 1, 1, 0, 18, 0, 0, -1, 100, 0, -1};
}

std::uint32_t u32(const std::uint8_t *data) {
  std::uint32_t result;
  std::memcpy(&result, data, sizeof(result));
  return result;
}
float f32(const std::uint8_t *data) {
  float result;
  std::memcpy(&result, data, sizeof(result));
  return result;
}

void testDeferredBassLatency() {
  auto engine = std::make_unique<EngineHost>();
  std::string error;
  expect(engine->prepare(48000, 2, 64, EngineHost::kDefaultTelemetryBytes, &error), "prepare bass");
  effetune::generated::BassManagementPluginParams params{};
  std::fill_n(params.frequencies, 16, 80.0f);
  std::fill_n(params.slopes, 16, 24.0f);
  params.lfeFrequency = 120;
  params.lfeSlope = 24;
  const auto packed = [&] { return packedFixtureArray(params); };
  RuntimePlugin runtime;
  runtime.logicalId = 7;
  runtime.type = "BassManagementPlugin";
  runtime.paramsHash = params.kHash;
  runtime.packedParameters = packedFixture(params);
  PipelineState pipeline;
  pipeline.plugins = {PluginState{7, "BassManagement", true}};
  expect(engine->rebuild(pipeline, {runtime}, &error), "rebuild bass");
  std::array<float, 64> left{}, right{};
  float *channels[]{left.data(), right.data()};
  const auto render = [&] {
    effetune::allocation_guard::Scope guard;
    return engine->tryProcessBlock(channels, 2, 64, 0, false);
  };
  for (int block = 0; block < 12; ++block) expect(render(), "warm bass");
  for (const auto setting : {std::pair{1.0f, 0.0f}, std::pair{1.0f, 1.0f}, std::pair{0.0f, 1.0f}}) {
    const auto previous = engine->pipelinePlanRevision();
    const auto oldLatency = engine->pipelineLatency();
    params.phase = setting.first;
    params.taps = setting.second;
    EngineHost::ProcessBatch batch;
    expect(engine->beginProcessBatch(batch), "begin deferred update");
    expect(batch.stageParameters(7, packed(), params.kHash), "stage deferred update");
    expect(batch.processChunk(channels, 2, 64, 0, false) && batch.finish(), "first transition block");
    expect(engine->pipelinePlanRevision() == previous, "latency remains old before transition midpoint");
    for (int block = 0; block < 16; ++block) expect(render(), "advance deferred latency");
    expect(engine->pipelinePlanRevision() > previous, "parameter-only transition requests a new plan without assets");
    expect(engine->pipelineLatency() == oldLatency, "reported latency changes only with applied plan");
    expect(engine->capturePipelineLatencyUpdate(), "capture deferred plan");
    std::uint32_t latency = 0;
    expect(engine->preparePipelineLatencyUpdate(latency), "prepare deferred plan");
    std::uint64_t revision = 0;
    expect(engine->applyPipelineLatencyUpdate(revision), "apply deferred plan");
    const auto expected = params.phase == 0 ? 0u : params.taps == 0 ? 4224u : 8320u;
    expect(latency == expected && engine->pipelineLatency() == expected, "new bass latency is applied");
    engine->discardPipelineLatencyUpdate();
  }
}

void testJustIntonationLatency() {
  struct Configuration {
    double sampleRate;
    std::uint32_t channelCount;
    std::uint32_t latency;
  };
  constexpr Configuration configurations[]{{48000, 1, 5963}, {96000, 2, 11956}};
  constexpr std::uint32_t blockSize = 128;
  const effetune::generated::JustIntonationPluginParams params{0, 0};
  RuntimePlugin runtime;
  runtime.logicalId = 7;
  runtime.type = "JustIntonationPlugin";
  runtime.paramsHash = params.kHash;
  runtime.packedParameters = packedFixture(params);
  PipelineState pipeline;
  pipeline.plugins = {PluginState{7, "Just Intonation", true}};

  for (const auto &config : configurations) {
    auto engine = std::make_unique<EngineHost>();
    std::string error;
    expect(engine->prepare(config.sampleRate, config.channelCount, blockSize,
                           EngineHost::kDefaultTelemetryBytes, &error), "prepare Just Intonation");
    expect(engine->rebuild(pipeline, {runtime}, &error), "rebuild Just Intonation");
    expect(engine->pipelineLatency() == config.latency, "Just Intonation reports its native latency");

    std::array<float, blockSize> left{}, right{};
    float *channels[]{left.data(), right.data()};
    for (std::uint32_t at = 0; at < config.latency + blockSize; at += blockSize) {
      left.fill(0);
      right.fill(0);
      if (at == 0)
        left[0] = 1;
      bool processed;
      {
        effetune::allocation_guard::Scope guard;
        processed = engine->tryProcessBlock(channels, config.channelCount, blockSize,
                                            at / config.sampleRate, false);
      }
      expect(processed, "process Just Intonation without allocating");
      for (std::uint32_t frame = 0; frame < blockSize; ++frame)
        expect(left[frame] == (at + frame == config.latency ? 1.0f : 0.0f),
               "Just Intonation delays the impulse by its reported latency");
      if (config.channelCount == 2)
        expect(std::all_of(right.begin(), right.end(), [](float sample) { return sample == 0; }),
               "Just Intonation leaves the silent stereo channel unchanged");
    }
  }
}

void testSpeakerVirtualizerTail() {
  using Params = effetune::generated::SpeakerVirtualizerPluginParams;
  auto engine = std::make_unique<EngineHost>();
  std::string error;
  expect(engine->prepare(48000, 6, 128, EngineHost::kDefaultTelemetryBytes, &error),
         "prepare surround speaker matrix");
  PipelineState pipeline;
  pipeline.plugins = {{1, "Speaker Virtualizer", true, 0, 0, "A"}};
  const Params params{128, 16, 100, 0, 6, 3, 17, 4, .5f, 0};
  expect(engine->rebuild(pipeline, {
      {1, "SpeakerVirtualizerPlugin", packedFixture(params), Params::kHash, {}, 0, {}}}, &error),
      "install speaker matrix");

  // Five speakers, with LFE on channel 4 omitted from the two ear banks.
  constexpr std::uint32_t taps = 256, paths = 10, magic = 0x31415445u;
  for (const auto room : {0u, 512u, 128u}) {
    std::vector<std::uint32_t> words{magic, 1, 0, 48000, 0, 0, 0, 0,
                                     magic, paths, taps, 48000, 4, paths, 0, 0};
    for (std::uint32_t i = 0; i < paths / 2; ++i) {
      const auto input = i + (i >= 3);
      words.insert(words.end(), {input, 0, i, input, 1, i + paths / 2});
    }
    words.resize(words.size() + paths * taps);
    if (room) {
      words.insert(words.end(), {magic, 4, room, 48000, 3, 0, 0, 0});
      words.resize(words.size() + 4 * room);
    }
    RuntimeAsset asset;
    asset.logicalId = asset.channels = asset.rateDivider = 1;
    asset.formatTag = ET_ASSET_F32_MULTICH;
    asset.frames = words[2] = static_cast<std::uint32_t>(words.size() - 8);
    asset.headBlock = 128;
    asset.processingChannels = 6;
    asset.footprintBytes = 16u * 1024u * 1024u;
    asset.payload.resize(words.size() * sizeof(std::uint32_t));
    std::memcpy(asset.payload.data(), words.data(), asset.payload.size());
    auto update = engine->createAssetUpdate(asset, false, &error);
    expect(update && engine->captureAssetUpdate(*update) && EngineHost::prepareAssetUpdate(*update),
           "prepare a validated matrix with optional room IR");
    {
      effetune::allocation_guard::Scope guard;
      expect(engine->applyAssetUpdate(*update), "activate matrix without allocation");
    }
    engine->finishAssetUpdate(*update);
    expect(engine->convolutionTailFrames() == std::max(taps, room),
           "parallel speaker and room responses contribute the longer tail");
    asset.payload[32] = 0;
    expect(!engine->setAsset(asset, &error) && engine->convolutionTailFrames() == std::max(taps, room),
           "an invalid nested response cannot change the resident tail");
  }
}

void testOutputAnalyzers() {
  OutputAnalyzers analyzers;
  std::string error;
  expect(analyzers.prepare(48000, 8, 1024, &error), "prepare output analyzers");
  const std::vector<OutputAnalyzerSource> sources{
      {0xf0000000u, "LevelMeterPlugin", "34", {}, 0x811c9dc5u, 2},
      {0xf0000001u, "SpectrumAnalyzerPlugin", "L", {-96, 10, 0}, 0x3e6e0819u, 1},
      {0xf0000002u, "SpectrogramPlugin", "R", {-96, 10, 0}, 0x3e6e0819u, 1},
      {0xf0000003u, "OscilloscopePlugin", "1", {.01f, 0, 0, 0, .0001f, 0, 0}, effetune::generated::OscilloscopePluginParams::kHash, 1},
      {0xf0000004u, "StereoMeterPlugin", "", {.1f}, 0xb0de3212u, 1},
      {0xf0000005u, "NoteSpectrogramPlugin", "", packedFixture(effetune::generated::NoteSpectrogramPluginParams{60, 72, 1, 1, 0, 0}), effetune::generated::NoteSpectrogramPluginParams::kHash, 1},
      {0xf0000006u, "ChromaSpiralPlugin", "", {}, 0x811c9dc5u, 1},
      {0xf0000007u, "PhaseSelectEqPlugin", "", std::vector<float>(effetune::generated::PhaseSelectEqPluginParams::kFloatCount), effetune::generated::PhaseSelectEqPluginParams::kHash, 1},
      {0xf0000008u, "AnalogMeterPlugin", "", packedFixture(effetune::generated::AnalogMeterPluginParams{0, .3f, 5, 1.5f, 0, .3f, 0}), effetune::generated::AnalogMeterPluginParams::kHash, 1},
      {0xf0000009u, "RhythmAnalyzerPlugin", "", packedFixture(effetune::generated::RhythmAnalyzerPluginParams{40, 240, 0, 1}), effetune::generated::RhythmAnalyzerPluginParams::kHash, 1},
      {0xf000000au, "TuningMeterPlugin", "", packedFixture(effetune::generated::TuningMeterPluginParams{440, 10}), effetune::generated::TuningMeterPluginParams::kHash, 1}};
  expect(analyzers.setSources(sources, &error), "all Visualizer analyzers configure");
  std::array<std::array<float, 1024>, 8> audio;
  std::array<float *, 8> pointers{};
  for (std::size_t channel = 0; channel < audio.size(); ++channel) {
    audio[channel].fill(static_cast<float>(channel + 1) * .05f);
    pointers[channel] = audio[channel].data();
  }
  std::vector<std::uint8_t> packet(OutputAnalyzers::kTelemetryBytes);
  std::unordered_set<std::uint32_t> seen;
  bool seenNotes = false, seenChords = false;
  std::uint32_t previousNoteFrame = 0, previousBeatTicks = 0;
  std::map<std::uint32_t, std::uint64_t> identities;
  std::uint64_t noteSource = 0, rhythmSource = 0;
  for (int block = 0; block < 100; ++block) {
    const bool drums = block < 50 || block >= 75;
    if (block == 50 || block == 75) {
      auto updated = sources;
      updated[5].parameters = packedFixture(effetune::generated::NoteSpectrogramPluginParams{
          60, 72, 1, 1, 1, block == 75 ? 1.f : 0.f});
      updated[9].parameters = packedFixture(effetune::generated::RhythmAnalyzerPluginParams{
          40, 240, 0, drums ? 1.f : 0.f});
      expect(analyzers.setSources(updated, &error), "change note and rhythm display options");
    }
    { effetune::allocation_guard::Scope guard;
      analyzers.process(pointers.data(), 8, 1024, 48000); }
    std::uint32_t dropped = 0;
    const auto bytes = analyzers.readTelemetry(packet, dropped, &identities);
    if (block == 0) {
      noteSource = identities.at(sources[5].tapId);
      rhythmSource = identities.at(sources[9].tapId);
    }
    expect(identities.at(sources[5].tapId) == noteSource, "display options retain the note source");
    expect(identities.at(sources[9].tapId) == rhythmSource, "display mode retains the rhythm source");
    expect(dropped == 0, "ordinary telemetry polling does not drop output");
    for (std::uint32_t offset = 0; offset + 16 <= bytes;) {
      const auto tap = u32(packet.data() + offset + 4);
      seen.insert(tap);
      if (tap == sources[0].tapId) {
        expect(std::abs(f32(packet.data() + offset + 20) - .3f) < .00001f &&
               std::abs(f32(packet.data() + offset + 28) - .4f) < .00001f,
               "channel pair and gain apply only to captured analysis");
      }
      const auto payload = static_cast<std::uint32_t>(packet[offset + 12]) |
                           (static_cast<std::uint32_t>(packet[offset + 13]) << 8);
      if (tap == sources[5].tapId && packet[offset] == 24) {
        const auto frame = u32(packet.data() + offset + 32);
        expect(!seenNotes || frame > previousNoteFrame, "display options retain note history");
        previousNoteFrame = frame;
        seenNotes = true;
        expect(packet[offset + 2] == 6 && payload == 9192,
               "Note/Guitar source forwards the current revision-rich note packet");
        expect(u32(packet.data() + offset + 36) == 5,
               "note telemetry retains five fine pitch divisions");
      }
      if (tap == sources[5].tapId && packet[offset] == 32) {
        seenChords = true;
        expect(packet[offset + 2] == 1 && payload == 32,
               "enabled chord/key telemetry retains its layout and reserved note tap ID");
      }
      if (tap == sources[9].tapId) {
        expect(packet[offset] == 28 && packet[offset + 2] == 5 && payload == 2024,
               "rhythm telemetry forwards current beat, preview, and drum layout");
        expect(u32(packet.data() + offset + 16 + 1496) == (drums ? 1u : 0u),
               "rhythm telemetry follows the selected band or drum display mode");
        const auto ticks = u32(packet.data() + offset + 16 + 12);
        expect(ticks >= previousBeatTicks, "display mode changes retain beat tracking history");
        previousBeatTicks = ticks;
      }
      if (tap == sources[10].tapId)
        expect(packet[offset] == 39 && packet[offset + 2] == 1 && payload == 436,
               "Tuning Meter forwards the reference and 100-bin histogram");
      offset += (16u + payload + 3u) & ~3u;
    }
  }
  expect(seen.size() == sources.size(), "every analyzer emits its reserved tap ID");
  expect(seenNotes && seenChords, "note and chord/key telemetry share the reserved output tap");
  auto changedRange = sources[5];
  changedRange.parameters[0] = 61;
  expect(analyzers.setSources({changedRange}, &error), "change note range");
  std::uint32_t rangeDrops = 0;
  (void)analyzers.readTelemetry(packet, rangeDrops, &identities);
  expect(identities.at(changedRange.tapId) != noteSource, "a new note range replaces the source");
  for (std::size_t channel = 0; channel < audio.size(); ++channel)
    for (const auto value : audio[channel])
      expect(value == static_cast<float>(channel + 1) * .05f, "analyzers never modify host output");
  expect(analyzers.setSources({}, &error), "hide clears analyzers");
  analyzers.process(pointers.data(), 8, 1024, 48000);
  std::uint32_t dropped = 0;
  expect(analyzers.readTelemetry(packet, dropped) == 0, "hidden analyzer emits nothing");
  expect(analyzers.setSources({sources.front()}, &error), "resume analyzer");
  for (int block = 0; block < 300; ++block) analyzers.process(pointers.data(), 8, 1024, 48000);
  (void)analyzers.readTelemetry(packet, dropped);
  expect(dropped > 0, "bounded capture overflow is observable");
  expect(analyzers.prepare(96000, 1, 64, &error), "reprepare analyzer dimensions");
  analyzers.process(pointers.data(), 1, 64, 96000);
  (void)analyzers.readTelemetry(packet, dropped);
  analyzers.stopCapture();
  analyzers.discardTelemetry();
  expect(analyzers.prepare(48000, 8, 64, &error), "reprepare while editor is closed");
  for (int block = 0; block < 32; ++block) analyzers.process(pointers.data(), 8, 64, 48000);
  expect(analyzers.readTelemetry(packet, dropped) == 0, "lifecycle never resumes closed editor capture");
  std::vector<OutputAnalyzerSource> maximumSources;
  for (std::uint32_t index = 0; index < OutputAnalyzers::kMaxSources; ++index) {
    auto source = sources.front();
    source.tapId += index;
    maximumSources.push_back(std::move(source));
  }
  expect(analyzers.setSources(maximumSources, &error), "all 64 items plus two modulators fit independently");
  for (int block = 0; block < 32; ++block) analyzers.process(pointers.data(), 8, 64, 48000);
  expect(analyzers.readTelemetry(packet, dropped) > 0 && dropped == 0, "maximum source list processes");
  auto invalid = sources.front(); invalid.type = "VolumePlugin";
  expect(!analyzers.setSources({invalid}, &error), "reject effect as analyzer");
  expect(!analyzers.setSources({sources.front(), sources.front()}, &error), "reject duplicate taps");
  RoutedUiMessage message;
  expect(MessageRouter::decode(R"({"type":"visualizer/setSources","payload":{"sources":[{"tapId":4026531840,"type":"LevelMeterPlugin","params":[],"paramsHash":2166136261,"channel":null,"gain":1}]}})", message, &error), "decode upstream analyzer descriptor");
}

void testTelemetrySourceLifetimes() {
  auto engine = std::make_unique<EngineHost>();
  OutputAnalyzers analyzers;
  std::string error;
  expect(engine->prepare(48000, 2, 1024, EngineHost::kDefaultTelemetryBytes, &error), "prepare telemetry lifetimes");
  RuntimePlugin meter;
  meter.logicalId = 7;
  meter.tapId = 19;
  meter.type = "AnalogMeterPlugin";
  meter.paramsHash = effetune::generated::AnalogMeterPluginParams::kHash;
  meter.packedParameters = packedFixture(effetune::generated::AnalogMeterPluginParams{0, .3f, 5, 1.5f, 0, .3f, 0});
  PipelineState pipeline;
  pipeline.plugins = {PluginState{7, "AnalogMeterPlugin", true}};
  expect(engine->rebuild(pipeline, {meter}, &error), "build telemetry source");
  OutputAnalyzerSource output{0xf0000000u, "LevelMeterPlugin", "", {}, 0x811c9dc5u, 1};
  expect(analyzers.prepare(48000, 2, 1024, &error) && analyzers.setSources({output}, &error),
         "prepare independent output source");
  std::map<std::uint32_t, std::uint64_t> pipelineSources, outputSources;
  std::uint32_t dropped = 0;
  std::vector<std::uint8_t> packet(EngineHost::kDefaultTelemetryBytes);
  expect(engine->readTelemetry(packet, dropped, &pipelineSources) == 0 && pipelineSources.size() == 1,
         "empty poll publishes custom tap identity");
  const auto first = pipelineSources.at(19);
  (void)analyzers.readTelemetry(packet, dropped, &outputSources);
  const auto firstOutput = outputSources.at(output.tapId);
  meter.packedParameters[0] = 1;
  expect(engine->updateParameters(7, meter.packedParameters, meter.paramsHash), "update existing telemetry source");
  pipeline.plugins.front().enabled = false;
  expect(engine->updateDescriptor(pipeline, &error), "disable existing telemetry source");
  pipeline.plugins.front().enabled = true;
  expect(engine->updateDescriptor(pipeline, &error), "enable existing telemetry source");
  (void)engine->readTelemetry(packet, dropped, &pipelineSources);
  expect(pipelineSources.at(19) == first, "parameter and enable edits retain source lifetime");

  std::array<float, 2048> audio{};
  float *channels[]{audio.data(), audio.data() + 1024};
  const auto render = [&] {
    for (int i = 0; i < 8; ++i) {
      effetune::allocation_guard::Scope guard;
      expect(engine->tryProcessBlock(channels, 2, 1024, i * 1024.0 / 48000, false), "render telemetry without allocation");
    }
  };
  render();
  expect(engine->readTelemetry(packet, dropped) > 0, "fixture produces queued telemetry");
  const auto renderRaw = [&] {
    for (int i = 0; i < 8; ++i)
      expect(EngineHostTestAccess::processRawTelemetry(*engine, 7, audio.data(), i * 1024.0 / 48000),
             "fixture produces raw telemetry before host drain");
  };
  renderRaw();
  expect(EngineHostTestAccess::readRawTelemetry(*engine, packet) > 0, "fixture produces undrained native telemetry");
  render();
  renderRaw();
  pipeline.plugins.push_back(PluginState{8, "VolumePlugin", true});
  RuntimePlugin gain;
  gain.logicalId = 8;
  gain.type = "VolumePlugin";
  gain.paramsHash = engine->kernels().at(gain.type).paramsHash;
  gain.packedParameters = {0};
  expect(engine->rebuild(pipeline, {meter, gain}, &error), "add another effect to rebuild sources");
  expect(engine->readTelemetry(packet, dropped, &pipelineSources) == 0 && pipelineSources.at(19) != first,
         "rebuild clears queued frames before exposing replacement identity");
  expect(EngineHostTestAccess::readRawTelemetry(*engine, packet) == 0,
         "rebuild clears raw frames before the next audio drain can mislabel them");
  (void)analyzers.readTelemetry(packet, dropped, &outputSources);
  expect(outputSources.at(output.tapId) == firstOutput, "pipeline rebuild preserves independent output identity");
  render();
  expect(engine->readTelemetry(packet, dropped, &pipelineSources) > 0, "replacement source delivers fresh telemetry");

  expect(analyzers.setSources({output}, &error), "retain unchanged output source");
  (void)analyzers.readTelemetry(packet, dropped, &outputSources);
  expect(outputSources.at(output.tapId) == firstOutput, "unchanged output configuration retains identity");
  analyzers.process(channels, 2, 1024, 48000);
  (void)analyzers.readTelemetry({}, dropped);
  output.gain = 2;
  expect(analyzers.setSources({output}, &error), "replace output instance");
  expect(analyzers.readTelemetry(packet, dropped, &outputSources) == 0 &&
             outputSources.at(output.tapId) != firstOutput,
         "output replacement cannot relabel raw telemetry left by a short read");
  const auto replacementOutput = outputSources.at(output.tapId);
  expect(analyzers.prepare(96000, 2, 1024, &error), "replace output engine");
  (void)analyzers.readTelemetry(packet, dropped, &outputSources);
  expect(outputSources.at(output.tapId) != replacementOutput, "source identity survives engine ID reuse");
}

void testOutputAnalyzerClockFollowsConsumedAudio() {
  OutputAnalyzers analyzers;
  std::string error;
  double sampleRate = 48000;
  std::uint32_t channels = 2;
  const OutputAnalyzerSource left{0xf0000000u, "SpectrogramPlugin", "L", {-96, 10, 0}, 0x3e6e0819u, 1};
  const OutputAnalyzerSource right{0xf0000001u, "SpectrogramPlugin", "R", {-96, 10, 0}, 0x3e6e0819u, 1};
  const OutputAnalyzerSource level{0xf0000002u, "LevelMeterPlugin", "", {}, 0x811c9dc5u, 1};
  expect(analyzers.prepare(sampleRate, channels, 512, &error) &&
             analyzers.setSources({left, right}, &error), "prepare common analyzer clock");
  std::array<float, 512> audio{};
  float *pointers[]{audio.data(), audio.data()};
  std::vector<std::uint8_t> packet(OutputAnalyzers::kTelemetryBytes);
  std::array<std::vector<float>, 2> timestamps;
  std::uint64_t consumedFrames = 0;
  const auto render = [&] {
    const auto previousColumns = timestamps[0].size();
    for (int block = 0; block < 32; ++block) {
      // Unequal host blocks also cross the capture queue's chunk boundary.
      for (const auto frames : {17u, 95u, 400u}) {
        analyzers.process(pointers, channels, frames, sampleRate);
        consumedFrames += frames;
      }
      std::uint32_t dropped = 0;
      const auto bytes = analyzers.readTelemetry(packet, dropped);
      expect(dropped == 0, "clock fixture consumes every matching PCM block");
      for (std::uint32_t offset = 0; offset + 16 <= bytes;) {
        const auto tap = u32(packet.data() + offset + 4);
        const auto payload = static_cast<std::uint32_t>(packet[offset + 12]) |
                             (static_cast<std::uint32_t>(packet[offset + 13]) << 8);
        expect(offset + 16u + payload <= bytes, "complete timestamped analyzer frame");
        if (tap == left.tapId || tap == right.tapId) {
          expect(packet[offset] == 5 && packet[offset + 2] == 1 && payload >= 12,
                 "normal spectrogram columns carry sample timestamps");
          expect(f32(packet.data() + offset + 16) == static_cast<float>(sampleRate),
                 "column rate matches the prepared engine");
          const auto time = f32(packet.data() + offset + 20);
          auto &sourceTimes = timestamps[tap - left.tapId];
          expect(time >= 0 && time <= static_cast<double>(consumedFrames) / sampleRate + .000001,
                 "column time never advances past the PCM actually consumed");
          expect(sourceTimes.empty() || time > sourceTimes.back(),
                 "retained analyzer timestamps stay strictly increasing");
          sourceTimes.push_back(time);
        }
        offset += (16u + payload + 3u) & ~3u;
      }
    }
    expect(timestamps[0].size() > previousColumns && timestamps[0] == timestamps[1],
           "every analyzer observes the same block sample clock");
  };
  render();
  expect(analyzers.prepare(sampleRate, channels, 1024, &error) &&
             analyzers.setSources({left, right, level}, &error),
         "retain sources through capacity change and partial source edit");
  render();
  for (int block = 0; block < 16; ++block) analyzers.process(pointers, channels, 512, sampleRate);
  analyzers.discardTelemetry();
  analyzers.process(pointers, 1, 512, 96000);
  std::uint32_t dropped = 0;
  expect(analyzers.readTelemetry(packet, dropped) == 0, "discarded and mismatched PCM produces no columns");
  analyzers.stopCapture();
  for (int block = 0; block < 16; ++block) analyzers.process(pointers, channels, 512, sampleRate);
  expect(analyzers.setSources({left, right}, &error), "resume retained sources after discard");
  render();
  sampleRate = 96000;
  channels = 1;
  expect(analyzers.prepare(sampleRate, channels, 512, &error), "recreate analyzers for new rate and layout");
  timestamps = {};
  consumedFrames = 0;
  render();
  expect(analyzers.setSources({}, &error) && analyzers.setSources({left, right}, &error),
         "recreate cleared analyzer state");
  timestamps = {};
  consumedFrames = 0;
  render();
}

void testCustomMeterAndLongScope() {
  OutputAnalyzers analyzers;
  std::string error;
  expect(analyzers.prepare(48000, 2, 1024, &error), "prepare updated visualizers");
  const OutputAnalyzerSource meter{0xf0000000u, "AnalogMeterPlugin", "",
      packedFixture(effetune::generated::AnalogMeterPluginParams{6, .3f, 5, 1.5f, 0, .3f, 1.25f}),
      effetune::generated::AnalogMeterPluginParams::kHash, 1};
  const OutputAnalyzerSource scope{0xf0000001u, "OscilloscopePlugin", "L",
      packedFixture(effetune::generated::OscilloscopePluginParams{10, 2, 0, 0, .0001f, 0, 0}),
      effetune::generated::OscilloscopePluginParams::kHash, 1};
  expect(analyzers.setSources({meter, scope}, &error), "configure Custom meter and ten-second scope");
  std::array<float, 1024> audio{}; audio.fill(.25f); float *channels[]{audio.data(), audio.data()};
  std::vector<std::uint8_t> packet(OutputAnalyzers::kTelemetryBytes);
  bool customSeen = false, longSeen = false;
  for (int block = 0; block < 80; ++block) {
    { effetune::allocation_guard::Scope guard; analyzers.process(channels, 2, 1024, 48000); }
    std::uint32_t dropped = 0;
    const auto bytes = analyzers.readTelemetry(packet, dropped);
    expect(dropped == 0, "updated visualizer packets fit the bridge transport");
    for (std::uint32_t offset = 0; offset + 16 <= bytes;) {
      const auto tap = u32(packet.data() + offset + 4);
      const auto payload = static_cast<std::uint32_t>(packet[offset + 12]) |
                           (static_cast<std::uint32_t>(packet[offset + 13]) << 8);
      if (tap == meter.tapId) {
        customSeen = true;
        expect(packet[offset + 16] == 6 && std::isfinite(f32(packet.data() + offset + 20)),
               "Custom meter retains its native mode and finite level");
      }
      if (tap == scope.tapId) {
        longSeen = true;
        expect(packet[offset + 2] == 3 && payload >= 28 && packet[offset + 30] == 2 &&
               u32(packet.data() + offset + 20) == 480000,
               "long scope forwards rolling envelope encoding and full ten-second range");
      }
      offset += (16u + payload + 3u) & ~3u;
    }
  }
  expect(customSeen && longSeen, "both new visualizer features emit telemetry");
}

void testInstanceResetAndPreviewMeasurementGate() {
  using Params = effetune::generated::TonalBalanceEQPluginParams;
  auto engine = std::make_unique<EngineHost>();
  auto commands = std::make_unique<AudioCommandQueue>();
  std::string error;
  expect(engine->prepare(48000, 2, 1024, EngineHost::kDefaultTelemetryBytes, &error), "prepare measurement reset");
  Params params{};
  params.range = 6;
  params.smoothing = .5f;
  params.averagingTime = 30;
  params.low = 20;
  params.high = 16000;
  params.averageSpl = 83;
  params.tiltSlope = -6;
  params.tiltCorner = 250;
  std::fill_n(params.adjustFrequency, 5, 1000.0f);
  std::fill_n(params.adjustQ, 5, .7f);
  const auto packed = [&] { return packedFixtureArray(params); };
  RuntimePlugin tonal;
  tonal.logicalId = 41;
  tonal.type = "TonalBalanceEQPlugin";
  tonal.paramsHash = Params::kHash;
  tonal.packedParameters = packedFixture(params);
  RuntimePlugin meter;
  meter.logicalId = 42;
  meter.type = "AnalogMeterPlugin";
  meter.paramsHash = effetune::generated::AnalogMeterPluginParams::kHash;
  meter.packedParameters = packedFixture(effetune::generated::AnalogMeterPluginParams{3, .3f, 5, 1.5f, 0, .3f, 0});
  PipelineState pipeline;
  pipeline.plugins = {PluginState{41, "TonalBalanceEQPlugin", true}, PluginState{42, "AnalogMeterPlugin", true}};
  expect(engine->rebuild(pipeline, {tonal, meter}, &error), "build measurement reset pipeline");
  std::array<float, 1024> left{}, right{};
  float *channels[]{left.data(), right.data()};
  std::vector<std::uint8_t> telemetry(EngineHost::kDefaultTelemetryBytes);
  std::uint32_t hops = 0, meterSequence = 0, style = 0;
  std::uint64_t frames = 0;
  const auto render = [&](int blocks, bool stageImages = false) {
    for (int block = 0; block < blocks; ++block) {
      for (std::size_t frame = 0; frame < left.size(); ++frame)
        left[frame] = right[frame] = .25f * static_cast<float>(std::sin(6.283185307179586 * 1000 * static_cast<double>(frames + frame) / 48000));
      if (stageImages && block % 3 == 0)
        expect(engine->updateParameters(41, packed(), Params::kHash), "control parameter image preserves measurement gate");
      bool processed = false;
      {
        effetune::allocation_guard::Scope guard;
        EngineHost::ProcessBatch batch;
        processed = engine->beginProcessBatch(batch, commands.get());
        if (processed && stageImages)
          processed = batch.stageParameters(41, packed(), Params::kHash);
        processed = processed && batch.processChunk(channels, 2, 1024, static_cast<double>(frames) / 48000, false);
        processed = batch.finish() && processed;
      }
      expect(processed, "reset and preview overlay allocate nothing on audio");
      frames += 1024;
      std::uint32_t dropped = 0;
      const auto bytes = engine->readTelemetry(telemetry, dropped);
      expect(dropped == 0, "measurement telemetry is complete");
      for (std::uint32_t offset = 0; offset + 16 <= bytes;) {
        const auto tap = u32(telemetry.data() + offset + 4);
        const auto payload = static_cast<std::uint32_t>(telemetry[offset + 12]) |
                             (static_cast<std::uint32_t>(telemetry[offset + 13]) << 8);
        if (tap == 41 && payload >= 24) {
          hops = u32(telemetry.data() + offset + 36);
          style = telemetry[offset + 25];
        } else if (tap == 42) {
          const auto sequence = u32(telemetry.data() + offset + 8);
          expect(sequence >= meterSequence, "reset preserves unrelated instance telemetry sequence");
          meterSequence = sequence;
          expect(telemetry[offset + 16] == 3, "reset preserves unrelated parameters");
        }
        offset += (16u + payload + 3u) & ~3u;
      }
    }
  };
  render(150);
  expect(hops > 0, "ordinary input accumulates tonal measurements");
  engine->setFrequencyPreviewActive(true);
  render(16);
  const auto frozen = hops;
  params.target = 1;
  AudioCommand image;
  image.type = AudioCommandType::setParameters;
  image.logicalId = 41;
  image.paramsHash = Params::kHash;
  image.floatCount = Params::kFloatCount;
  const auto values = packed();
  std::copy(values.begin(), values.end(), image.packed.begin());
  expect(commands->push(image), "queue image during preview");
  render(64, true);
  expect(hops == frozen && style == 1, "preview freezes measurement across queued, control and automation images");
  AudioCommand reset;
  reset.type = AudioCommandType::resetInstance;
  reset.logicalId = 41;
  reset.paramsHash = Params::kHash;
  expect(commands->push(reset), "queue instance-only temporal reset");
  const auto meterBefore = meterSequence;
  render(64);
  expect(hops == 0 && style == 1 && meterSequence > meterBefore,
         "target history clears while its settings and other instances survive");
  engine->setFrequencyPreviewActive(false);
  render(100);
  expect(hops > 0 && style == 1, "measurement resumes on preview release without another parameter image");
  params.measurementPaused = 1;
  expect(engine->updateParameters(41, packed(), Params::kHash), "accept a stale UI transient field");
  const auto resumed = hops;
  render(64);
  expect(hops > resumed, "host-owned gate overrides stale serialized or UI pause values");
  FrequencyPreview preview;
  expect(!preview.mix(channels, 2, 1024, 48000), "silent preview block reports no gate");
  preview.setFrequency(1000);
  expect(preview.mix(channels, 2, 1024, 48000), "active preview block reports gate");
  preview.setFrequency(0);
  expect(preview.mix(channels, 2, 1024, 48000), "release-ramp block keeps gate closed");
  expect(!preview.mix(channels, 2, 1024, 48000), "following clean block reopens gate");
}

void testSpectrumCapture() {
  auto engine = std::make_unique<EngineHost>();
  std::string error;
  auto &capture = engine->spectrumCapture();
#ifdef EFFETUNE_HAS_NATIVE_SPECTRUM_TAP
  expect(capture.nativeAnalysisSupported(), "native analysis capability is available before preparation");
  for (const auto quality : {SpectrumQuality::normal, SpectrumQuality::hq})
    expect(!capture.setTap(1, SpectrumMode::after, quality), "unprepared native capture rejects active subscriptions");
  std::uint32_t initialDropped = 0;
  expect(!capture.capturing() && capture.read(initialDropped).empty() && initialDropped == 0,
         "native capability does not enable capture before preparation");
#else
  expect(!capture.nativeAnalysisSupported(), "legacy capture does not advertise native analysis before preparation");
#endif
  expect(engine->prepare(48000, 8, 257, EngineHost::kDefaultTelemetryBytes, &error), "prepare spectrum capture");
  const auto gainHash = engine->kernels().at("TestGainPlugin").paramsHash;
  const auto gain = [&](std::uint32_t id, float value) {
    RuntimePlugin runtime;
    runtime.logicalId = id;
    runtime.type = "TestGainPlugin";
    runtime.paramsHash = gainHash;
    runtime.packedParameters = {value};
    return runtime;
  };
  PipelineState pipeline;
  pipeline.plugins = {PluginState{1, "Gain", true}, PluginState{2, "Gain", true},
                      PluginState{3, "Gain", true}};
  pipeline.plugins[0].channel = "A";
  pipeline.plugins[1].outputBus = 4;
  pipeline.plugins[1].channel = "34";
  pipeline.plugins[2].inputBus = 4;
  pipeline.plugins[2].channel = "A";
  expect(engine->rebuild(pipeline, {gain(1, 2), gain(2, 3), gain(3, 4)}, &error), "build routed spectrum fixture");
  expect(capture.setTap(1, SpectrumMode::compare) && capture.setTap(2, SpectrumMode::compare) &&
         capture.setTap(3, SpectrumMode::after), "subscribe multiple node spectra");
  std::array<std::array<float, 257>, 8> audio{};
  std::array<float *, 8> channels{};
  for (std::size_t channel = 0; channel < channels.size(); ++channel) channels[channel] = audio[channel].data();
  std::uint64_t clock = 0;
  const auto render = [&](bool bypass = false) {
    const auto frames = clock % 2 ? 127u : 257u;
    for (std::size_t channel = 0; channel < channels.size(); ++channel)
      audio[channel].fill(static_cast<float>(channel + 1));
    bool success;
    { effetune::allocation_guard::Scope guard;
      success = engine->tryProcessBlock(channels.data(), 8, frames, 0, bypass); }
    expect(success, "spectrum capture preserves allocation-free variable block processing");
    clock += frames;
  };
  for (int block = 0; block < 32; ++block) render();
  std::uint32_t dropped = 0;
  auto frames = capture.read(dropped);
  expect(frames.size() == 3 && dropped == 0, "all selected nodes produce normal spectra");
  for (const auto &frame : frames) {
#ifdef EFFETUNE_HAS_NATIVE_SPECTRUM_TAP
    const auto &analysis = frame.analysis;
    const float input = frame.pluginId == 1 ? 4.5f : 7.0f;
    const float output = frame.pluginId == 1 ? 9.0f : 21.0f;
    expect(std::abs(analysis.output.current[0] - 20 * std::log10(output)) < 0.001f,
           "native spectrum observes the routed node output before bus mixing");
    if (frame.mode == SpectrumMode::compare)
      expect(std::abs(analysis.input.current[0] - 20 * std::log10(input)) < 0.001f,
             "native Compare observes the routed input channel mean");
    expect(analysis.timing.captureEndFrame <= clock && analysis.timing.generation > 0 &&
           analysis.timing.windowAgeFrames == 2048 && analysis.timing.tapDelayFrames == 0,
           "native Normal publishes the capture timeline and analysis window contract");
#else
    const auto index = (frame.bufferPosition + SpectrumFrame::kSamples - 1) % SpectrumFrame::kSamples;
    if (frame.pluginId == 1) expect(frame.input[index] == 4.5f && frame.output[index] == 9,
                                  "all-channel tap observes its own effect, not the final output");
    if (frame.pluginId == 2) expect(frame.input[index] == 7 && frame.output[index] == 21,
                                  "selected channel pair tap observes the send before destination mixing");
    if (frame.pluginId == 3) expect(frame.output[index] == 21,
                                  "return tap observes the routed bus before merging main output");
#endif
  }
  expect(audio[2][0] == 78 && audio[0][0] == 2 && engine->pipelineLatency() == 0,
         "capture does not alter audio, buses or latency");
  render();
  expect(capture.setTap(1, SpectrumMode::off) && capture.setTap(2, SpectrumMode::off) &&
         capture.setTap(3, SpectrumMode::off), "disable spectra");
  expect(capture.read(dropped).empty(), "disabled taps discard queued old frames");

  RuntimePlugin delay;
  delay.logicalId = 5;
  delay.type = "TestDelayPlugin";
  delay.paramsHash = engine->kernels().at(delay.type).paramsHash;
  pipeline.plugins = {PluginState{5, "Delay", true}};
  expect(engine->rebuild(pipeline, {delay}, &error), "build intrinsic latency fixture");
  expect(capture.setTap(5, SpectrumMode::compare), "compare delayed effect");
  for (int block = 0; block < 32; ++block) render();
  frames = capture.read(dropped);
  expect(frames.size() == 1 && engine->pipelineLatency() == 192 &&
#ifdef EFFETUNE_HAS_NATIVE_SPECTRUM_TAP
         frames[0].analysis.input.current == frames[0].analysis.output.current,
#else
         frames[0].input == frames[0].output,
#endif
         "Compare aligns input by intrinsic effect latency without adding host latency");
#ifdef EFFETUNE_HAS_NATIVE_SPECTRUM_TAP
  pipeline.plugins.insert(pipeline.plugins.begin(), PluginState{1, "Gain", true});
  expect(engine->rebuild(pipeline, {gain(1, 2), delay}, &error), "build taps before and after intrinsic delay");
  expect(capture.setTap(1, SpectrumMode::after), "observe early pipeline tap");
  for (int block = 0; block < 32; ++block) render();
  frames = capture.read(dropped);
  expect(frames.size() == 2, "both delay-path taps produce a spectrum");
  for (const auto &frame : frames)
    expect(frame.analysis.timing.tapDelayFrames == (frame.pluginId == 1 ? 192u : 0u),
           "bridge receives each tap's remaining delay rather than total pipeline latency");
  expect(capture.setTap(1, SpectrumMode::off), "disable early delay-path tap");
  pipeline.plugins.erase(pipeline.plugins.begin());
  expect(engine->rebuild(pipeline, {delay}, &error), "restore isolated delay fixture");
#endif
  render();
  render(true);
  expect(capture.read(dropped).empty(), "master bypass invalidates queued spectra");
  for (int block = 0; block < 32; ++block) render();
  expect(!capture.read(dropped).empty(), "spectra resume after bypass");
  render();
  engine->reset();
  expect(capture.read(dropped).empty(), "reset clears previous timeline spectra");
  for (int block = 0; block < 32; ++block) render();
  pipeline.plugins[0].enabled = false;
  expect(engine->updateDescriptor(pipeline, &error), "disable node descriptor");
  expect(capture.read(dropped).empty(), "descriptor changes invalidate old spectra");
  for (int block = 0; block < 32; ++block) render();
  expect(capture.read(dropped).empty(), "disabled nodes are not captured");
  pipeline.plugins[0].enabled = true;
  pipeline.plugins.insert(pipeline.plugins.begin(), PluginState{9, "Section", false});
  expect(engine->updateDescriptor(pipeline, &error), "disable containing section");
  for (int block = 0; block < 32; ++block) render();
  expect(capture.read(dropped).empty(), "disabled sections are not captured");

  using Params = effetune::generated::FiveBandPEQPluginParams;
  Params params{};
  std::fill_n(params.frequency, 5, 1000.0f);
  std::fill_n(params.q, 5, 1.0f);
  RuntimePlugin equalizer;
  equalizer.logicalId = 7;
  equalizer.type = "FiveBandPEQPlugin";
  equalizer.paramsHash = Params::kHash;
  equalizer.packedParameters = packedFixture(params);
  pipeline.plugins = {PluginState{7, "5 Band PEQ", true}};
  expect(engine->rebuild(pipeline, {equalizer}, &error), "build real 5 Band PEQ");
  capture.stopCapture();
  expect(capture.setTap(7, SpectrumMode::compare), "enable real EQ spectrum");
  for (int block = 0; block < 32; ++block) render();
  frames = capture.read(dropped);
  expect(frames.size() == 1 && frames[0].pluginId == 7 &&
#ifdef EFFETUNE_HAS_NATIVE_SPECTRUM_TAP
         frames[0].analysis.input.current == frames[0].analysis.output.current,
#else
         frames[0].input == frames[0].output,
#endif
         "normal spectrum and Compare work for actual FiveBandPEQ");
#ifdef EFFETUNE_HAS_NATIVE_SPECTRUM_TAP
  const auto normalGeneration = frames[0].analysis.timing.generation;
  for (const auto mode : {SpectrumMode::after, SpectrumMode::compare}) {
    expect(capture.setTap(7, mode, SpectrumQuality::hq), "subscribe native HQ on actual EQ");
    expect(capture.read(dropped).empty(), "quality/mode edits discard old analyses");
    bool published = false;
    for (int poll = 0; poll < 8; ++poll) {
      for (int block = 0; block < 24; ++block) render();
      frames = capture.read(dropped);
      if (frames.empty()) continue;
      const auto &hq = frames[0].analysis;
      expect(frames.size() == 1 && dropped == 0 && hq.quality == effetune::SpectrumTapQuality::HQ &&
             hq.mode == static_cast<effetune::SpectrumTapMode>(mode) && hq.timing.generation > normalGeneration &&
             hq.timing.windowAgeFrames == 8192 && hq.timing.completionFrames > 0 &&
             hq.output.validCellCount > 0 && hq.output.validCellCount <= 2048,
             "HQ After/Compare publish native spectra and the shared timing profile");
      if (mode == SpectrumMode::compare)
        expect(hq.input.current == hq.output.current, "HQ Compare retains aligned input/output for flat EQ");
      published = true;
    }
    expect(published, "actual HQ analysis reaches the polling consumer");
  }
  expect(capture.setTap(7, SpectrumMode::compare), "restore Normal after HQ");
#endif
  for (int block = 0; block < 2200; ++block) render();
  expect(capture.read(dropped).empty() && dropped > 0, "queue saturation is bounded, observable and drops stale display data");
  for (int block = 0; block < 32; ++block) render();
  expect(!capture.read(dropped).empty() && dropped == 0, "capture recovers after display backpressure");
  capture.stopCapture();
  for (int block = 0; block < 32; ++block) render();
  expect(capture.read(dropped).empty(), "editor closure stops capture");
#ifdef EFFETUNE_HAS_NATIVE_SPECTRUM_TAP
  expect(capture.setTap(1, SpectrumMode::after), "retain an active tap across preparation changes");
  expect(engine->prepare(192000 * 8, 8, 257, EngineHost::kDefaultTelemetryBytes, &error),
         "a Spectrum Tap rate limit cannot prevent oversampled engine preparation");
  pipeline.plugins = {PluginState{1, "Gain", true}};
  expect(engine->rebuild(pipeline, {gain(1, 2)}, &error), "build high-rate audio independently of display support");
  expect(capture.nativeAnalysisSupported(), "unsupported capture rates do not change native API capability");
  for (const auto quality : {SpectrumQuality::normal, SpectrumQuality::hq})
    expect(!capture.setTap(1, SpectrumMode::after, quality), "unsupported capture rate refuses the display subscription explicitly");
  for (int block = 0; block < 32; ++block) render();
  expect(capture.read(dropped).empty() && dropped == 0,
         "unsupported-rate preparation prevents an existing tap from publishing analysis");
  expect(audio[0][0] == 2 && engine->pipelineLatency() == 0,
         "unavailable display analysis preserves high-rate processed audio and latency");
  expect(engine->prepare(48000, 8, 257, EngineHost::kDefaultTelemetryBytes, &error),
         "restore a valid native capture rate");
  expect(engine->rebuild(pipeline, {gain(1, 2)}, &error), "restore audio after unsupported capture preparation");
  for (const auto quality : {SpectrumQuality::normal, SpectrumQuality::hq}) {
    expect(capture.nativeAnalysisSupported() && capture.setTap(1, SpectrumMode::after, quality),
           "valid preparation admits Normal and HQ capture again");
    bool published = false;
    for (int poll = 0; poll < 8; ++poll) {
      for (int block = 0; block < 24; ++block) render();
      frames = capture.read(dropped);
      expect(dropped == 0, "restored capture stays within the bounded polling queue");
      if (frames.empty()) continue;
      expect(frames.size() == 1 &&
             frames[0].analysis.quality == static_cast<effetune::SpectrumTapQuality>(quality),
             "restored analysis retains the requested quality");
      published = true;
    }
    expect(published, "Normal and HQ analysis publish after valid preparation is restored");
  }
#endif
}

void testCircuitFaultPublication() {
  auto engine = std::make_unique<EngineHost>();
  std::string error;
  expect(engine->prepare(48000, 2, 128, EngineHost::kDefaultTelemetryBytes, &error), "prepare Tube fault publication");
  RuntimePlugin tube;
  tube.logicalId = 17;
  tube.type = "TubeSimulatorPlugin";
  tube.paramsHash = effetune::generated::TubeSimulatorPluginParams::kHash;
  tube.packedParameters = {-30, 2, 0, 250, 10, 10, 39, 100, 2.828f, 0, 0, 0,
                           320, 270, 0, 2, 1, 8, 0, 1, 0, 400, 1000, 1};
  PipelineState pipeline;
  pipeline.plugins = {PluginState{17, "Tube Simulator", true}};
  expect(engine->rebuild(pipeline, {tube}, &error), "build actual Tube fault fixture");
  auto events = engine->circuitFaults();
  expect(events.size() == 1 && events[0].pluginId == 17 && !events[0].latched && events[0].cause == 0,
         "new Tube instance publishes clear initial state before audio starts");
  const auto firstEpoch = events[0].instanceEpoch;
  std::array<float, 128> left{}, right{};
  float *channels[]{left.data(), right.data()};
  const auto render = [&] {
    bool succeeded;
    { effetune::allocation_guard::Scope guard;
      succeeded = engine->tryProcessBlock(channels, 2, 128, 0, false); }
    expect(succeeded, "Tube runtime state publication remains allocation-free");
  };
  render();
  // This is the production safety-fault trigger used by the upstream native
  // fixture, not an injected host projection or a replacement test kernel.
  left.fill(std::numeric_limits<float>::max());
  right.fill(std::numeric_limits<float>::max());
  render();
  left.fill(0);
  right.fill(0);
  left[0] = std::numeric_limits<float>::quiet_NaN();
  render();
  events = engine->circuitFaults();
  expect(events.size() == 1 && events[0].latched && events[0].cause == 2 && events[0].generation > 0 &&
         events[0].instanceEpoch == firstEpoch, "actual circuit safety latch reaches the control snapshot");
  const auto faultGeneration = events[0].generation;
  expect(engine->circuitFaults()[0].generation == faultGeneration,
         "repeated polls retain generation for renderer deduplication");
  engine->reset();
  expect(engine->circuitFaults()[0].latched, "host reset preserves the kernel's latched safety fault");
  expect(engine->rebuild(pipeline, {tube}, &error), "recreate the Tube circuit");
  events = engine->circuitFaults();
  expect(events.size() == 1 && events[0].instanceEpoch > firstEpoch && !events[0].latched && events[0].generation == 0,
         "recreation clears the latch with a new incarnation despite generation returning to zero");
  PipelineState empty;
  expect(engine->updateDescriptor(empty, &error), "remove Tube from the active descriptor");
  expect(engine->circuitFaults().empty(), "retained inactive instances cannot publish stale circuit faults");
  expect(engine->rebuild(empty, {}, &error), "rebuild empty active pipeline");
  expect(engine->circuitFaults().empty(), "A/B replacement removes old runtime-event identities");
}

void testSpectrumRouter() {
  RoutedUiMessage message;
  std::string error;
  expect(MessageRouter::decode(R"({"type":"spectrum/setTap","payload":{"pluginId":7,"enabled":true,"mode":"compare"}})", message, &error) &&
         message.action == UiAction::setSpectrumTap && message.pluginId == 7 && message.spectrumMode == SpectrumMode::compare,
         "route a Compare subscription");
  expect(message.spectrumQuality == SpectrumQuality::normal, "older spectrum requests default to Normal");
  expect(MessageRouter::decode(R"({"type":"spectrum/setTap","payload":{"pluginId":7,"enabled":true,"mode":"after","quality":"hq"}})", message, &error) &&
         message.spectrumQuality == SpectrumQuality::hq, "route HQ quality independently of mode");
  for (const auto *request : {
      R"({"type":"spectrum/setTap","payload":{"pluginId":0,"enabled":true}})",
      R"({"type":"spectrum/setTap","payload":{"pluginId":1.5,"enabled":true}})",
      R"({"type":"spectrum/setTap","payload":{"pluginId":7,"enabled":"yes"}})",
      R"({"type":"spectrum/setTap","payload":{"pluginId":7,"enabled":true,"quality":1}})",
      R"({"type":"spectrum/setTap","payload":{"pluginId":7,"enabled":true,"quality":"ultra"}})",
      R"({"type":"spectrum/setTap","payload":{"pluginId":7,"enabled":true,"mode":"hq"}})"})
    expect(!MessageRouter::decode(request, message, &error), "reject malformed spectrum subscription");
}


RuntimeAsset sfzTestAsset(std::uint32_t id) {
  using namespace effetune::plugins::others::sfz;
  constexpr std::uint32_t samples = 1024;
  std::vector<float> words(8u + kHeader + kStride + samples, .25f);
  auto *bytes = reinterpret_cast<std::uint8_t *>(words.data());
  std::fill_n(bytes, (8u + kHeader) * sizeof(float), std::uint8_t{0});
  const auto write = [&](std::size_t offset, std::uint32_t value) { std::memcpy(bytes + offset, &value, 4); };
  write(0, 0x31415445u); write(4, 1); write(8, static_cast<std::uint32_t>(words.size()) - 8u); write(12, 1);
  const std::array<std::uint32_t, kHeader> header{kMagic, kVersion, 1, kStride, kHeader + kStride,
      static_cast<std::uint32_t>(words.size() - 8u), 1, 0, kHeader + kStride, 0, 0, 0};
  for (std::size_t i = 0; i < header.size(); ++i) write(32u + 4u * i, header[i]);
  std::array<float, kStride> region{};
  region[Frames] = samples; region[Channels] = 1; region[Rate] = 48000;
  region[HighKey] = 127; region[LowVelocity] = 1; region[HighVelocity] = 127;
  region[HighRandom] = 1; region[SequenceLength] = region[SequencePosition] = 1;
  region[KeyCenter] = 60; region[KeyTrack] = 100; region[End] = samples - 1;
  region[LoopMode] = 2; region[LoopEnd] = samples - 1; region[Sustain] = 100; region[Release] = .005f;
  region[LowChannel] = 1; region[HighChannel] = 16;
  region[LowBend] = -8192; region[HighBend] = 8191;
  region[HighChannelAftertouch] = region[HighPolyAftertouch] = region[HighProgram] = 127;
  for (auto field = static_cast<unsigned>(SwitchLow); field <= SwitchDefault; ++field)
    region[field] = -1;
  region[BendUp] = 200; region[BendDown] = -200;
  region[LoopCount] = -1;
  region[Cutoff] = 20000;
  region[AmpKeyCenter] = 60;
  region[EQ1Bandwidth] = region[EQ2Bandwidth] = region[EQ3Bandwidth] = 1;
  for (std::uint32_t field = 0; field < kStride; ++field)
    words[8u + kHeader + field] = isIndexField(field)
        ? std::bit_cast<float>(static_cast<std::uint32_t>(region[field])) : region[field];
  const auto byteSize = words.size() * sizeof(float);
  std::uint64_t extra = 0;
  const auto size = static_cast<std::uint32_t>(byteSize);
  expect(et_sample_player_preparation_bytes(bytes, size, size, ET_ASSET_F32_MULTICH,
             48000.0f, 2, 1024, 0.0, &extra, ET_SAMPLE_PLAYER_NOTE) == ET_OK,
         "query current native SFZ footprint");
  RuntimeAsset asset;
  asset.logicalId = id;
  asset.formatTag = 1;
  asset.channels = asset.rateDivider = 1;
  asset.processingChannels = 2;
  asset.frames = static_cast<std::uint32_t>(words.size() - 8u);
  asset.headBlock = 128;
  asset.footprintBytes = static_cast<std::uint32_t>(byteSize + extra);
  asset.payload.assign(bytes, bytes + byteSize);
  return asset;
}

void testSfzAssetAdmissionAndReplay() {
  using namespace effetune::plugins::others::sfz;
  auto engine = std::make_unique<EngineHost>();
  std::string error;
  expect(engine->prepare(48000, 2, 1024, EngineHost::kDefaultTelemetryBytes, &error), "prepare SFZ");
  const auto params = sfzDefaults();
  RuntimePlugin runtime;
  runtime.logicalId = 55;
  runtime.type = "SFZNotePlayerPlugin";
  runtime.paramsHash = params.kHash;
  runtime.packedParameters = packedFixture(params);
  PipelineState pipeline;
  pipeline.plugins = {PluginState{55, "SFZ Note Player", true}};
  expect(engine->rebuild(pipeline, {runtime}, &error), "rebuild SFZ");
  const auto limits = engine->assetLimits(55, 0);
  expect(limits.capacity == kCapacity && limits.budget == EngineHost::kSfzAssetBudgetBytes,
         "SFZ uses authoritative native capacity and separate allowance");
  for (const auto mib : {64u, 128u, 256u, 512u, 1024u})
    expect(limits.accepts(mib * 1024u * 1024u, mib * 1024u * 1024u), "supported SFZ size admission");
  expect(!limits.accepts(kCapacity + 1u, kCapacity + 1u) &&
         !engine->assetLimits(55, 1).accepts(32, 32) && !engine->assetLimits(999, 0).accepts(32, 32),
         "SFZ admission rejects oversize and unavailable targets without allocation");
  const auto asset = sfzTestAsset(55);
  const auto footprint = asset.footprintBytes;
  MessageRouter router;
  RoutedUiMessage message;
  const auto metadata = std::string(R"({"type":"pipeline/assetBegin","payload":{"pluginId":55,"slot":0,"formatTag":1,"channels":1,"frames":)") +
      std::to_string(asset.frames) + R"(,"topology":0,"headBlock":128,"rateDivider":1,"pathCount":0,"inputCount":0,"processingChannels":2,"footprintBytes":)" +
      std::to_string(footprint) + R"(,"byteSize":)" + std::to_string(asset.payload.size()) + R"(,"operationRevision":1}})";
  expect(router.decode(metadata, message, &error), "router admits real SFZ topology-zero metadata");
  message.asset.payload = asset.payload;
  expect(engine->setAsset(message.asset, &error), "native SFZ asset commits");
  std::array<float, 1024> left{}, right{};
  float *channels[]{left.data(), right.data()};
  const auto activate = [&] {
    for (int block = 0; block < 8 && (engine->assetState(55, 0) & 0xffu) != ET_ASSET_STATE_ACTIVE; ++block) {
      bool ok;
      { effetune::allocation_guard::Scope guard; ok = engine->tryProcessBlock(channels, 2, 1024, 0, false); }
      expect(ok, "SFZ preparation processes without audio allocations");
    }
    expect((engine->assetState(55, 0) & 0xffu) == ET_ASSET_STATE_ACTIVE, "SFZ reaches ACTIVE");
  };
  activate();
  expect(engine->assetFootprint(limits.budget, {}) == footprint &&
         engine->assetFootprint(EngineHost::kAggregateAssetBudgetBytes, {}) == 0,
         "resident SFZ is charged only to SFZ budget");
  expect(engine->rebuild(pipeline, {runtime}, &error), "rebuild with cached SFZ");
  activate();
  expect(engine->clearAsset(55, 0) && engine->assetState(55, 0) == ET_ASSET_STATE_NONE &&
         engine->assetFootprint(limits.budget, {}) == 0, "clear SFZ releases resident allowance");
  expect(engine->rebuild(pipeline, {runtime}, &error) && engine->assetState(55, 0) == ET_ASSET_STATE_NONE,
         "cleared SFZ never reappears on rebuild");
}

void testSoundFontMixerControlAcknowledgement(const PipelineState &pipeline,
                                              const RuntimePlugin &player,
                                              const RuntimeAsset &asset) {
  constexpr std::uint32_t frames = 128;
  constexpr double rate = 48000.0;
  auto engine = std::make_unique<EngineHost>();
  std::string error;
  const auto soundFontId = player.logicalId;
  expect(engine->prepare(rate, 2, frames, EngineHost::kDefaultTelemetryBytes, &error) &&
         engine->rebuild(pipeline, {player}, &error) && engine->setAsset(asset, &error) &&
         engine->assetState(soundFontId, 0) == ET_ASSET_STATE_ACTIVE,
         "prepare a separate SoundFont host for mixer acknowledgements");

  std::array<float, frames> left{}, right{};
  float *audio[]{left.data(), right.data()};
  double time = 0.0;
  const auto render = [&](AudioCommandQueue *commands = nullptr) {
    left.fill(0.0f);
    right.fill(0.0f);
    effetune::allocation_guard::Scope guard;
    expect(engine->tryProcessBlock(audio, 2, frames, time, false, commands),
           "render SoundFont mixer controls without allocations");
    time += frames / rate;
  };
  auto commands = std::make_unique<AudioCommandQueue>();
  for (int block = 0; block < 7; ++block) render();
  AudioCommand edit;
  edit.type = AudioCommandType::soundFontMidiControl;
  edit.logicalId = soundFontId;
  edit.soundFontControl.kind = SoundFontControlKind::channel;
  edit.soundFontControl.messageCount = 1;
  edit.soundFontControl.messages[0] = 0xb0u | (10u << 8u) | (51u << 16u);
  edit.soundFontControl.requestId = 23;
  edit.soundFontControl.pageGeneration = 4;
  edit.soundFontControl.targetRevision = engine->soundFontControlTargetRevision(soundFontId);
  SoundFontControlResult applied;
  expect(commands->push(edit) && !engine->popSoundFontControlResult(applied),
         "queueing a mixer edit does not acknowledge application");
  render(commands.get());
  expect(engine->popSoundFontControlResult(applied) && applied.requestId == 23 &&
         applied.pageGeneration == 4 && applied.appliedFrame == 7 * frames,
         "acknowledge an applied mixer edit at the start of its audio block");
  for (int block = 0; block < 6; ++block) render();
  {
    std::vector<std::uint8_t> packet(EngineHost::kDefaultTelemetryBytes);
    std::uint32_t dropped = 0;
    std::optional<std::uint64_t> mixerEndFrame;
    expect(engine->readTelemetry(packet, dropped, nullptr, &mixerEndFrame) >= 2u * (16u + 588u) &&
           mixerEndFrame == applied.appliedFrame,
           "a packet with pre-edit mixer telemetry keeps its oldest boundary");
    for (int block = 0; block < 7; ++block) render();
    const auto mixer = engine->soundFontMixerState(soundFontId);
    expect(engine->readTelemetry(packet, dropped, nullptr, &mixerEndFrame) > 0 &&
           mixerEndFrame && *mixerEndFrame > *applied.appliedFrame &&
           mixer && mixer->channels[0].pan == 51,
           "a post-edit mixer packet has a strictly newer boundary and the applied value");
  }
  ++edit.soundFontControl.requestId;
  expect(engine->supersedeAssetRequest(soundFontId, 0) != edit.soundFontControl.targetRevision &&
         commands->push(edit), "queue a mixer edit with a superseded bank revision");
  render(commands.get());
  expect(engine->popSoundFontControlResult(applied) && applied.requestId == 24 && !applied.appliedFrame,
         "reject a stale mixer edit without rejecting audio");
}

void testSoundFontHostMidiAndReplay() {
  constexpr std::uint32_t soundFontId = 71;
  constexpr std::uint32_t frames = 128;
  auto engine = std::make_unique<EngineHost>();
  std::string error;
  expect(engine->prepare(48000, 2, frames, EngineHost::kDefaultTelemetryBytes, &error),
         "prepare SoundFont host");
  effetune::generated::SoundFontPlayerPluginParams params{};
  params.maxVoices = 64;
  params.sampleQuality = 1;
  params.previewMidi = -1;
  params.respondGm = params.respondGs = params.respondXg = 1;
  RuntimePlugin player;
  player.logicalId = soundFontId;
  player.type = "SoundFontPlayerPlugin";
  player.paramsHash = params.kHash;
  player.packedParameters = packedFixture(params);
  PipelineState pipeline;
  pipeline.plugins = {PluginState{soundFontId, "SoundFont Player", true}};
  expect(engine->rebuild(pipeline, {player}, &error), "instantiate native SoundFont");

  RuntimeAsset asset;
  asset.logicalId = soundFontId;
  asset.formatTag = ET_ASSET_F32_MULTICH;
  asset.channels = asset.rateDivider = 1;
  asset.processingChannels = 2;
  asset.frames = static_cast<std::uint32_t>((kSf2NativeFixture.size() - 32u) / sizeof(float));
  asset.footprintBytes = static_cast<std::uint32_t>(kSf2NativeFixture.size());
  asset.payload.assign(kSf2NativeFixture.begin(), kSf2NativeFixture.end());
  asset.streamGeneration = 1;
  expect(!engine->setAsset(asset, &error) && engine->assetState(soundFontId, 0) == ET_ASSET_STATE_NONE,
         "partial SoundFont cache cannot be installed");
  RuntimeSamplePage page;
  page.frames = 64;
  page.channels = page.flags = 1;
  page.pcm.assign(page.frames, .25f);
  asset.initialPages.push_back(std::move(page));
  expect(engine->setAsset(asset, &error) && engine->assetState(soundFontId, 0) == ET_ASSET_STATE_ACTIVE,
         "prepare all SoundFont pages before installing the bank");
  testSoundFontMixerControlAcknowledgement(pipeline, player, asset);

  std::array<float, frames> left{}, right{};
  const float *input[]{left.data(), right.data()};
  float *output[]{left.data(), right.data()};
  double time = 0.0;
  double rate = 48000.0;
  std::uint32_t channels = 2;
  const auto render = [&](const std::span<const et_midi_event> events = {}) {
    left.fill(0.0f);
    right.fill(0.0f);
    EngineHost::ProcessBatch batch;
    {
      effetune::allocation_guard::Scope guard;
      expect(engine->beginProcessBatch(batch) &&
             batch.processChunk(input, output, channels, frames, time, false, events) && batch.finish(),
             "render SoundFont host MIDI without allocations");
    }
    time += frames / rate;
  };

  const auto sounding = [](const auto samples) {
    return std::any_of(samples.begin(), samples.end(), [](float value) {
      return std::abs(value) > .001f;
    });
  };
  constexpr std::uint32_t noteOffset = 31;
  constexpr std::uint32_t noteNumber = 72;
  constexpr et_midi_event noteOn{noteOffset, 0x007f0090u | (noteNumber << 8u), 1u, 0u, 0u, 0u};
  render(std::span(&noteOn, 1));
  expect(!sounding(std::span(left).first(noteOffset)) && !sounding(std::span(right).first(noteOffset)),
         "SoundFont stays silent before the host MIDI offset");
  expect(sounding(std::span(left).subspan(noteOffset)) &&
         (EngineHostTestAccess::midiState(*engine, soundFontId) & ET_MIDI_STATE_VOICES) != 0u,
         "SoundFont produces audio and a live voice after the host MIDI offset");

  RuntimePlugin volume;
  volume.logicalId = 72;
  volume.type = "VolumePlugin";
  volume.paramsHash = engine->kernels().at(volume.type).paramsHash;
  volume.packedParameters = {0.0f};
  pipeline.plugins.push_back(PluginState{72, "Volume", true});
  const std::vector<RuntimePlugin> runtimes{player, volume};
  expect(engine->rebuild(pipeline, runtimes, &error), "add effect beside active SoundFont");
  render();
  expect(sounding(std::span(left).first(32)), "unrelated topology edit preserves the held voice");

  pipeline.plugins.front().enabled = false;
  expect(engine->updateDescriptor(pipeline, &error), "disable SoundFont through descriptor");
  constexpr et_midi_event noteOff{0u, 0x80u | (noteNumber << 8u), 1u, 0u, 0u, 0u};
  render(std::span(&noteOff, 1));
  expect(!sounding(std::span(left)), "disabled instrument produces no audio");
  pipeline.plugins.front().enabled = true;
  expect(engine->updateDescriptor(pipeline, &error), "re-enable SoundFont through descriptor");
  engine->discardTelemetry();
  // The bank can still emit SF2 effect tails after input keys and sample
  // voices are released. Mixer frame 35 reports those two states separately.
  std::array<std::uint8_t, 4096> packet{};
  bool receivedMixer = false;
  bool heldNote = false;
  std::uint32_t voices = 0;
  const auto read16 = [](const std::uint8_t *bytes) {
    return static_cast<std::uint32_t>(bytes[0]) | (static_cast<std::uint32_t>(bytes[1]) << 8u);
  };
  for (int block = 0; block < 16; ++block) {
    render();
    std::uint32_t dropped = 0;
    const auto bytes = engine->readTelemetry(packet, dropped);
    for (std::uint32_t offset = 0; offset + 16u <= bytes;) {
      const auto *header = packet.data() + offset;
      const auto size = read16(header + 12u);
      if (size > bytes - offset - 16u) break;
      if (read16(header) == 35u && read16(header + 2u) == 3u &&
          u32(header + 4u) == soundFontId && size == 588u) {
        const auto *mixer = header + 16u;
        voices = read16(mixer);
        heldNote = (mixer[8u + 16u + noteNumber / 8u] & (1u << (noteNumber % 8u))) != 0u;
        receivedMixer = true;
      }
      offset += (16u + size + 3u) & ~3u;
    }
  }
  expect(receivedMixer && !heldNote && voices == 0,
         "omitted node cannot keep notes or sample voices held after re-enable");

  auto staleStereoUpdate = engine->createAssetUpdate(asset, false, &error);
  expect(staleStereoUpdate && engine->captureAssetUpdate(*staleStereoUpdate) &&
         EngineHost::prepareAssetUpdate(*staleStereoUpdate), "prepare a stereo bank update");
  pipeline.plugins.front().channel = "1";
  AudioCommand widthChange;
  std::uint64_t revision = 0;
  expect(engine->makeDescriptorCommand(pipeline, runtimes, widthChange, &error) &&
         !engine->applyDescriptorCommand(widthChange, revision, &error) &&
         !engine->updateDescriptor(pipeline, &error),
         "descriptor-only updates cannot change the instrument's processing width");
  expect(engine->rebuild(pipeline, runtimes, &error) &&
         !engine->applyAssetUpdate(*staleStereoUpdate, true) &&
         EngineHostTestAccess::cachedBankChannels(*engine, soundFontId) == 1 &&
         engine->assetState(soundFontId, 0) == ET_ASSET_STATE_ACTIVE,
         "route rebuild prepares the cached mono bank and rejects the stale stereo update");
  auto newMonoUpdate = engine->createAssetUpdate(asset, false, &error);
  expect(newMonoUpdate && engine->captureAssetUpdate(*newMonoUpdate) &&
         EngineHost::prepareAssetUpdate(*newMonoUpdate) &&
         !engine->applyAssetUpdate(*newMonoUpdate) &&
         engine->applyAssetUpdate(*newMonoUpdate, true),
         "incoming bank is prepared against the current native channel width");
  engine->finishAssetUpdate(*newMonoUpdate);
  expect(EngineHostTestAccess::cachedBankChannels(*engine, soundFontId) == 1,
         "renderer metadata cannot replace native mono geometry with stereo");
  render(std::span(&noteOn, 1));
  expect(sounding(std::span(left)) && !sounding(std::span(right)),
         "newly installed mono bank renders only to the selected channel");

  pipeline.plugins.front().channel.reset();
  channels = 1;
  rate = 44100.0;
  expect(engine->prepare(rate, channels, frames, EngineHost::kDefaultTelemetryBytes, &error) &&
         engine->rebuild(pipeline, runtimes, &error), "rebuild cached SoundFont at mono and new rate");
  render(std::span(&noteOn, 1));
  expect(engine->assetState(soundFontId, 0) == ET_ASSET_STATE_ACTIVE &&
         sounding(std::span(left)), "reconfigured instrument uses the cached pages");

  EngineHostTestAccess::invalidateCachedBank(*engine, soundFontId);
  expect(engine->prepare(rate, channels, frames, EngineHost::kDefaultTelemetryBytes, &error) &&
         engine->rebuild(pipeline, runtimes, &error), "invalid cached bank does not strand the pipeline");
  const auto diagnostic = engine->processFailureDiagnostic();
  expect(engine->assetState(soundFontId, 0) == ET_ASSET_STATE_ERROR &&
         diagnostic.error == EngineHost::ProcessError::sampleAssetUnavailable,
         "failed replay publishes an actionable instrument error");
  render();
  expect(engine->assetState(soundFontId, 0) == ET_ASSET_STATE_ERROR &&
         engine->processFailureDiagnostic().sequence == diagnostic.sequence,
         "ordinary audio keeps the existing error without publishing it again");
  asset.processingChannels = 1;
  expect(engine->setAsset(std::move(asset), &error) &&
         engine->assetState(soundFontId, 0) == ET_ASSET_STATE_ACTIVE,
         "reloading a valid instrument clears the replay error");

  const auto cc = [](const std::uint32_t controller, const std::uint32_t value) {
    return et_midi_event{0u, 0xb0u | (controller << 8u) | (value << 16u), 0u, 0u, 0u, 0u};
  };
  for (int block = 0; block < 32; ++block) render();
  const std::array mixerEdits{
      et_midi_event{0u, 0u, ET_MIDI_SYSTEM_XG, ET_MIDI_SYSTEM_RESET, 0u, 0u},
      et_midi_event{0u, 0x010100u, 0u, ET_MIDI_DRUM_MODE, 0u, 0u},
      cc(32, 1), et_midi_event{0u, 0x02c0u, 0u, 0u, 0u, 0u},
      cc(0, 0), cc(32, 3), cc(7, 77), cc(10, 55), cc(11, 84), cc(91, 31), cc(93, 9)};
  render(mixerEdits);
  for (int block = 0; block < 8; ++block) render();
  const auto matchesMixer = [](const std::optional<SoundFontMixerState> &state) {
    if (!state) return false;
    const auto &row = state->channels[0];
    return state->system == ET_MIDI_SYSTEM_XG && state->drumParts == 0x202u &&
           state->channels[1].selectedBank == 128u &&
           row.selectedBank == 1 && row.program == 2 && row.bankMsb == 0 && row.bankLsb == 3 &&
           row.volume == 77 && row.pan == 55 && row.expression == 84 &&
           row.reverb == 31 && row.chorus == 9;
  };
  const auto mixer = engine->soundFontMixerState(soundFontId);
  expect(matchesMixer(mixer), "headless mixer projection survives full UI telemetry delivery");
  engine->reset();
  for (int block = 0; block < 8; ++block) render();
  expect(matchesMixer(engine->soundFontMixerState(soundFontId)),
         "engine activation reset preserves the displayed mixer");
  engine->replaceSoundFontMixerStates({{soundFontId, *mixer}});
  expect(engine->prepare(rate, channels, frames, EngineHost::kDefaultTelemetryBytes, &error) &&
         engine->rebuild(pipeline, runtimes, &error), "restore saved mixer while recreating the engine");
  for (int block = 0; block < 8; ++block) render();
  expect(matchesMixer(engine->soundFontMixerState(soundFontId)),
         "restored mixer preserves active patch and pending bank independently");

  params.midiChannelsOff = 1u << 4u;
  player.packedParameters = packedFixture(params);
  expect(engine->updateParameters(soundFontId, player.packedParameters, params.kHash),
         "disable another MIDI channel while an XG drum part is assigned");
  for (int block = 0; block < 8; ++block) render();
  const auto resetParts = engine->soundFontMixerState(soundFontId);
  expect(resetParts && resetParts->system == ET_MIDI_SYSTEM_GM && resetParts->drumParts == 0x200u &&
         resetParts->channels[1].selectedBank != 128u,
         "a channel-mask edit captures the kernel's reset to the default GM rhythm part");
  engine->replaceSoundFontMixerStates({{soundFontId, *resetParts}});
  expect(engine->prepare(rate, channels, frames, EngineHost::kDefaultTelemetryBytes, &error) &&
         engine->rebuild(pipeline, {player, volume}, &error), "reload the mixer after a channel-mask edit");
  for (int block = 0; block < 8; ++block) render();
  const auto reloadedParts = engine->soundFontMixerState(soundFontId);
  expect(reloadedParts && reloadedParts->drumParts == 0x200u &&
         reloadedParts->channels[1].selectedBank != 128u,
         "restoring the saved mixer keeps the former XG drum part melodic");
}

void testSwingTransport() {
  using Swing = effetune::generated::SwingPluginParams;
  auto engine = std::make_unique<EngineHost>();
  std::string error;
  expect(engine->prepare(48000, 2, 512, EngineHost::kDefaultTelemetryBytes, &error), "prepare Swing");
  // The first Swing is neutral but delays the second one's input by 280 ms.
  PipelineState pipeline;
  pipeline.plugins = {{1, "Swing", true}, {2, "Swing", true}};
  expect(engine->rebuild(pipeline, {
      {1, "SwingPlugin", packedFixture(Swing{0, 0, 0, 0}), Swing::kHash, {}, 0, {}},
      {2, "SwingPlugin", packedFixture(Swing{12.5f, 0, 0, 0}), Swing::kHash, {}, 0, {}}}, &error),
      "build delayed Swing");
  constexpr unsigned delay = 2 * 13440;
  expect(engine->pipelineLatency() == delay && engine->convolutionTailFrames() == 2 * 12480,
         "serial Swing tails add independently of latency");
  constexpr unsigned playing = ET_HOST_TRANSPORT_PLAYING | ET_HOST_TRANSPORT_POSITION_VALID |
                               ET_HOST_TRANSPORT_TEMPO_VALID | ET_HOST_TRANSPORT_BAR_START_VALID;
  unsigned elapsed = 0;
  const auto render = [&](unsigned flags, double start, unsigned beat, unsigned shift,
                          bool bypass = false) {
    std::vector<float> signal(72000);
    signal[beat / 2] = signal[beat + beat / 2] = 1.f;
    auto right = signal;
    EngineHost::ProcessBatch batch;
    expect(engine->beginProcessBatch(batch), "begin sliced Swing render");
    bool ok = true;
    {
      effetune::allocation_guard::Scope guard;
      for (unsigned offset = 0; offset < signal.size() && ok;) {
        const auto count = std::min<unsigned>(317, static_cast<unsigned>(signal.size()) - offset);
        const et_host_transport transport{flags, 60. * 48000. / beat, start + double(offset) / beat,
                                          start + (offset < beat ? -3. : 1.), 4, 4};
        float *channels[]{signal.data() + offset, right.data() + offset};
        ok = batch.processChunk(channels, channels, 2, count, (elapsed + offset) / 48000.,
                                bypass, {}, flags ? &transport : nullptr);
        offset += count;
      }
      ok = batch.finish() && ok;
    }
    elapsed += static_cast<unsigned>(signal.size());
    expect(ok, "Swing clock changes allocate nothing");
    for (auto input : {beat / 2, beat + beat / 2})
      expect(signal[(bypass ? 0 : delay) + input + shift] > .5f, "Swing follows the delayed input's offbeats");
  };
  render(playing, -.75, 24000, 3000);
  render(playing, 10.5, 16000, 2000);
  render(playing & ~ET_HOST_TRANSPORT_PLAYING, 15., 16000, 0);
  render(playing, 0., 24000, 3000);
  render(playing, 3., 24000, 0, true);
  render(0, 0., 24000, 0);
  pipeline.plugins[1].enabled = false;
  expect(engine->updateDescriptor(pipeline, &error) && engine->convolutionTailFrames() == 12480,
         "disabled Swing contributes no tail");
  pipeline.plugins[0].outputBus = 1;
  expect(engine->updateDescriptor(pipeline, &error) && engine->convolutionTailFrames() == 0,
         "an unreturned send contributes no Swing tail");
}

void testSwingTempoAndMeter() {
  using Swing = effetune::generated::SwingPluginParams;
  auto engine = std::make_unique<EngineHost>();
  std::string error;
  expect(engine->prepare(48000, 2, 2048, EngineHost::kDefaultTelemetryBytes, &error), "prepare Swing ramp");
  PipelineState pipeline;
  pipeline.plugins = {{1, "Swing", true}};
  expect(engine->rebuild(pipeline, {
      {1, "SwingPlugin", packedFixture(Swing{12.5f, 0, 0, 0}), Swing::kHash, {}, 0, {}}}, &error),
      "build single Swing");
  constexpr unsigned flags = ET_HOST_TRANSPORT_PLAYING | ET_HOST_TRANSPORT_POSITION_VALID |
                             ET_HOST_TRANSPORT_TEMPO_VALID;
  const auto render = [&](double slope, unsigned block, unsigned slice) {
    engine->reset();
    std::vector<float> signal(81920), right(signal);
    std::array<unsigned, 3> offbeats{};
    unsigned count = 0;
    double ppq = 0.;
    bool ok = true;
    {
      effetune::allocation_guard::Scope guard;
      for (unsigned head = 0; head < signal.size() && ok; head += block) {
        const auto bpm = 120. + slope * (head / block);
        const auto step = bpm / (60. * 48000.);
        if (count < offbeats.size() && ppq + block * step > count + .5) {
          const auto at = head + static_cast<unsigned>(std::round((count + .5 - ppq) / step));
          offbeats[count++] = at;
          signal[at] = right[at] = 1.f;
        }
        EngineHost::ProcessBatch batch;
        ok = engine->beginProcessBatch(batch);
        for (unsigned offset = 0; offset < block && ok; offset += slice) {
          const auto i = head + offset;
          const et_host_transport context{flags, bpm, ppq + offset * step, 0., 4, 4};
          float *channels[]{signal.data() + i, right.data() + i};
          ok = batch.processChunk(channels, channels, 2, slice, i / 48000., false, {}, &context);
        }
        ok = batch.finish() && ok;
        // The host integrates the linear ramp between block timestamps.
        ppq += block * (bpm + .5 * slope) / (60. * 48000.);
      }
    }
    expect(ok && count == offbeats.size(), "render all three offbeats without allocation");
    std::array<std::ptrdiff_t, 3> shifts{};
    for (unsigned i = 0; i < offbeats.size(); ++i) {
      const auto dry = signal.begin() + offbeats[i] + 13440;
      const auto peak = std::max_element(dry - 300, dry + 5000);
      shifts[i] = peak - dry;
      expect(*peak > .5f && (slope == 0. ? shifts[i] == 3000 : shifts[i] > 2700 && shifts[i] < 3300),
             "single Swing moves each offbeat throughout steady and changing tempo");
    }
    if (slope != 0.)
      expect(slope > 0. ? shifts.back() < 3000 : shifts.back() > 3000, "Swing tracks the tempo direction");
    return shifts;
  };
  for (double slope : {0., .01, -.01}) render(slope, 128, 128);
  for (double slope : {.25, -.25}) {
    const auto whole = render(slope, 2048, 2048);
    expect(render(slope, 2048, 8) == whole, "automation slices preserve Swing timing during tempo ramps");
  }

  constexpr unsigned meterFlags = flags | ET_HOST_TRANSPORT_BAR_START_VALID |
                                  ET_HOST_TRANSPORT_TIME_SIGNATURE_VALID;
  for (unsigned slice : {2048u, 32u}) {
    engine->reset();
    std::vector<float> signal(204800);
    for (unsigned input : {60000u, 72000u, 84000u, 96000u, 168000u, 180000u}) signal[input] = 1.f;
    auto right = signal;
    bool ok = true;
    {
      effetune::allocation_guard::Scope guard;
      for (unsigned head = 0; head < signal.size() && ok; head += 2048) {
        EngineHost::ProcessBatch batch;
        ok = engine->beginProcessBatch(batch);
        for (unsigned i = head; i < head + 2048 && ok; i += slice) {
          const et_host_transport context{meterFlags, 120., i / 24000., 3.5 * (head / 84000), 7, 8};
          float *channels[]{signal.data() + i, right.data() + i};
          ok = batch.processChunk(channels, channels, 2, slice, i / 48000., false, {}, &context);
        }
        ok = batch.finish() && ok;
      }
    }
    expect(ok, "render 7/8 Swing without allocation");
    for (unsigned input : {72000u, 84000u, 168000u})
      expect(signal[13440 + input] > .5f, "7/8 Swing leaves the partial quarter and downbeats in place");
    for (unsigned input : {60000u, 96000u, 180000u})
      expect(signal[13440 + input + 3000] > .5f, "7/8 Swing shifts offbeats on both sides of a bar line");
  }
}

void testSwingAnalysisSharing() {
  using Rhythm = effetune::generated::RhythmAnalyzerPluginParams;
  using Swing = effetune::generated::SwingPluginParams;
  auto engine = std::make_unique<EngineHost>();
  std::string error;
  expect(engine->prepare(48000, 2, 128, EngineHost::kDefaultTelemetryBytes, &error),
         "prepare Swing analysis routing");
  const PluginState rhythm{1, "Rhythm Analyzer", true}, swing{3, "Swing", true};
  PipelineState pipeline;
  pipeline.plugins = {rhythm, {2, "Rhythm Analyzer", true}, swing};
  expect(engine->rebuild(pipeline, {
      {1, "RhythmAnalyzerPlugin", packedFixture(Rhythm{40, 240, 0, 1}), Rhythm::kHash, {}, 0, {}},
      {2, "RhythmAnalyzerPlugin", packedFixture(Rhythm{60, 240, 0, 0}), Rhythm::kHash, {}, 0, {}},
      {3, "SwingPlugin", packedFixture(Swing{12.5f, 0, 0, 0}), Swing::kHash, {}, 0, {}},
      {4, "VolumePlugin", {-6}, engine->kernels().at("VolumePlugin").paramsHash, {}, 0, {}}}, &error),
      "build Swing analysis routing");
  std::array<float, 128> left{}, right{};
  float *channels[]{left.data(), right.data()};
  double time = 0.;
  const auto render = [&](unsigned source, Rhythm params, bool bypass = false) {
    EngineHost::ResolvedParameterTarget target;
    EngineHost::ProcessBatch batch;
    expect(engine->beginProcessBatch(batch) && batch.resolveParameterTarget(2, Rhythm::kHash, target),
           "resolve Swing rhythm source");
    bool ok;
    {
      effetune::allocation_guard::Scope guard;
      ok = batch.stageParameters(target, packedFixtureArray(params)) &&
           batch.processChunk(channels, 2, 128, time, bypass) && batch.finish();
    }
    time += 128. / 48000.;
    expect(ok && EngineHostTestAccess::analysisSource(*engine, 3, source),
           "Swing uses the nearest compatible analysis of the same audio");
  };
  render(1, {60, 240, 0, 0});
  render(2, {40, 240, 0, 0});
  render(1, {40, 180, 0, 0});
  render(0, {40, 240, 1, 0});
  render(0, {40, 240, 0, 0}, true);
  render(2, {40, 240, 0, 0});
  pipeline.plugins = {rhythm, {4, "Volume", true}, swing};
  expect(engine->updateDescriptor(pipeline, &error), "insert audio writer before Swing");
  render(0, {40, 240, 0, 0});
  pipeline.plugins = {rhythm, swing};
  pipeline.plugins.front().channel = "1";
  expect(engine->updateDescriptor(pipeline, &error), "change Rhythm Analyzer channel");
  render(0, {40, 240, 0, 0});
}

void testNoteAnalysisSharing() {
  auto engine = std::make_unique<EngineHost>();
  std::string error;
  expect(engine->prepare(48000, 2, 128, EngineHost::kDefaultTelemetryBytes, &error),
         "prepare note analysis routing");
  const auto runtime = [&](std::uint32_t id, const char *type, std::vector<float> parameters) {
    RuntimePlugin result;
    result.logicalId = id;
    result.type = type;
    result.paramsHash = engine->kernels().at(type).paramsHash;
    result.packedParameters = std::move(parameters);
    return result;
  };
  std::vector<RuntimePlugin> plugins{
      runtime(1, "NoteSpectrogramPlugin", packedFixture(effetune::generated::NoteSpectrogramPluginParams{28, 91, 1, 0, 0, 0})),
      runtime(2, "SFZNotePlayerPlugin", packedFixture(sfzDefaults())),
      runtime(3, "VolumePlugin", {0}), runtime(4, "NoteSpectrogramPlugin", packedFixture(effetune::generated::NoteSpectrogramPluginParams{29, 91, 1, 0, 0, 0})),
      runtime(5, "RhythmAnalyzerPlugin", packedFixture(effetune::generated::RhythmAnalyzerPluginParams{60, 180, 0, 0})), runtime(6, "LevelMeterPlugin", {})};
  const PluginState note{1, "Note Spectrogram", true}, sfz{2, "SFZ Note Player", true};
  PipelineState pipeline;
  pipeline.plugins = {note, sfz};
  expect(engine->rebuild(pipeline, plugins, &error), "build note analysis routing");
  std::array<float, 128> left{}, right{};
  float *channels[]{left.data(), right.data()};
  double time = 0;
  const auto render = [&](std::uint32_t source, bool bypass = false, std::uint32_t count = 2) {
    bool ok;
    { effetune::allocation_guard::Scope guard;
      ok = engine->tryProcessBlock(channels, count, 128, time, bypass); }
    time += 128.0 / 48000.0;
    expect(ok, "analysis routing updates without allocating or losing a block");
    expect(EngineHostTestAccess::analysisSource(*engine, 2, source), "expected native analysis source");
  };
  const auto route = [&](std::vector<PluginState> nodes, std::uint32_t source,
                         bool samplerWidthChanges = false) {
    pipeline.plugins = std::move(nodes);
    const auto installed = samplerWidthChanges ? engine->rebuild(pipeline, plugins, &error)
                                                : engine->updateDescriptor(pipeline, &error);
    expect(installed, "update analysis descriptor");
    render(source);
  };
  render(1);
  render(0, true);
  render(1);
  render(0, false, 1);
  render(1);
  engine->reset();
  render(1);
  route({sfz, note}, 0);
  route({note, sfz}, 1);
  auto disabled = note;
  disabled.enabled = false;
  route({disabled, sfz}, 0);
  route({PluginState{10, "Section", false}, note,
         PluginState{11, "Section", true}, sfz}, 0);
  route({note, PluginState{11, "Section", false}, sfz}, 0);
  auto different = sfz;
  different.inputBus = 1;
  route({note, different}, 0);
  different = sfz;
  different.channel = "1";
  route({note, different}, 0, true);
  auto monoNote = note;
  monoNote.channel = "1";
  route({monoNote, different}, 1);
  auto sendNote = note;
  sendNote.outputBus = 1;
  route({sendNote, sfz}, 1, true);
  sendNote.inputBus = 1;
  sendNote.outputBus = 0;
  different = sfz;
  different.inputBus = 1;
  route({PluginState{3, "Volume", true, 0, 1}, sendNote, different}, 1);
  route({note, PluginState{4, "Note Spectrogram", true}, sfz}, 0);
  auto mutedNearest = PluginState{4, "Note Spectrogram", false};
  route({note, mutedNearest, sfz}, 1);
  expect(engine->updateParameters(4, plugins[0].packedParameters, plugins[3].paramsHash),
         "match nearest producer range");
  route({note, PluginState{4, "Note Spectrogram", true}, sfz}, 4);
  route({PluginState{4, "Note Spectrogram", true}, sfz}, 4);
  route({note, PluginState{3, "Volume", true}, sfz}, 0);
  route({note, PluginState{3, "Volume", false}, sfz}, 1);
  route({note, PluginState{3, "Volume", true, 0, 1}, sfz}, 1);
  route({note, PluginState{6, "Level Meter", true}, sfz}, 1);
  route({note, PluginState{6, "Level Meter", true, 1, 0}, sfz}, 0);
  route({note, PluginState{5, "Rhythm Analyzer", true}, sfz}, 1);
  EngineHost::ResolvedParameterTarget rhythm;
  {
    EngineHost::ProcessBatch batch;
    expect(engine->beginProcessBatch(batch) &&
           batch.resolveParameterTarget(5, plugins[4].paramsHash, rhythm), "resolve rhythm automation");
    const auto clickOn = packedFixture(effetune::generated::RhythmAnalyzerPluginParams{60, 180, 1, 0});
    const auto clickOff = packedFixture(effetune::generated::RhythmAnalyzerPluginParams{60, 180, 0, 0});
    bool ok;
    { effetune::allocation_guard::Scope guard;
      ok = batch.stageParameters(rhythm, clickOn) && batch.processChunk(channels, 2, 128, time, false); }
    expect(ok && EngineHostTestAccess::analysisSource(*engine, 2, 0), "live metronome writes invalidate sharing");
    time += 128.0 / 48000.0;
    { effetune::allocation_guard::Scope guard;
      ok = batch.stageParameters(rhythm, clickOff) && batch.processChunk(channels, 2, 128, time, false) && batch.finish(); }
    expect(ok && EngineHostTestAccess::analysisSource(*engine, 2, 1), "automation restores pure rhythm sharing");
    time += 128.0 / 48000.0;
  }
  route({note, sfz}, 1);
  const auto changedRange = packedFixture(effetune::generated::NoteSpectrogramPluginParams{29, 91, 1, 0, 0, 0});
  const auto restoredRange = packedFixture(effetune::generated::NoteSpectrogramPluginParams{28, 91, 1, 0, 0, 0});
  expect(engine->updateParameters(1, changedRange, plugins[0].paramsHash), "update source MIDI range");
  render(0);
  auto commands = std::make_unique<AudioCommandQueue>();
  AudioCommand parameters;
  parameters.type = AudioCommandType::setParameters;
  parameters.logicalId = 1;
  parameters.paramsHash = plugins[0].paramsHash;
  parameters.floatCount = effetune::generated::NoteSpectrogramPluginParams::kFloatCount;
  std::copy(restoredRange.begin(), restoredRange.end(), parameters.packed.begin());
  expect(commands->push(parameters), "enqueue restored analysis range");
  expect(engine->tryProcessBlock(channels, 2, 128, time, false, commands.get()), "apply queued range");
  time += 128.0 / 48000.0;
  expect(EngineHostTestAccess::analysisSource(*engine, 2, 1), "queued range restores sharing");
  auto consumerParameters = plugins[1].packedParameters;
  consumerParameters[offsetof(effetune::generated::SFZNotePlayerPluginParams, maximumMidi) / sizeof(float)] = 90;
  expect(engine->updateParameters(2, consumerParameters, plugins[1].paramsHash), "change consumer MIDI range");
  render(0);
  expect(engine->updateParameters(2, plugins[1].packedParameters, plugins[1].paramsHash), "restore consumer range");
  render(1);
  AudioCommand descriptor;
  pipeline.plugins = {sfz};
  expect(engine->makeDescriptorCommand(pipeline, plugins, descriptor, &error), "prepare topology change");
  render(1);
  std::uint64_t revision = 0;
  expect(engine->applyDescriptorCommand(descriptor, revision, &error), "apply topology change");
  render(0);
  route({note, sfz}, 1);
  expect(engine->capturePipelineLatencyUpdate(), "capture sharing latency plan");
  std::uint32_t latency = 0;
  expect(engine->preparePipelineLatencyUpdate(latency), "prepare sharing latency plan");
  render(1);
  { effetune::allocation_guard::Scope guard;
    expect(engine->applyPipelineLatencyUpdate(revision), "apply sharing latency plan"); }
  render(1);
  engine->discardPipelineLatencyUpdate();
  for (const std::size_t bypassed : {0u, 1u}) {
    plugins[bypassed].contextuallyBypassed = true;
    expect(engine->rebuild(pipeline, plugins, &error), "rebuild incompatible analysis execution");
    render(0);
    plugins[bypassed].contextuallyBypassed = false;
  }
  expect(engine->rebuild(pipeline, plugins, &error), "rebuild restores analysis source");
  render(1);
  pipeline.plugins = {note, PluginState{4, "Note Spectrogram", true}, sfz};
  plugins[3].contextuallyBypassed = true;
  expect(engine->rebuild(pipeline, plugins, &error), "rebuild incompatible nearest producer");
  render(0);
  plugins[3].contextuallyBypassed = false;
  pipeline.plugins = {note, sfz};
  expect(engine->rebuild(pipeline, plugins, &error), "rebuild restores eligible pair");
  render(1);

  // A unity writer prevents sharing without changing the reference input signal.
  auto own = std::make_unique<EngineHost>();
  expect(own->prepare(48000, 2, 128, EngineHost::kDefaultTelemetryBytes, &error), "prepare self-analysis reference");
  auto reference = pipeline;
  reference.plugins.insert(reference.plugins.begin() + 1, PluginState{3, "Volume", true});
  expect(own->rebuild(reference, plugins, &error), "build self-analysis reference");
  expect(engine->setAsset(sfzTestAsset(2), &error) && own->setAsset(sfzTestAsset(2), &error),
         "load shared and self-analysis banks");
  std::array<float, 128> referenceLeft{}, referenceRight{};
  float *referenceChannels[]{referenceLeft.data(), referenceRight.data()};
  std::vector<std::uint8_t> timbrePacket(EngineHost::kDefaultTelemetryBytes);
  bool timbreSeen = false;
  for (int pass = 0; pass < 2; ++pass) {
    engine->reset();
    own->reset();
    bool heard = false;
    for (std::uint32_t at = 0; at < 24000;) {
      const auto frames = at % 192 == 0 ? 64u : 128u;
      for (std::uint32_t frame = 0; frame < frames; ++frame) {
        const auto seconds = (at + frame) / 48000.0;
        double value = 0;
        if (seconds >= .1 && seconds < .3) {
          for (int harmonic = 1; harmonic <= 8; ++harmonic)
            value += .1 / harmonic * std::sin(6.283185307179586 * 261.625565 * harmonic * seconds +
                                               .37 * harmonic * harmonic);
        }
        left[frame] = right[frame] = referenceLeft[frame] = referenceRight[frame] = static_cast<float>(value);
      }
      bool ok;
      { effetune::allocation_guard::Scope guard;
        ok = engine->tryProcessBlock(channels, 2, frames, at / 48000.0, false) &&
             own->tryProcessBlock(referenceChannels, 2, frames, at / 48000.0, false); }
      expect(ok, "shared and self-analysis variable blocks remain allocation-free");
      std::uint32_t dropped = 0;
      const auto bytes = engine->readTelemetry(timbrePacket, dropped);
      for (std::uint32_t offset = 0; offset + 16 <= bytes;) {
        const auto payload = static_cast<std::uint32_t>(timbrePacket[offset + 12]) |
                             (static_cast<std::uint32_t>(timbrePacket[offset + 13]) << 8);
        if (timbrePacket[offset] == 31) {
          timbreSeen = true;
          expect(timbrePacket[offset + 2] == 1 && payload == 80,
                 "native bridge preserves timbre event frames beside note analysis");
        }
        offset += (16u + payload + 3u) & ~3u;
      }
      expect(EngineHostTestAccess::analysisSource(*engine, 2, 1) &&
             EngineHostTestAccess::analysisSource(*own, 2, 0), "comparison actually uses distinct analysis paths");
      expect(engine->pipelineLatency() == own->pipelineLatency(), "sharing preserves advertised latency");
      for (std::uint32_t frame = 0; frame < frames; ++frame) {
        expect(left[frame] == referenceLeft[frame] && right[frame] == referenceRight[frame],
               "sharing preserves exact SFZ samples and onset including reset");
        heard = heard || left[frame] != 0;
      }
      at += frames;
    }
    expect(heard, "shared SFZ comparison renders detected notes");
  }
  expect(timbreSeen, "shared note analyzer emits new timbre classifications");
}

void testPreparedSfzAssetsAndPreview() {
  using namespace effetune::plugins::others::sfz;
  auto engine = std::make_unique<EngineHost>();
  std::string error;
  expect(engine->prepare(48000, 2, 128, EngineHost::kDefaultTelemetryBytes, &error), "prepare bank handoff fixture");
  auto params = sfzDefaults();
  RuntimePlugin runtime;
  runtime.logicalId = 55; runtime.type = "SFZNotePlayerPlugin";
  runtime.paramsHash = params.kHash; runtime.packedParameters = packedFixture(params);
  PipelineState pipeline; pipeline.plugins = {PluginState{55, "SFZ Note Player", true}};
  expect(engine->rebuild(pipeline, {runtime}, &error), "build bank handoff fixture");
  auto asset = sfzTestAsset(55);
  const float key = 61;
  std::memcpy(asset.payload.data() + (8u + kHeader + LowKey) * sizeof(float), &key, sizeof(key));
  std::memcpy(asset.payload.data() + (8u + kHeader + HighKey) * sizeof(float), &key, sizeof(key));
  const auto capture = [&](EngineHost::PreparedAssetUpdate &update) {
    effetune::allocation_guard::Scope guard;
    return engine->captureAssetUpdate(update);
  };
  const auto apply = [&](EngineHost::PreparedAssetUpdate &update) {
    effetune::allocation_guard::Scope guard;
    return engine->applyAssetUpdate(update);
  };
  auto first = engine->createAssetUpdate(asset, false, &error);
  expect(first && capture(*first) && EngineHost::prepareAssetUpdate(*first) && apply(*first),
         "SFZ snapshot and activation allocate nothing on engine owner");
  engine->finishAssetUpdate(*first); first.reset();
  expect(engine->convolutionTailFrames() == 0,
         "a prepared SFZ bank's packed word count does not add an impulse tail");
  const auto latency = engine->pipelineLatency();
  std::array<float, 128> left{}, right{}; float *channels[]{left.data(), right.data()};
  const auto preview = [&](float sampleShift) {
    params.previewMidi = -1;
    expect(engine->updateParameters(55, packedFixture(params), params.kHash), "release preview before retrigger");
    left.fill(0); right.fill(0);
    expect(engine->tryProcessBlock(channels, 2, 128, 0, false), "render preview release");
    params.sampleShift = sampleShift; params.previewMidi = 60; params.previewVelocity = 100;
    expect(engine->updateParameters(55, packedFixture(params), params.kHash), "set preview and neighboring sample selection");
    float peak = 0;
    for (int block = 0; block < 12; ++block) {
      left.fill(0); right.fill(0);
      { effetune::allocation_guard::Scope guard;
        expect(engine->tryProcessBlock(channels, 2, 128, block / 375.0, false), "preview renders without allocations"); }
      for (const auto value : left) peak = std::max(peak, std::abs(value));
    }
    return peak;
  };
  expect(preview(0) == 0 && preview(1) > .01f, "sampleShift selects neighboring timbre for preview without detected input notes");
  auto invalid = asset; invalid.payload[0] = 0;
  auto rejected = engine->createAssetUpdate(std::move(invalid), false, &error);
  expect(rejected && capture(*rejected) && !EngineHost::prepareAssetUpdate(*rejected), "malformed bank fails before installation");
  expect(engine->assetState(55, 0) == ET_ASSET_STATE_ACTIVE && preview(1) > .01f,
         "failed replacement retains the playing bank");
  auto older = engine->createAssetUpdate(asset, false, &error);
  auto newer = engine->createAssetUpdate(asset, false, &error);
  expect(older && newer && capture(*older) && EngineHost::prepareAssetUpdate(*older) && capture(*newer) &&
         EngineHost::prepareAssetUpdate(*newer), "prepare superseding requests");
  expect(!apply(*older) && apply(*newer), "only the newest bank request can apply");
  engine->finishAssetUpdate(*newer);
  auto resetStale = engine->createAssetUpdate(asset, false, &error);
  expect(resetStale && capture(*resetStale) && EngineHost::prepareAssetUpdate(*resetStale), "prepare request before reset");
  engine->reset();
  expect(!apply(*resetStale) && engine->pipelineLatency() == latency, "reset invalidates captured request and retains latency");
  RuntimeAsset clear; clear.logicalId = 55;
  auto cleared = engine->createAssetUpdate(clear, true, &error);
  expect(cleared && capture(*cleared) && EngineHost::prepareAssetUpdate(*cleared) && apply(*cleared),
         "clear uses the same bounded handoff");
  engine->finishAssetUpdate(*cleared);
  expect(engine->assetState(55, 0) == ET_ASSET_STATE_NONE && engine->assetFootprint(EngineHost::kSfzAssetBudgetBytes, {}) == 0,
         "clear retires the bank and releases its replay budget off audio");
  auto removed = engine->createAssetUpdate(asset, false, &error);
  expect(removed && capture(*removed) && EngineHost::prepareAssetUpdate(*removed), "prepare request before node deletion");
  expect(engine->rebuild({}, {}, &error) && !apply(*removed), "deleted instance cannot receive an old bank");
}

void testBackupExport() {
  const auto directory = std::filesystem::temp_directory_path() /
      ("effetune-backup-test-" + std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
  std::filesystem::create_directory(directory);
  const auto destination = directory / "backup.zip";
  { std::ofstream file(destination, std::ios::binary); file << "original"; }
  const auto contents = [&] {
    std::ifstream file(destination, std::ios::binary);
    return std::string(std::istreambuf_iterator<char>(file), {});
  };
  bridge::BackupExport writer;
  std::string error;
  expect(writer.begin(destination, 4, &error), "begin backup");
  expect(!writer.append(1, "AAECAw==", &error), "reject wrong offset");
  expect(contents() == "original", "wrong offset preserves destination");
  expect(writer.begin(destination, 4, &error) && writer.append(0, "AAE=", &error), "stage partial backup");
  expect(!writer.commit(&error) && contents() == "original", "truncated backup preserves destination");
  expect(writer.begin(destination, 4, &error), "begin cancelled backup");
  writer.cancel();
  expect(contents() == "original", "cancel preserves destination");
  expect(!writer.begin(destination, bridge::BackupExport::maximumBytes + 1, &error), "reject oversize backup");
  expect(writer.begin(destination, 4, &error) && writer.append(0, "AAECAw==", &error) && writer.commit(&error), "commit binary backup");
  expect(contents() == std::string("\0\1\2\3", 4), "binary backup including NUL is exact");
  expect(std::distance(std::filesystem::directory_iterator(directory), std::filesystem::directory_iterator{}) == 1,
         "staging files are cleaned up");
  std::filesystem::remove(destination);
  std::filesystem::remove(directory);
}
} // namespace

int main() {
  try {
    testDeferredBassLatency();
    testJustIntonationLatency();
    testSpeakerVirtualizerTail();
    testOutputAnalyzers();
    testTelemetrySourceLifetimes();
    testCustomMeterAndLongScope();
    testOutputAnalyzerClockFollowsConsumedAudio();
    testInstanceResetAndPreviewMeasurementGate();
    testSpectrumCapture();
    testSpectrumRouter();
    testCircuitFaultPublication();
    testSfzAssetAdmissionAndReplay();
    testSoundFontHostMidiAndReplay();
    testPreparedSfzAssetsAndPreview();
    testNoteAnalysisSharing();
    testSwingTransport();
    testSwingTempoAndMeter();
    testSwingAnalysisSharing();
    testBackupExport();
    std::cout << "Upstream integration tests passed\n";
  } catch (const std::exception &error) {
    std::cerr << error.what() << '\n';
    return 1;
  }
}
