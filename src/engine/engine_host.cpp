#include "engine/engine_host.h"

#include "engine/latency.h"
#include "engine.h"
#include "registry.h"
#include "TonalBalanceEQPluginParams.h"
#include "NoteSpectrogramPluginParams.h"
#include "IRReverbPluginParams.h"
#include "effetune/dsp/halfband.h"
#include "SFZNotePlayerPluginParams.h"
#include "RhythmAnalyzerPluginParams.h"
#include "DisplayDspPolicy.h"
#include "../plugins/others/sfz/bank.h"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <iterator>
#include <limits>
#include <new>
#include <stdexcept>
#include <string_view>
#include <tuple>
#include <utility>

#if defined(_M_IX86) || defined(_M_X64) || defined(__i386__) || defined(__x86_64__)
#include <xmmintrin.h>
#endif

namespace effetune::vst {

struct EngineHost::LatencyUpdateStorage {
  effetune::Engine::PipelineLatencySnapshot snapshot;
  std::unique_ptr<effetune::Engine::PipelineLatencyUpdate> update;
  std::uint64_t revision = 0;
};

struct EngineHost::PreparedAssetUpdate::Storage {
  effetune::Engine::InstanceAssetSnapshot snapshot;
  effetune::Engine::InstanceAssetUpdate update;
  effetune::Engine::InstanceAssetUpdate failedActivation;
  RuntimeAsset asset;
  Engine *owner = nullptr;
  double sampleRate = 0.0;
  std::uint32_t maxFrames = 0;
  std::uint32_t footprintLimit = 0;
  bool soundFont = false;
  bool samplePlayer = false;
  bool reuseResident = false;
  bool clear = false;
  bool applied = false;
  std::uint64_t requestRevision = 0;
};

struct EngineHost::SoundFontMixerProjection {
  std::atomic<std::uint64_t> sequence{0};
  std::array<std::atomic<std::uint64_t>, 16> rows{};
  std::atomic<std::uint32_t> systemAndParts{0};

  void publish(const SoundFontMixerState &state) noexcept {
    static_assert(std::atomic<std::uint64_t>::is_always_lock_free);
    sequence.fetch_add(1u, std::memory_order_acq_rel);
    systemAndParts.store((std::uint32_t{state.drumParts} << 8u) | state.system,
                         std::memory_order_release);
    for (std::size_t index = 0; index < rows.size(); ++index) {
      const auto &row = state.channels[index];
      const std::array values{row.bankMsb, row.bankLsb, row.program, row.volume,
                              row.pan, row.expression, row.reverb, row.chorus};
      auto packed = std::uint64_t{row.selectedBank} << 56u;
      for (std::size_t field = 0; field < values.size(); ++field)
        packed |= std::uint64_t{values[field] & 0x7fu} << (7u * field);
      rows[index].store(packed, std::memory_order_release);
    }
    sequence.fetch_add(1u, std::memory_order_release);
  }

  [[nodiscard]] std::optional<SoundFontMixerState> read() const noexcept {
    for (;;) {
      const auto before = sequence.load(std::memory_order_acquire);
      if (before == 0u) return std::nullopt;
      if ((before & 1u) != 0u) continue;
      const auto result = readRows();
      if (before == sequence.load(std::memory_order_acquire)) return result;
    }
  }

  [[nodiscard]] std::optional<SoundFontMixerState> readOnOwner() const noexcept {
    // The owner is the only publisher, so it never retries.
    if (sequence.load(std::memory_order_relaxed) == 0u) return std::nullopt;
    return readRows();
  }

private:
  [[nodiscard]] SoundFontMixerState readRows() const noexcept {
    SoundFontMixerState result;
    const auto settings = systemAndParts.load(std::memory_order_acquire);
    result.system = static_cast<std::uint8_t>(settings & 0xffu);
    result.drumParts = static_cast<std::uint16_t>(settings >> 8u);
    for (std::size_t index = 0; index < rows.size(); ++index) {
      const auto packed = rows[index].load(std::memory_order_acquire);
      const auto field = [packed](unsigned bit) {
        return static_cast<std::uint8_t>((packed >> bit) & 0x7fu);
      };
      result.channels[index] = {field(0), field(7), field(14), field(21), field(28),
                                field(35), field(42), field(49),
                                static_cast<std::uint8_t>(packed >> 56u)};
    }
    return result;
  }
};

EngineHost::PreparedAssetUpdate::PreparedAssetUpdate() : storage_(std::make_unique<Storage>()) {}
EngineHost::PreparedAssetUpdate::~PreparedAssetUpdate() = default;

struct EngineHost::TelemetryStorage {
  struct Slot {
    std::array<std::uint8_t, kDefaultTelemetryBytes> bytes{};
    std::uint32_t byteCount = 0;
    std::uint32_t droppedFrames = 0;
    std::optional<std::uint64_t> mixerEndFrame;
  };
  static constexpr std::size_t kSlotCount = 4;
  std::array<Slot, kSlotCount> slots{};
  std::array<std::uint8_t, kDefaultTelemetryBytes> discard{};
  std::atomic<std::size_t> write{0};
  std::atomic<std::size_t> read{0};
  std::atomic<std::uint32_t> producerDroppedFrames{0};
  std::atomic<std::uint32_t> deliveryDroppedFrames{0};
};

namespace {

template <typename IsContextuallyBypassed>
[[nodiscard]] PipelineState pipelineForNativeChannelContext(
    const PipelineState &pipeline, const std::uint32_t outputChannelCount,
    IsContextuallyBypassed &&isContextuallyBypassed) {
  auto routed = pipeline;
  for (auto &plugin : routed.plugins) {
    // The upstream null selection is mono for a mono destination, whereas the
    // packed native -1 channel spec always means a two-channel pair.
    if ((!plugin.channel.has_value() || plugin.channel->empty()) &&
        outputChannelCount == 1u) {
      plugin.channel = "1";
      continue;
    }
    if (!isContextuallyBypassed(plugin.id) || !plugin.channel.has_value()) {
      continue;
    }

    std::uint32_t firstChannel = 0;
    if (*plugin.channel == "34") {
      firstChannel = 2u;
    } else if (*plugin.channel == "56") {
      firstChannel = 4u;
    } else if (*plugin.channel == "78") {
      firstChannel = 6u;
    } else {
      continue;
    }
    // workletRoutingSelection() narrows an execution-bypassed pair to the
    // one remaining channel. With none remaining it skips the node, which the
    // unchanged pair spec already makes the native engine do as well.
    if (outputChannelCount == firstChannel + 1u) {
      plugin.channel = std::to_string(firstChannel + 1u);
    }
  }
  return routed;
}

#if defined(_M_IX86) || defined(_M_X64) || defined(__i386__) || defined(__x86_64__)
class ScopedMxcsrDenormalFlush final {
public:
  ScopedMxcsrDenormalFlush() noexcept : previous_(_mm_getcsr()) {
    _mm_setcsr(previous_ | kFlushToZero | kDenormalsAreZero);
  }

  ~ScopedMxcsrDenormalFlush() noexcept { _mm_setcsr(previous_); }

  ScopedMxcsrDenormalFlush(const ScopedMxcsrDenormalFlush &) = delete;
  ScopedMxcsrDenormalFlush &operator=(const ScopedMxcsrDenormalFlush &) = delete;

private:
  static constexpr unsigned int kFlushToZero = 1u << 15u;
  static constexpr unsigned int kDenormalsAreZero = 1u << 6u;

  unsigned int previous_ = 0;
};
#endif

[[nodiscard]] std::uint32_t countTelemetryFrames(const std::uint8_t *bytes,
                                                 const std::uint32_t byteCount) noexcept {
  std::uint32_t count = 0;
  std::uint32_t offset = 0;
  while (byteCount - offset >= 16u) {
    const auto payload = static_cast<std::uint32_t>(bytes[offset + 12u]) |
                         (static_cast<std::uint32_t>(bytes[offset + 13u]) << 8u);
    const auto frameBytes = (16u + payload + 3u) & ~3u;
    if (frameBytes < 16u || frameBytes > byteCount - offset) {
      break;
    }
    ++count;
    offset += frameBytes;
  }
  return count;
}

void addDroppedFrames(std::atomic<std::uint32_t> &destination,
                      const std::uint64_t value) noexcept {
  auto current = destination.load(std::memory_order_relaxed);
  for (;;) {
    const auto sum = std::min<std::uint64_t>(
        std::numeric_limits<std::uint32_t>::max(), static_cast<std::uint64_t>(current) + value);
    if (destination.compare_exchange_weak(current, static_cast<std::uint32_t>(sum),
                                          std::memory_order_release,
                                          std::memory_order_relaxed)) {
      return;
    }
  }
}

[[nodiscard]] std::uint32_t readUint32(const std::uint8_t *bytes) noexcept {
  return static_cast<std::uint32_t>(bytes[0]) |
         (static_cast<std::uint32_t>(bytes[1]) << 8u) |
         (static_cast<std::uint32_t>(bytes[2]) << 16u) |
         (static_cast<std::uint32_t>(bytes[3]) << 24u);
}

// In engine frames, excluding the separately reported group delay.
std::uint32_t impulseTailFrames(const RuntimeAsset &asset, std::uint32_t kernelIndex) noexcept {
  if (asset.formatTag != ET_ASSET_F32_MULTICH || !asset.frames) return 0;
  if (asset.topology == 0u &&
      std::string_view(registry::at(kernelIndex)->typeName) == "SpeakerVirtualizerPlugin") {
    // SpeakerMatrix::build has validated the nested matrix and optional
    // true-stereo room IR. They run in parallel at the engine sample rate.
    constexpr std::size_t header = 32, pathBytes = 12;
    if (asset.payload.size() < 2 * header) return 0;
    const auto *matrix = asset.payload.data() + header;
    const auto taps = readUint32(matrix + 8);
    const auto paths = readUint32(matrix + 20);
    const auto room = 2 * header + paths * (pathBytes + sizeof(float) * taps);
    return room + header <= asset.payload.size()
               ? std::max(taps, readUint32(asset.payload.data() + room + 8))
               : taps;
  }
  // The multichannel float container also carries sample banks and model
  // coefficients. Only the IR layouts give frames the meaning of a tap count.
  const bool impulseLayout =
      (asset.topology == 1u && asset.channels == 1u) ||                         // mono
      (asset.topology == 2u && asset.channels == asset.processingChannels) ||    // independent
      (asset.topology == 3u && asset.channels == 4u) ||                         // true stereo
      (asset.topology == 4u && asset.pathCount != 0u);                          // matrix
  if (!impulseLayout) return 0;
  const auto divider = std::max(1u, asset.rateDivider);
  return (asset.frames - 1u) * divider +
      2u * static_cast<std::uint32_t>(dsp::Halfband2x::kLatency) * (divider - 1u) + 1u;
}

[[nodiscard]] std::uint64_t assetKey(const std::uint32_t logicalId, const std::uint32_t slot) noexcept {
  return (static_cast<std::uint64_t>(logicalId) << 32u) | slot;
}

[[nodiscard]] bool sameAsset(const RuntimeAsset &left, const RuntimeAsset &right) noexcept {
  return left.streamGeneration == 0 && right.streamGeneration == 0 &&
         left.logicalId == right.logicalId && left.slot == right.slot &&
         left.formatTag == right.formatTag && left.channels == right.channels &&
         left.frames == right.frames && left.topology == right.topology &&
         left.headBlock == right.headBlock && left.rateDivider == right.rateDivider &&
         left.pathCount == right.pathCount && left.inputCount == right.inputCount &&
         left.processingChannels == right.processingChannels &&
         left.footprintBytes == right.footprintBytes && left.payload == right.payload;
}

[[nodiscard]] std::uint32_t readUint16(const std::uint8_t *bytes) noexcept {
  return bytes[0] | (static_cast<std::uint32_t>(bytes[1]) << 8u);
}

[[nodiscard]] AssetBeginInfo assetInfo(const RuntimeAsset &asset) noexcept {
  return {asset.channels, asset.frames, asset.topology, asset.headBlock, asset.rateDivider,
          asset.pathCount, asset.inputCount, asset.processingChannels, asset.footprintBytes,
          static_cast<std::uint32_t>(asset.payload.size())};
}

[[nodiscard]] bool prepareGenericAsset(const Engine::InstanceAssetSnapshot &snapshot,
                                       Engine::InstanceAssetUpdate &update,
                                       const RuntimeAsset &asset) noexcept {
  const auto info = assetInfo(asset);
  return Engine::prepareInstanceAssetUpdate(snapshot, info, asset.payload.data(), info.byteSize,
                                            asset.formatTag, update) == ET_OK &&
         !update.hasPreparationError();
}

[[nodiscard]] bool assetPreparationPending(const std::uint32_t state) noexcept {
  const auto phase = state & 0xffu;
  return phase == ET_ASSET_STATE_STAGED || phase == ET_ASSET_STATE_PREPARING;
}

[[nodiscard]] bool hasResidentAsset(const std::uint32_t state) noexcept {
  return assetPreparationPending(state) || (state & 0xffu) == ET_ASSET_STATE_ACTIVE;
}

[[nodiscard]] std::uint64_t retainedPageBytes(const RuntimeAsset &asset) noexcept {
  std::uint64_t bytes = asset.initialPages.capacity() * sizeof(RuntimeSamplePage);
  for (const auto &page : asset.initialPages)
    bytes += page.pcm.capacity() * sizeof(float);
  return bytes;
}

void sortSamplePages(RuntimeAsset &asset) {
  std::sort(asset.initialPages.begin(), asset.initialPages.end(), [](const auto &a, const auto &b) {
    return std::tie(a.sample, a.index) < std::tie(b.sample, b.index);
  });
}

[[nodiscard]] bool hasCompletePageSet(
    const RuntimeAsset &asset, const plugins::others::sfz::SFZBank::ControlLayout &layout) noexcept {
  namespace sfz = plugins::others::sfz;
  if (!layout.streamed) return asset.streamGeneration == 0 && asset.initialPages.empty();
  if (asset.streamGeneration == 0 || asset.initialPages.size() > EngineHost::kMaxSamplePages)
    return false;
  constexpr auto pageFrames = sfz::SamplePageCache::kPageFrames;
  static_assert(pageFrames == EngineHost::kSamplePageFrames);
  std::size_t nextPage = 0;
  for (std::uint32_t sample = 0; sample < layout.sampleCount; ++sample) {
    const auto *record = asset.payload.data() + 32u +
        4u * (layout.sampleOffset + sample * (layout.loading ? 16u : 12u));
    const auto frames = readUint32(record) | (std::uint64_t{readUint32(record + 4u)} << 32u);
    const auto channels = readUint32(record + 8u);
    for (std::uint64_t index = 0, remaining = frames; remaining != 0; ++index) {
      if (nextPage == asset.initialPages.size()) return false;
      const auto &page = asset.initialPages[nextPage++];
      const auto count = std::min<std::uint64_t>(pageFrames, remaining);
      if (page.sample != sample || page.index != index || page.flags != 1u ||
          page.frames != count || page.channels != channels ||
          page.pcm.size() != count * channels) return false;
      remaining -= count;
    }
  }
  return nextPage == asset.initialPages.size();
}

[[nodiscard]] bool prepareSamplePlayerAsset(
    Engine &engine, const Engine::InstanceAssetSnapshot &snapshot,
    Engine::InstanceAssetUpdate &update, const RuntimeAsset &asset, const bool soundFont,
    const double sampleRate, const std::uint32_t maxFrames, const std::uint32_t processingChannels,
    const std::uint32_t footprintLimit,
    std::uint32_t *preparedFootprint = nullptr) noexcept {
  using Bank = plugins::others::sfz::SFZBank;
  auto info = assetInfo(asset);
  info.processingChannels = processingChannels;
  Bank::ControlLayout layout;
  if (Bank::controlLayout(info, asset.payload, asset.formatTag, layout) != ET_OK ||
      !hasCompletePageSet(asset, layout)) return false;
  std::uint64_t extra = 0;
  if (et_sample_player_preparation_bytes(asset.payload.data(), info.byteSize, info.byteSize,
          asset.formatTag, static_cast<float>(sampleRate), info.processingChannels, maxFrames, 0.0,
          &extra, soundFont ? ET_SAMPLE_PLAYER_MAIN : ET_SAMPLE_PLAYER_NOTE) != ET_OK ||
      extra > footprintLimit) return false;
  const auto required = std::max<std::uint64_t>(info.footprintBytes, info.byteSize + extra);
  if (required + retainedPageBytes(asset) > footprintLimit) return false;
  info.footprintBytes = static_cast<std::uint32_t>(required);
  if (Engine::prepareInstanceAssetUpdate(snapshot, info, asset.payload.data(), info.byteSize,
                                        asset.formatTag, update) != ET_OK) return false;
  if (layout.streamed) {
    if (engine.configureInstanceAssetStream(update, asset.streamGeneration) != ET_OK) return false;
    for (const auto &page : asset.initialPages) {
      if (engine.publishInstanceAssetSamplePage(update, asset.streamGeneration, page.sample,
              page.index, page.pcm.data(), page.frames, page.channels, page.flags) != ET_OK)
        return false;
    }
  }
  if (preparedFootprint != nullptr) *preparedFootprint = info.footprintBytes;
  return true;
}

[[nodiscard]] bool activateSamplePlayerStream(
    Engine &engine, const et_instance instance, const std::uint64_t generation,
    Engine::InstanceAssetUpdate &failedActivation) noexcept {
  // Reasserting the generation preserves the populated cache and prepares the
  // instance-owned scratch required by the upstream renderer.
  if (generation == 0u || engine.configureInstanceSampleStream(instance, generation) == ET_OK)
    return true;
  Engine::InstanceAssetSnapshot snapshot;
  if (engine.captureInstanceAssetSnapshot(instance, 0, snapshot, 0.0) == ET_OK &&
      Engine::prepareInstanceAssetClear(snapshot, failedActivation) == ET_OK)
    (void)engine.applyInstanceAssetUpdate(failedActivation);
  return false;
}

void writeUint32(std::uint8_t *bytes, const std::uint32_t value) noexcept {
  bytes[0] = static_cast<std::uint8_t>(value & 0xffu);
  bytes[1] = static_cast<std::uint8_t>((value >> 8u) & 0xffu);
  bytes[2] = static_cast<std::uint8_t>((value >> 16u) & 0xffu);
  bytes[3] = static_cast<std::uint8_t>((value >> 24u) & 0xffu);
}

[[nodiscard]] bool validDescriptor(const std::uint8_t *bytes,
                                   const std::uint32_t byteCount) noexcept {
  if (bytes == nullptr || byteCount < kPipelineDescriptorHeaderBytes ||
      readUint32(bytes) != kPipelineDescriptorVersion) {
    return false;
  }
  const auto nodeCount = readUint32(bytes + 4u);
  return nodeCount <= kMaxPipelineNodes &&
         byteCount == kPipelineDescriptorHeaderBytes +
                          nodeCount * kPipelineDescriptorNodeBytes;
}

[[nodiscard]] bool midiNodeRuns(const std::uint8_t *node, const std::uint32_t channels) noexcept {
  if (node[4] == 0u || node[8] == 0u) return false;
  const auto spec = static_cast<std::int8_t>(node[7]);
  if (spec == -2) return true;
  if (spec == -1) return channels >= 2u;
  const auto required = spec >= 16 ? static_cast<std::uint32_t>(spec - 16) * 2u + 2u :
                                    static_cast<std::uint32_t>(spec) + 1u;
  return channels >= required;
}

} // namespace

bool EngineHost::stageSwingTransport(InstanceEntry &entry, const et_host_transport *transport,
                                     std::uint32_t frames, std::uint32_t blockFrames) noexcept {
  auto &clock = entry.swingClock;
  constexpr auto required = ET_HOST_TRANSPORT_PLAYING | ET_HOST_TRANSPORT_TEMPO_VALID |
                            ET_HOST_TRANSPORT_POSITION_VALID;
  if (transport && (transport->flags & required) == required &&
      std::isfinite(transport->tempo_bpm) && transport->tempo_bpm > 0. &&
      std::isfinite(transport->ppq_position)) {
    Engine::PipelineTapLatency tap;
    if (!engine_->pipelineTapLatency(entry.instance, tap)) {
      clock = {};
      return true; // Inactive node.
    }
    // Tap latency counts from the input tap to the pipeline output.
    const auto delay = engine_->pipelineLatency() - tap.input;
    const auto speed = transport->tempo_bpm / 60.;
    const auto step = speed / sampleRate_;
    const auto hostPpq = transport->ppq_position;
    const auto ppq = hostPpq - delay * step;
    if (step > 0. && std::isfinite(ppq)) {
      // Automation slices extrapolate a single host timestamp. The next
      // timestamp can include a tempo ramp over the entire preceding block.
      const auto ramp = clock.blockFrames * (step - clock.step);
      const auto error = hostPpq - clock.expectedPpq;
      const bool continuous = clock.blockFrames && clock.inputDelay == delay &&
          error >= std::min(0., ramp) - step && error <= std::max(0., ramp) + step;
      const auto beat = clock.nextBeat;
      clock.expectedPpq = hostPpq + frames * step;
      clock.step = step;
      clock.blockFrames = blockFrames;
      clock.inputDelay = delay;
      // Each changed speed restarts Swing's grid. Let the current quarter
      // finish, then apply the new speed on the exact in-block beat frame.
      const auto offset = continuous ? std::max(0., std::floor((beat - ppq) / step + .5)) : 0.;
      if (offset >= frames) return true;
      const auto anchor = continuous ? beat : ppq;
      const auto end = ppq + (frames - .5) * step;
      double shift = 0.;
      if ((transport->flags & ET_HOST_TRANSPORT_BAR_START_VALID) &&
          std::isfinite(transport->bar_start_ppq)) {
        auto bar = transport->bar_start_ppq;
        if ((transport->flags & ET_HOST_TRANSPORT_TIME_SIGNATURE_VALID) &&
            transport->time_signature_numerator && transport->time_signature_denominator) {
          const auto length = 4. * transport->time_signature_numerator / transport->time_signature_denominator;
          // Locate the bar at the delayed input. At the last incomplete
          // quarter, align to the next downbeat before a warp can cross it.
          bar += std::floor((end - bar) / length) * length;
          if (end - bar >= std::floor(length)) bar += length;
        }
        shift = std::ceil(bar) - bar;
      }
      clock.nextBeat = std::ceil(end + shift) - shift;
      // A whole-beat offset keeps preroll nonnegative on the MIDI timeline.
      constexpr double span = 1048576.;
      const auto seconds = span + std::fmod(anchor + shift, span);
      return engine_->setInstanceMidiTransport(entry.instance, static_cast<std::uint64_t>(offset),
          seconds, speed, 3. * span, ET_MIDI_TRANSPORT_ENABLED | ET_MIDI_TRANSPORT_PLAYING) == ET_OK;
    }
  }
  // Explicitly release the previous clock so shared or local detection resumes.
  clock = {};
  return engine_->setInstanceMidiTransport(entry.instance, 0, 0., 1., 0., 0) == ET_OK;
}

EngineHost::EngineHost()
    : latencyUpdate_(std::make_unique<LatencyUpdateStorage>()),
      telemetry_(std::make_unique<TelemetryStorage>()) {
  if (et_abi_version() != EFFETUNE_DSP_ABI_VERSION) {
    throw std::runtime_error("Unsupported EffeTune DSP ABI");
  }
  engine_ = std::make_unique<effetune::Engine>();
  engine_->setPipelineObserver([](void *context, et_instance instance, const float *audio,
                                  std::uint32_t channels, std::uint32_t frames,
                                  std::uint32_t latency, bool before) noexcept {
    auto &host = *static_cast<EngineHost *>(context);
    const auto found = host.spectrumInstanceIds_.find(instance);
    if (found != host.spectrumInstanceIds_.end()) {
      std::uint32_t tapDelay = 0;
#ifdef EFFETUNE_HAS_NATIVE_SPECTRUM_TAP
      if (!before && host.spectrumCapture_.capturing()) {
        effetune::Engine::PipelineTapLatency timing;
        if (host.engine_->pipelineTapLatency(instance, timing)) tapDelay = timing.output;
      }
#endif
      host.spectrumCapture_.observe(found->second, audio, channels, frames, latency,
          host.sampleRate_, static_cast<std::uint64_t>(host.processedFrames_), before, tapDelay);
    }
  }, this);
  discoverKernels();
}

EngineHost::~EngineHost() {
  std::scoped_lock lock(engineMutex_);
  clearInstancesUnlocked();
}

void EngineHost::setError(std::string *destination, std::string message) {
  if (destination != nullptr) {
    *destination = std::move(message);
  }
}

void EngineHost::discoverKernels() {
  kernels_.clear();
  const auto count = et_kernel_count();
  for (std::uint32_t index = 0; index < count; ++index) {
    const auto length = et_kernel_name(index, nullptr, 0);
    if (length <= 0) {
      continue;
    }
    std::string name(static_cast<std::size_t>(length) + 1u, '\0');
    if (et_kernel_name(index, name.data(), static_cast<std::uint32_t>(name.size())) < 0) {
      continue;
    }
    name.resize(static_cast<std::size_t>(length));
    kernels_.emplace(std::move(name),
                     KernelInfo{index, et_kernel_params_hash(index),
                                et_kernel_param_bytes_capacity(index),
                                et_kernel_asset_capacity(index, 0u)});
  }
}

bool EngineHost::prepare(const double sampleRate, const std::uint32_t channels,
                         const std::uint32_t maxFrames,
                         const std::uint32_t telemetryBytes, std::string *error) {
  if (!std::isfinite(sampleRate) || sampleRate <= 0.0 || channels == 0 ||
      channels > kMaxChannels || maxFrames == 0 || telemetryBytes == 0) {
    setError(error, "Invalid DSP prepare configuration");
    return false;
  }
  std::scoped_lock lock(engineMutex_);
  clearInstancesUnlocked();
  const auto status =
      engine_->prepare(static_cast<float>(sampleRate), channels,
                        std::max(maxFrames, kMinimumArenaFrames),
                        telemetryBytes);
  if (status != ET_OK) {
    prepared_ = false;
    setError(error, "et_engine_prepare failed with status " + std::to_string(status));
    return false;
  }
  if (engine_->setTelemetryRate(60.0f) != ET_OK) {
    prepared_ = false;
    setError(error, "Unable to set DSP telemetry rate");
    return false;
  }
  combined_ = engine_->combined();
  if (combined_ == nullptr) {
    prepared_ = false;
    setError(error, "DSP combined arena is unavailable");
    return false;
  }
  sampleRate_ = sampleRate;
  channels_ = channels;
  maxProcessFrames_ = maxFrames;
  spectrumCapture_.prepare(maxFrames, sampleRate);
  processedFrames_ = 0.0;
  prepared_ = true;
  activeDescriptorByteCount_ = 0;
  const auto previousLatency = pipelineLatency_.exchange(0, std::memory_order_acq_rel);
  if (previousLatency != 0) {
    latencyRevision_.fetch_add(1, std::memory_order_acq_rel);
  }
  telemetry_->read.store(0, std::memory_order_release);
  telemetry_->write.store(0, std::memory_order_release);
  telemetry_->producerDroppedFrames.store(0, std::memory_order_release);
  telemetry_->deliveryDroppedFrames.store(0, std::memory_order_release);
  return true;
}

void EngineHost::reset() {
  std::scoped_lock lock(engineMutex_);
  spectrumCapture_.invalidate();
  if (prepared_) {
    (void)engine_->reset();
    for (auto &[id, entry] : instances_) {
      (void)id;
      entry.midiRendering = false;
      entry.swingClock = {};
      restoreSoundFontMixerUnlocked(entry);
    }
    refreshCircuitFaultsUnlocked();
    combined_ = engine_->combined();
    processedFrames_ = 0.0;
    analysisSourcesDirty_ = true;
  }
}

struct EngineHost::RetiredInstances {
  Engine &engine;
  std::array<et_instance, kMaxPluginInstances> handles{};
  std::size_t count = 0;

  ~RetiredInstances() {
    for (std::size_t index = 0; index < count; ++index) engine.destroyInstance(handles[index]);
  }
};

void EngineHost::clearInstancesUnlocked(const std::span<const std::uint32_t> retain,
                                        RetiredInstances *retired) noexcept {
  // Rebuild owns the engine exclusively; polling holds engineMutex_ as well.
  // Neither raw frames nor queued deliveries may outlive their source instances.
  std::uint32_t dropped = 0;
  while (engine_->readTelemetry(telemetry_->discard.data(),
                               static_cast<std::uint32_t>(telemetry_->discard.size()),
                               &dropped) != 0) {}
  telemetry_->read.store(telemetry_->write.load(std::memory_order_acquire),
                         std::memory_order_release);
  telemetry_->producerDroppedFrames.store(0, std::memory_order_release);
  telemetry_->deliveryDroppedFrames.store(0, std::memory_order_release);
  telemetrySources_.clear();
  soundFontMixerTaps_.clear();
  spectrumCapture_.invalidate();
  analysisNodes_.fill(nullptr);
  analysisSourcesDirty_ = true;
  hasSoundFont_ = false;
  spectrumInstanceIds_.clear();
  for (auto instance = instances_.begin(); instance != instances_.end();) {
    if (std::find(retain.begin(), retain.end(), instance->first) != retain.end()) {
      ++instance;
      continue;
    }
    if (retired != nullptr) retired->handles[retired->count++] = instance->second.instance;
    else engine_->destroyInstance(instance->second.instance);
    instance = instances_.erase(instance);
  }
  // Without an instance there is no kernel to hold a preparation state, so the
  // projection has to say so until the assets are staged again.
  for (auto &[key, asset] : assets_) {
    (void)key;
    asset.hasPreparer = false;
    asset.state.store(static_cast<std::uint32_t>(ET_ASSET_STATE_NONE),
                      std::memory_order_release);
  }
  activeDescriptorByteCount_ = 0;
  convolutionTailFrames_.store(0, std::memory_order_release);
  assetPreparationLatencyPolling_ = false;
}

std::uint32_t EngineHost::resolveInstance(const std::uint32_t logicalId) const noexcept {
  const auto found = instances_.find(logicalId);
  return found == instances_.end() ? 0u : found->second.instance;
}

std::uint32_t EngineHost::samplePlayerProcessingChannels(const std::int8_t channelSpec,
                                                       const std::uint32_t channels) noexcept {
  if (channelSpec == -2) return channels;
  if (channelSpec == -1 || channelSpec >= 16) return std::min(2u, channels);
  return 1u;
}

bool EngineHost::validateRuntimeParameterLayouts(
    const std::span<const RuntimePlugin> runtimePlugins, std::string *error) const {
  for (const auto &runtime : runtimePlugins) {
    if (runtime.logicalId == 0) continue;
    const auto kernel = kernels_.find(runtime.type);
    if (kernel == kernels_.end()) continue;
    if (runtime.paramsHash != kernel->second.paramsHash) {
      setError(error, "DSP parameter hash mismatch for " + runtime.type);
      return false;
    }
    if (!runtime.contextuallyBypassed &&
        runtime.packedParameters.size() != registry::at(kernel->second.index)->paramsFloatCount) {
      setError(error, "DSP parameter count mismatch for " + runtime.type);
      return false;
    }
    if (runtime.parameterBytes.size() > kernel->second.parameterBytesCapacity) {
      setError(error, "DSP parameter byte payload is too large for " + runtime.type);
      return false;
    }
  }
  return true;
}

bool EngineHost::rebuild(const PipelineState &pipeline,
                         const std::vector<RuntimePlugin> &runtimePlugins, std::string *error) {
  std::scoped_lock lock(engineMutex_);
  if (!prepared_) {
    setError(error, "DSP engine has not been prepared");
    return false;
  }
  if (runtimePlugins.size() > kMaxPluginInstances) {
    setError(error, "Pipeline exceeds 96 native DSP instances");
    return false;
  }
  if (!validateRuntimeParameterLayouts(runtimePlugins, error)) return false;
  for (std::size_t index = 0; index < runtimePlugins.size(); ++index) {
    const auto &runtime = runtimePlugins[index];
    if (runtime.logicalId == 0 || runtime.type.empty()) {
      continue;
    }
    for (std::size_t previous = 0; previous < index; ++previous) {
      const auto &existing = runtimePlugins[previous];
      if (existing.logicalId == runtime.logicalId && existing.logicalId != 0 &&
          !existing.type.empty()) {
        setError(error, "Native DSP plug-in IDs must be unique");
        return false;
      }
    }
  }

  std::array<std::uint32_t, kMaxPluginInstances> renderChannels{};
  std::array<std::uint32_t, kMaxPluginInstances> retained{};
  std::size_t retainedCount = 0;
  std::size_t newInstanceCount = 0;
  bool replacesInstance = false;
  try {
    for (std::size_t index = 0; index < runtimePlugins.size(); ++index) {
      const auto &runtime = runtimePlugins[index];
      const auto kernel = kernels_.find(runtime.type);
      if (runtime.logicalId == 0 || kernel == kernels_.end()) continue;
      const auto plugin = std::find_if(pipeline.plugins.begin(), pipeline.plugins.end(),
          [&](const PluginState &candidate) { return candidate.id == runtime.logicalId; });
      const auto spec = plugin == pipeline.plugins.end() ? std::int8_t{-1}
                                                         : encodeChannelSpec(plugin->channel);
      const auto width = samplePlayerProcessingChannels(spec, channels_);
      renderChannels[index] = width;
      const auto current = instances_.find(runtime.logicalId);
      if (current == instances_.end()) {
        ++newInstanceCount;
        continue;
      }
      const auto &entry = current->second;
      const auto tap = runtime.tapId == 0 ? runtime.logicalId : runtime.tapId;
      // A latched circuit is explicitly recovered by recreating its kernel.
      const bool faultLatched = entry.circuitFault &&
          ((entry.circuitFault->state.load(std::memory_order_relaxed) >> 32u) & 1u) != 0;
      if (entry.contextuallyBypassed == runtime.contextuallyBypassed &&
          entry.kernelIndex == kernel->second.index && entry.paramsHash == runtime.paramsHash &&
          entry.tap == tap && entry.renderChannels == width && !faultLatched &&
          (entry.samplePlayerChannels != 0 || (entry.imageValid &&
           entry.packedImage == runtime.packedParameters && entry.byteImage == runtime.parameterBytes))) {
        retained[retainedCount++] = runtime.logicalId;
      } else {
        replacesInstance = true;
      }
    }
  } catch (const std::exception &exception) {
    setError(error, exception.what());
    return false;
  }
  // Destroying a routed upstream instance invalidates the whole descriptor.
  // Keep removed handles until the new routing has taken its delay history.
  const bool routingSurvives = activeDescriptorByteCount_ != 0 && retainedCount != 0 &&
      !replacesInstance && instances_.size() + newInstanceCount <= Engine::kMaxInstances;
  RetiredInstances retired{*engine_};
  clearInstancesUnlocked(std::span(retained).first(retainedCount), routingSurvives ? &retired : nullptr);
  bool sampleReplayFailed = false;
  bool effectReplayFailed = false;
  for (std::size_t index = 0; index < runtimePlugins.size(); ++index) {
    const auto &runtime = runtimePlugins[index];
    if (runtime.logicalId == 0 || runtime.type.empty()) {
      continue;
    }
    const auto kernel = kernels_.find(runtime.type);
    if (kernel == kernels_.end()) {
      continue; // Preserve unknown logical state, but never put it in the native pipeline.
    }
    const auto instanceKernel = runtime.contextuallyBypassed
                                    ? kernels_.find("VolumePlugin")
                                    : kernel;
    if (instanceKernel == kernels_.end()) {
      clearInstancesUnlocked();
      setError(error, "Contextual bypass DSP is unavailable");
      return false;
    }
    const auto *instanceType = runtime.contextuallyBypassed
                                   ? "VolumePlugin"
                                   : runtime.type.c_str();
    const auto existing = instances_.find(runtime.logicalId);
    const auto keepInstance = existing != instances_.end();
    const auto instance = keepInstance ? existing->second.instance : engine_->createInstance(instanceType);
    if (instance == 0) {
      clearInstancesUnlocked();
      setError(error, "Unable to create DSP instance for " + runtime.type);
      return false;
    }
    constexpr std::array<float, 1> unityVolume{0.0f};
    const auto packed = runtime.contextuallyBypassed
                            ? std::span<const float>(unityVolume)
                            : std::span<const float>(runtime.packedParameters);
    const auto instanceParamsHash = runtime.contextuallyBypassed
                                        ? instanceKernel->second.paramsHash
                                        : runtime.paramsHash;
    InstanceEntry newEntry;
    newEntry.instance = instance;
    newEntry.paramsHash = runtime.paramsHash;
    newEntry.kernelIndex = kernel->second.index;
    newEntry.contextuallyBypassed = runtime.contextuallyBypassed;
    auto &instanceEntry = keepInstance ? existing->second : newEntry;
    if (runtime.type == "NoteSpectrogramPlugin") {
      instanceEntry.analysisRole = AnalysisRole::producer;
    } else if (runtime.type == "SFZNotePlayerPlugin") {
      instanceEntry.analysisRole = AnalysisRole::consumer;
    } else if (runtime.type == "RhythmAnalyzerPlugin") {
      instanceEntry.analysisRole = AnalysisRole::rhythm;
    } else if (runtime.type == "SwingPlugin" && !runtime.contextuallyBypassed) {
      instanceEntry.analysisRole = AnalysisRole::swing;
      constexpr et_midi_transport_point point{0., 0., 0., 60., 4, 4};
      if (!keepInstance && engine_->setInstanceMidiTransportMap(instance, &point, 1) != ET_OK) {
        engine_->destroyInstance(instance);
        clearInstancesUnlocked();
        setError(error, "Unable to prepare Swing transport");
        return false;
      }
    } else if (std::find(std::begin(kPureDisplayDspTypes), std::end(kPureDisplayDspTypes),
                         runtime.type) != std::end(kPureDisplayDspTypes)) {
      instanceEntry.analysisRole = AnalysisRole::display;
    }
    try {
      if (!keepInstance) {
        instanceEntry.renderChannels = renderChannels[index];
        instanceEntry.tap = runtime.tapId == 0 ? runtime.logicalId : runtime.tapId;
        instanceEntry.packedImage = runtime.packedParameters;
        instanceEntry.byteImage = runtime.parameterBytes;
      }
      instanceEntry.soundFont = runtime.type == "SoundFontPlayerPlugin";
      hasSoundFont_ = hasSoundFont_ || (instanceEntry.soundFont && !runtime.contextuallyBypassed);
      if (instanceEntry.soundFont || instanceEntry.analysisRole == AnalysisRole::consumer) {
        instanceEntry.assetBudget = kSfzAssetBudgetBytes;
        instanceEntry.samplePlayerChannels = runtime.contextuallyBypassed ? 0 : renderChannels[index];
      }
      if (!keepInstance && !runtime.contextuallyBypassed &&
          (runtime.type == "TubeSimulatorPlugin" || runtime.type == "AdaptivePredictionEffectPlugin")) {
        instanceEntry.circuitFault = std::make_unique<CircuitFaultProjection>();
        instanceEntry.circuitFault->instanceEpoch = ++nextCircuitFaultEpoch_;
        instanceEntry.circuitFault->kind = runtime.type == "AdaptivePredictionEffectPlugin"
            ? RuntimeFaultKind::adaptivePrediction : RuntimeFaultKind::tubeCircuit;
      }
      if (!runtime.contextuallyBypassed && runtime.type == "TonalBalanceEQPlugin") {
        instanceEntry.measurementParameters.resize(generated::TonalBalanceEQPluginParams::kFloatCount);
      }
    } catch (const std::bad_alloc &) {
      engine_->destroyInstance(instance);
      clearInstancesUnlocked();
      setError(error, "Unable to prepare DSP measurement parameters");
      return false;
    }
    const bool stageParams = !keepInstance || instanceEntry.samplePlayerChannels != 0;
    if (stageParams && !stageFloatsUnlocked(instanceEntry, packed, instanceParamsHash)) {
      engine_->destroyInstance(instance);
      clearInstancesUnlocked();
      setError(error, "Unable to initialize DSP parameters for " + runtime.type);
      return false;
    }
    if (stageParams && !runtime.contextuallyBypassed && !runtime.parameterBytes.empty() &&
        engine_->setInstanceParamBytes(instance, runtime.parameterBytes.data(),
                                       static_cast<std::uint32_t>(runtime.parameterBytes.size()),
                                       runtime.paramsHash, 0) != ET_OK) {
      engine_->destroyInstance(instance);
      clearInstancesUnlocked();
      setError(error, "Unable to initialize DSP parameter bytes for " + runtime.type);
      return false;
    }
    const auto tap = instanceEntry.tap;
    if (!keepInstance && !runtime.contextuallyBypassed && engine_->setInstanceTap(instance, tap) != ET_OK) {
      engine_->destroyInstance(instance);
      clearInstancesUnlocked();
      setError(error, "Unable to set DSP telemetry tap for " + runtime.type);
      return false;
    }
    try {
      if (!keepInstance)
        instances_.emplace(runtime.logicalId, std::move(newEntry));
      spectrumInstanceIds_.emplace(instance, runtime.logicalId);
      if (!runtime.contextuallyBypassed)
        telemetrySources_.emplace(tap, ++nextTelemetrySourceId_);
      if (runtime.type == "SoundFontPlayerPlugin" && !runtime.contextuallyBypassed) {
        auto projection = soundFontMixers_.find(runtime.logicalId);
        if (projection == soundFontMixers_.end())
          projection = soundFontMixers_.emplace(
              runtime.logicalId, std::make_unique<SoundFontMixerProjection>()).first;
        auto &entry = instances_.at(runtime.logicalId);
        entry.soundFontMixer = projection->second.get();
        soundFontMixerTaps_.emplace(tap, &entry);
      }
      // Discover the preparer on the exclusive owner. The capability and the
      // preallocated cache entry can then be used while rendering continues.
      for (std::uint32_t slot = 0; et_kernel_asset_capacity(kernel->second.index, slot) != 0; ++slot) {
        auto &cached = assets_[assetKey(runtime.logicalId, slot)];
        cached.asset.logicalId = runtime.logicalId;
        cached.asset.slot = slot;
        cached.budget = instances_.at(runtime.logicalId).assetBudget;
        Engine::InstanceAssetSnapshot snapshot;
        cached.hasPreparer = !runtime.contextuallyBypassed &&
            engine_->captureInstanceAssetSnapshot(instance, slot, snapshot, 0.0) == ET_OK;
        cached.requestRevision.fetch_add(1, std::memory_order_acq_rel);
      }
    } catch (const std::bad_alloc &) {
      engine_->destroyInstance(instance);
      clearInstancesUnlocked();
      setError(error, "Unable to track the DSP instance");
      return false;
    }
    for (auto &[key, entry] : assets_) {
      if ((keepInstance && !entry.replayFailed) || entry.asset.logicalId != runtime.logicalId ||
          entry.asset.payload.empty()) continue;
      // A/B can reuse a logical ID for an effect without this asset slot.
      if (et_kernel_asset_capacity(kernel->second.index, entry.asset.slot) == 0) {
        entry.replayFailed = false;
        continue;
      }
      entry.replayFailed = !stageAssetUnlocked(entry.asset);
      if (entry.replayFailed) {
        if (entry.budget == kSfzAssetBudgetBytes && static_cast<std::uint32_t>(key) == 0u) {
          instances_.at(runtime.logicalId).sampleAssetUnavailable = true;
          sampleReplayFailed = true;
        } else {
          effectReplayFailed = true;
        }
      }
    }
  }

  try {
    const auto routedPipeline = pipelineForNativeChannelContext(
        pipeline, channels_, [this](const std::uint32_t logicalId) {
          const auto instance = instances_.find(logicalId);
          return instance != instances_.end() &&
                 instance->second.contextuallyBypassed;
        });
    const auto descriptor = encodePipelineDescriptor(
        routedPipeline,
        [this](const std::uint32_t logicalId) { return resolveInstance(logicalId); });
    if (!publishDescriptorUnlocked(descriptor, routingSurvives, error)) {
      clearInstancesUnlocked();
      return false;
    }
  } catch (const std::exception &exception) {
    clearInstancesUnlocked();
    setError(error, exception.what());
    return false;
  }

  combined_ = engine_->combined();
  (void)refreshLatencyUnlocked();
  (void)refreshAssetStatesUnlocked();
  if (sampleReplayFailed) recordProcessFailure(ProcessError::sampleAssetUnavailable);
  if (effectReplayFailed) recordProcessFailure(ProcessError::effectAssetUnavailable);
  return combined_ != nullptr;
}

bool EngineHost::descriptorPreservesSamplePlayerWidths(const std::uint8_t *descriptor) const noexcept {
  const auto count = readUint32(descriptor + 4u);
  for (std::uint32_t index = 0; index < count; ++index) {
    const auto *node = descriptor + kPipelineDescriptorHeaderBytes + index * kPipelineDescriptorNodeBytes;
    const auto logical = spectrumInstanceIds_.find(readUint32(node));
    if (logical == spectrumInstanceIds_.end()) continue;
    const auto instance = instances_.find(logical->second);
    if (instance != instances_.end() && instance->second.samplePlayerChannels != 0u &&
        instance->second.samplePlayerChannels !=
            samplePlayerProcessingChannels(static_cast<std::int8_t>(node[7]), channels_))
      return false;
  }
  return true;
}

bool EngineHost::publishDescriptorUnlocked(const std::span<const std::uint8_t> descriptor,
                                          const bool preserveRouting, std::string *error) {
  const auto bytes = static_cast<std::uint32_t>(descriptor.size());
  et_status status;
  if (preserveRouting) {
    // The descriptor-edit window owns the engine between blocks. Publication
    // transfers compatible delay lines, including samples already in flight.
    Engine::PipelineTopologySnapshot snapshot;
    Engine::PipelineLatencyUpdate update;
    status = engine_->capturePipelineTopology(descriptor.data(), bytes, snapshot);
    if (status == ET_OK) status = Engine::preparePipelineTopology(snapshot, update);
    if (status == ET_OK) status = engine_->publishPipelineTopology(snapshot, update);
  } else {
    status = engine_->configurePipeline(descriptor.data(), bytes);
  }
  if (status != ET_OK) {
    setError(error, "Native DSP routing update failed with status " + std::to_string(status));
    return false;
  }
  storeActiveDescriptorUnlocked(descriptor.data(), bytes);
  return true;
}

bool EngineHost::updateDescriptor(const PipelineState &pipeline, std::string *error) {
  std::scoped_lock lock(engineMutex_);
  if (!prepared_) {
    setError(error, "DSP engine has not been prepared");
    return false;
  }
  try {
    const auto routedPipeline = pipelineForNativeChannelContext(
        pipeline, channels_, [this](const std::uint32_t logicalId) {
          const auto instance = instances_.find(logicalId);
          return instance != instances_.end() &&
                 instance->second.contextuallyBypassed;
        });
    const auto descriptor = encodePipelineDescriptor(
        routedPipeline,
        [this](const std::uint32_t logicalId) { return resolveInstance(logicalId); });
    if (!descriptorPreservesSamplePlayerWidths(descriptor.data())) {
      setError(error, "Changing the instrument channel width requires a pipeline rebuild.");
      return false;
    }
    if (!publishDescriptorUnlocked(descriptor, true, error)) return false;
  } catch (const std::exception &exception) {
    setError(error, exception.what());
    return false;
  }
  (void)refreshLatencyUnlocked();
  return true;
}

bool EngineHost::makeDescriptorCommand(
    const PipelineState &pipeline, const std::span<const RuntimePlugin> runtimePlugins,
    AudioCommand &command, std::string *error) const {
  try {
    const auto routedPipeline = pipelineForNativeChannelContext(
        pipeline, channels_, [this](const std::uint32_t logicalId) {
          const auto instance = instances_.find(logicalId);
          return instance != instances_.end() &&
                 instance->second.contextuallyBypassed;
        });
    const auto descriptor = encodePipelineDescriptor(
        routedPipeline, [this, runtimePlugins](const std::uint32_t logicalId) {
          const auto runtime = std::find_if(
              runtimePlugins.begin(), runtimePlugins.end(),
              [logicalId](const RuntimePlugin &candidate) {
                return candidate.logicalId == logicalId;
              });
          return runtime != runtimePlugins.end() && kernels_.contains(runtime->type)
                     ? logicalId
                     : 0u;
        });
    if (descriptor.size() > command.descriptor.size()) {
      setError(error, "Pipeline descriptor exceeds the audio command capacity");
      return false;
    }
    command = {};
    command.type = AudioCommandType::setDescriptor;
    command.descriptorByteCount = static_cast<std::uint32_t>(descriptor.size());
    std::copy(descriptor.begin(), descriptor.end(), command.descriptor.begin());
    return true;
  } catch (const std::exception &exception) {
    setError(error, exception.what());
    return false;
  }
}

bool EngineHost::applyDescriptorCommand(const AudioCommand &command,
                                        std::uint64_t &appliedRevision,
                                        std::string *error) {
  std::scoped_lock lock(engineMutex_);
  if (!prepared_ || command.type != AudioCommandType::setDescriptor ||
      command.descriptorByteCount > command.descriptor.size() ||
      !validDescriptor(command.descriptor.data(), command.descriptorByteCount)) {
    setError(error, "Native DSP topology command is invalid");
    return false;
  }

  auto descriptor = command.descriptor;
  const auto nodeCount = readUint32(descriptor.data() + 4u);
  for (std::uint32_t index = 0; index < nodeCount; ++index) {
    auto *node = descriptor.data() + kPipelineDescriptorHeaderBytes +
                 index * kPipelineDescriptorNodeBytes;
    const auto instance = instances_.find(readUint32(node));
    if (instance == instances_.end()) {
      setError(error, "Native DSP topology references an unavailable instance");
      return false;
    }
    writeUint32(node, instance->second.instance);
  }
  if (!descriptorPreservesSamplePlayerWidths(descriptor.data())) {
    setError(error, "Changing the instrument channel width requires a pipeline rebuild.");
    return false;
  }
  if (!publishDescriptorUnlocked(std::span(descriptor).first(command.descriptorByteCount), true, error))
    return false;
  (void)refreshLatencyUnlocked();
  appliedRevision = pipelinePlanRevision_.fetch_add(1, std::memory_order_acq_rel) + 1u;
  return true;
}

bool EngineHost::stageFloatsUnlocked(InstanceEntry &entry,
                                     std::span<const float> packed,
                                     const std::uint32_t paramsHash) noexcept {
  if (!entry.measurementParameters.empty()) {
    using Params = generated::TonalBalanceEQPluginParams;
    if (paramsHash != Params::kHash || packed.size() != Params::kFloatCount) return false;
    if (packed.data() != entry.measurementParameters.data()) {
      std::copy(packed.begin(), packed.end(), entry.measurementParameters.begin());
    }
    constexpr auto pauseOffset = offsetof(Params, measurementPaused) / sizeof(float);
    // The host owns this transient field; never copy it into the document or
    // runtime parameter image that UI updates and automation persist.
    entry.measurementParameters[pauseOffset] = frequencyPreviewActive_ ? 1.0f : 0.0f;
    packed = entry.measurementParameters;
  }
  if (engine_->setInstanceParams(entry.instance, packed.empty() ? nullptr : packed.data(),
                                static_cast<std::uint32_t>(packed.size()), paramsHash, 0) != ET_OK)
    return false;
  if (!entry.contextuallyBypassed) {
    using IrParams = generated::IRReverbPluginParams;
    if (paramsHash == IrParams::kHash && packed.size() == IrParams::kFloatCount) {
      const float delay = packed[offsetof(IrParams, preDelay) / sizeof(float)];
      const auto milliseconds = std::isfinite(delay) ? std::clamp(delay, 0.f, 500.f) : 0.f;
      entry.preDelayFrames = static_cast<std::uint32_t>(std::ceil(milliseconds * sampleRate_ / 1000.));
    }
    const auto rememberRange = [&](const auto &params) {
      if (entry.minimumMidi != params.minimumMidi || entry.maximumMidi != params.maximumMidi) {
        entry.minimumMidi = params.minimumMidi;
        entry.maximumMidi = params.maximumMidi;
        analysisSourcesDirty_ = true;
      }
    };
    if (entry.analysisRole == AnalysisRole::producer &&
        packed.size() == generated::NoteSpectrogramPluginParams::kFloatCount) {
      generated::NoteSpectrogramPluginParams params;
      std::memcpy(&params, packed.data(), sizeof(params));
      rememberRange(params);
    } else if (entry.analysisRole == AnalysisRole::consumer &&
               packed.size() == generated::SFZNotePlayerPluginParams::kFloatCount) {
      generated::SFZNotePlayerPluginParams params;
      std::memcpy(&params, packed.data(), sizeof(params));
      rememberRange(params);
    } else if (entry.analysisRole == AnalysisRole::rhythm &&
               packed.size() == generated::RhythmAnalyzerPluginParams::kFloatCount) {
      generated::RhythmAnalyzerPluginParams params;
      std::memcpy(&params, packed.data(), sizeof(params));
      const auto click = params.metronomeClick > 0.5f;
      const auto defaultRange = params.minimumBpm == 40.f && params.maximumBpm == 240.f;
      if (entry.metronomeClick != click || entry.defaultRhythmRange != defaultRange) {
        entry.metronomeClick = click;
        entry.defaultRhythmRange = defaultRange;
        analysisSourcesDirty_ = true;
      }
    }
  }
  return true;
}

bool EngineHost::updateParametersUnlocked(const std::uint32_t logicalId,
                                          const std::span<const float> packed,
                                          const std::uint32_t paramsHash,
                                          const std::span<const std::uint8_t> parameterBytes) noexcept {
  const auto found = instances_.find(logicalId);
  if (found == instances_.end() || found->second.paramsHash != paramsHash ||
      packed.size() > std::numeric_limits<std::uint32_t>::max() ||
      parameterBytes.size() > std::numeric_limits<std::uint32_t>::max()) {
    return false;
  }
  if (found->second.contextuallyBypassed) {
    return true;
  }
  if (!stageFloatsUnlocked(found->second, packed, paramsHash)) {
    found->second.imageValid = false;
    return false;
  }
  auto &entry = found->second;
  if (!parameterBytes.empty() &&
      engine_->setInstanceParamBytes(entry.instance, parameterBytes.data(),
                                     static_cast<std::uint32_t>(parameterBytes.size()),
                                     paramsHash, 0) != ET_OK) {
    entry.imageValid = false;
    return false;
  }
  // The image storage is allocated during rebuild. Unusual size changes use
  // the normal recreation path at the next structural edit.
  if (entry.imageValid && entry.samplePlayerChannels == 0) {
    entry.imageValid = packed.size() == entry.packedImage.size() &&
        (parameterBytes.empty() || parameterBytes.size() == entry.byteImage.size());
    if (entry.imageValid) {
      std::copy(packed.begin(), packed.end(), entry.packedImage.begin());
      std::copy(parameterBytes.begin(), parameterBytes.end(), entry.byteImage.begin());
    }
  }
  return true;
}

bool EngineHost::updateParameters(const std::uint32_t logicalId,
                                  const std::span<const float> packed,
                                  const std::uint32_t paramsHash,
                                  const std::span<const std::uint8_t> parameterBytes) {
  std::scoped_lock lock(engineMutex_);
  const auto instance = instances_.find(logicalId);
  const auto previousLatency =
      instance == instances_.end() ? 0u : engine_->instanceLatency(instance->second.instance);
  if (!prepared_) {
    return false;
  }
  const auto previousPreDelay = instance == instances_.end() ? 0u : instance->second.preDelayFrames;
  const auto updated = updateParametersUnlocked(logicalId, packed, paramsHash, parameterBytes);
  const auto latencyChanged = instance != instances_.end() &&
                              engine_->instanceLatency(instance->second.instance) !=
                                  previousLatency;
  if (latencyChanged) pipelinePlanRevision_.fetch_add(1, std::memory_order_acq_rel);
  if (latencyChanged || (instance != instances_.end() && instance->second.preDelayFrames != previousPreDelay))
    (void)refreshLatencyUnlocked();
  return updated;
}

EngineHost::AssetLimits EngineHost::assetLimits(const std::uint32_t logicalId,
                                                const std::uint32_t slot) const {
  std::scoped_lock lock(engineMutex_);
  const auto found = instances_.find(logicalId);
  if (found == instances_.end()) return {};
  return {et_kernel_asset_capacity(found->second.kernelIndex, slot), found->second.assetBudget};
}

std::uint64_t EngineHost::assetFootprint(const std::uint32_t budget,
                                        const std::span<const std::uint64_t> excludedKeys) const {
  std::scoped_lock lock(engineMutex_);
  std::uint64_t total = 0;
  for (const auto &[key, entry] : assets_) {
    if (entry.budget == budget &&
        std::find(excludedKeys.begin(), excludedKeys.end(), key) == excludedKeys.end())
      total += entry.asset.footprintBytes + retainedPageBytes(entry.asset);
  }
  return total;
}

std::uint32_t EngineHost::remainingAssetBudgetUnlocked(const std::uint64_t key,
                                                      const std::uint32_t budget) const noexcept {
  std::uint64_t used = 0;
  for (const auto &[cachedKey, cached] : assets_) {
    if (cachedKey != key && cached.budget == budget)
      used += cached.asset.footprintBytes + retainedPageBytes(cached.asset);
  }
  return used < budget ? budget - static_cast<std::uint32_t>(used) : 0u;
}

bool EngineHost::stageAssetUnlocked(RuntimeAsset &asset, std::string *error) {
  const auto found = instances_.find(asset.logicalId);
  if (found == instances_.end()) {
    setError(error, "DSP asset target is unavailable");
    return false;
  }
  const auto capacity = et_kernel_asset_capacity(found->second.kernelIndex, asset.slot);
  if (!AssetLimits{capacity, found->second.assetBudget}.accepts(asset.payload.size(), asset.footprintBytes)) {
    setError(error, "DSP asset exceeds the plug-in capacity");
    return false;
  }
  if (found->second.contextuallyBypassed) {
    return true;
  }
  if (found->second.assetBudget == kSfzAssetBudgetBytes && asset.slot == 0) {
    Engine::InstanceAssetSnapshot snapshot;
    Engine::InstanceAssetUpdate update;
    const auto budget = remainingAssetBudgetUnlocked(
        static_cast<std::uint64_t>(asset.logicalId) << 32u, found->second.assetBudget);
    const auto processingChannels = found->second.samplePlayerChannels;
    auto preparedFootprint = asset.footprintBytes;
    if (engine_->captureInstanceAssetSnapshot(found->second.instance, 0, snapshot, 0.0) != ET_OK ||
        !prepareSamplePlayerAsset(*engine_, snapshot, update, asset, found->second.soundFont,
            sampleRate_, std::max(maxProcessFrames_, kMinimumArenaFrames),
            processingChannels, std::min(capacity, budget), &preparedFootprint) ||
        engine_->applyInstanceAssetUpdate(update) != ET_OK) {
      setError(error, "The instrument could not be loaded. Select another instrument.");
      return false;
    }
    Engine::InstanceAssetUpdate failedActivation;
    if (!activateSamplePlayerStream(*engine_, found->second.instance, asset.streamGeneration,
                                    failedActivation)) {
      found->second.midiRendering = false;
      found->second.sampleAssetUnavailable = true;
      (void)refreshAssetStatesUnlocked();
      setError(error, "The instrument could not be activated. Try a smaller instrument.");
      return false;
    }
    asset.footprintBytes = preparedFootprint;
    asset.processingChannels = processingChannels;
    found->second.sampleAssetUnavailable = false;
    found->second.midiRendering = false;
    restoreSoundFontMixerUnlocked(found->second);
    return true;
  }
  const auto cached = assets_.find(assetKey(asset.logicalId, asset.slot));
  if (cached != assets_.end() && cached->second.hasPreparer) {
    Engine::InstanceAssetSnapshot snapshot;
    Engine::InstanceAssetUpdate update;
    if (engine_->captureInstanceAssetSnapshot(found->second.instance, asset.slot, snapshot) != ET_OK ||
        !prepareGenericAsset(snapshot, update, asset) ||
        engine_->applyInstanceAssetUpdate(update, true) != ET_OK) {
      setError(error, "The effect could not load the asset. Check the file and try again.");
      return false;
    }
    found->second.impulseTailFrames = impulseTailFrames(asset, found->second.kernelIndex);
    assetPreparationLatencyPolling_ |= assetPreparationPending(
        engine_->instanceAssetState(found->second.instance, asset.slot));
    return true;
  }
  const auto beginInfo = assetInfo(asset);
  auto *staging = engine_->beginInstanceAsset(found->second.instance, asset.slot, beginInfo);
  if (staging == nullptr) {
    setError(error, "DSP asset could not be staged");
    return false;
  }
  std::memcpy(staging, asset.payload.data(), asset.payload.size());
  if (engine_->commitInstanceAsset(found->second.instance, asset.slot,
                                   static_cast<std::uint32_t>(asset.payload.size()),
                                   asset.formatTag) != ET_OK) {
    setError(error, "DSP asset could not be committed");
    return false;
  }
  found->second.impulseTailFrames = impulseTailFrames(asset, found->second.kernelIndex);
  assetPreparationLatencyPolling_ = true;
  return true;
}

bool EngineHost::refreshAssetStatesUnlocked() noexcept {
  auto pending = false;
  for (auto &[key, entry] : assets_) {
    const auto instance = instances_.find(static_cast<std::uint32_t>(key >> 32u));
    const auto slot = static_cast<std::uint32_t>(key);
    auto state = static_cast<std::uint32_t>(ET_ASSET_STATE_NONE);
    if (instance != instances_.end() && !instance->second.contextuallyBypassed) {
      state = entry.replayFailed || (slot == 0 && instance->second.sampleAssetUnavailable)
          ? static_cast<std::uint32_t>(ET_ASSET_STATE_ERROR)
          : engine_->instanceAssetState(instance->second.instance, slot);
    }
    entry.state.store(state, std::memory_order_release);
    pending = pending || assetPreparationPending(state);
  }
  return pending;
}

bool EngineHost::supportsPreparedAsset(const std::uint32_t logicalId, const std::uint32_t slot) const {
  std::scoped_lock lock(engineMutex_);
  const auto cached = assets_.find(assetKey(logicalId, slot));
  return cached != assets_.end() && cached->second.hasPreparer;
}

std::unique_ptr<EngineHost::PreparedAssetUpdate> EngineHost::createAssetUpdate(
    RuntimeAsset asset, const bool clear, std::string *error, const std::uint64_t requestRevision) {
  std::scoped_lock lock(engineMutex_);
  const auto instance = instances_.find(asset.logicalId);
  const auto key = assetKey(asset.logicalId, asset.slot);
  const auto cached = assets_.find(key);
  if (instance == instances_.end() || cached == assets_.end() || !cached->second.hasPreparer) {
    setError(error, "The effect is no longer available.");
    return {};
  }
  const auto budget = instance->second.assetBudget;
  const auto samplePlayer = budget == kSfzAssetBudgetBytes && asset.slot == 0;
  auto footprintLimit = budget;
  if (!clear) {
    const auto capacity = et_kernel_asset_capacity(instance->second.kernelIndex, asset.slot);
    const auto remaining = remainingAssetBudgetUnlocked(key, budget);
    if (!AssetLimits{capacity, budget}.accepts(asset.payload.size(), asset.footprintBytes) ||
        asset.footprintBytes + retainedPageBytes(asset) > remaining) {
      setError(error, "The asset exceeds the available memory.");
      return {};
    }
    footprintLimit = std::min(capacity, remaining);
  }
  try {
    auto result = std::make_unique<PreparedAssetUpdate>();
    if (samplePlayer) {
      sortSamplePages(asset);
      // A bank may finish arriving after its render width changes.
      asset.processingChannels = instance->second.samplePlayerChannels;
    }
    result->storage_->samplePlayer = samplePlayer;
    result->storage_->reuseResident = !clear && !samplePlayer &&
        hasResidentAsset(cached->second.state.load(std::memory_order_acquire)) &&
        sameAsset(cached->second.asset, asset);
    result->storage_->asset = std::move(asset);
    result->storage_->owner = engine_.get();
    result->storage_->sampleRate = sampleRate_;
    result->storage_->maxFrames = std::max(maxProcessFrames_, kMinimumArenaFrames);
    result->storage_->footprintLimit = footprintLimit;
    result->storage_->soundFont = instance->second.soundFont;
    result->storage_->clear = clear;
    result->storage_->requestRevision = requestRevision == 0
        ? cached->second.requestRevision.load(std::memory_order_acquire)
        : requestRevision;
    return result;
  } catch (const std::bad_alloc &) {
    setError(error, "There is not enough memory to load the asset.");
    return {};
  }
}

std::uint64_t EngineHost::supersedeAssetRequest(const std::uint32_t logicalId, const std::uint32_t slot) {
  std::scoped_lock lock(engineMutex_);
  const auto cached = assets_.find((static_cast<std::uint64_t>(logicalId) << 32u) | slot);
  return cached == assets_.end() ? 0 : cached->second.requestRevision.fetch_add(1, std::memory_order_acq_rel) + 1;
}

bool EngineHost::captureAssetUpdate(PreparedAssetUpdate &pending) noexcept {
  auto &storage = *pending.storage_;
  const auto instance = instances_.find(storage.asset.logicalId);
  const auto cached = assets_.find(assetKey(storage.asset.logicalId, storage.asset.slot));
  return cached != assets_.end() &&
         (storage.requestRevision == 0 || storage.requestRevision == cached->second.requestRevision.load(std::memory_order_acquire)) &&
         instance != instances_.end() &&
         (!storage.samplePlayer || instance->second.samplePlayerChannels == storage.asset.processingChannels) &&
         engine_->captureInstanceAssetSnapshot(instance->second.instance, storage.asset.slot,
                                                storage.snapshot, 0.0) == ET_OK;
}

bool EngineHost::prepareAssetUpdate(PreparedAssetUpdate &pending) noexcept {
  auto &storage = *pending.storage_;
  if (storage.reuseResident) return true;
  if (storage.clear) return Engine::prepareInstanceAssetClear(storage.snapshot, storage.update) == ET_OK;
  if (!storage.samplePlayer) return prepareGenericAsset(storage.snapshot, storage.update, storage.asset);
  return prepareSamplePlayerAsset(*storage.owner, storage.snapshot, storage.update, storage.asset,
      storage.soundFont, storage.sampleRate, storage.maxFrames, storage.asset.processingChannels,
      storage.footprintLimit,
      &storage.asset.footprintBytes);
}

bool EngineHost::applyAssetUpdate(PreparedAssetUpdate &pending,
                                  const bool allowPagedActivation) noexcept {
  auto &storage = *pending.storage_;
  const auto generation = storage.clear || !storage.samplePlayer ? 0u : storage.asset.streamGeneration;
  if (generation != 0u && !allowPagedActivation) return false;
  const auto current = assets_.find(assetKey(storage.asset.logicalId, storage.asset.slot));
  const auto instance = instances_.find(storage.asset.logicalId);
  if (instance == instances_.end() ||
      (storage.samplePlayer && instance->second.samplePlayerChannels != storage.asset.processingChannels) ||
      current == assets_.end() || (storage.requestRevision != 0 &&
      storage.requestRevision != current->second.requestRevision.load(std::memory_order_acquire))) return false;
  if (storage.reuseResident) {
    return hasResidentAsset(engine_->instanceAssetState(instance->second.instance, storage.asset.slot));
  }
  const auto previousLatency = engine_->instanceLatency(instance->second.instance);
  storage.applied = engine_->applyInstanceAssetUpdate(storage.update, true) == ET_OK;
  if (!storage.applied) return false;
  if (storage.samplePlayer) {
    instance->second.midiRendering = false;
    if (!activateSamplePlayerStream(*engine_, instance->second.instance, generation,
                                    storage.failedActivation)) {
      instance->second.sampleAssetUnavailable = true;
      current->second.state.store(ET_ASSET_STATE_ERROR, std::memory_order_release);
      storage.applied = false;
      return false;
    }
    instance->second.sampleAssetUnavailable = false;
    if (!storage.clear) restoreSoundFontMixerUnlocked(instance->second);
  }
  const auto state = engine_->instanceAssetState(instance->second.instance, storage.asset.slot);
  const auto previousTail = std::exchange(instance->second.impulseTailFrames,
      storage.clear ? 0u : impulseTailFrames(storage.asset, instance->second.kernelIndex));
  current->second.replayFailed = false;
  current->second.state.store(state, std::memory_order_release);
  assetPreparationLatencyPolling_ |= assetPreparationPending(state);
  const bool latencyChanged = engine_->instanceLatency(instance->second.instance) != previousLatency;
  if (latencyChanged || previousTail != instance->second.impulseTailFrames) (void)refreshLatencyUnlocked();
  if (latencyChanged) pipelinePlanRevision_.fetch_add(1, std::memory_order_acq_rel);
  return true;
}

void EngineHost::finishAssetUpdate(PreparedAssetUpdate &pending) {
  std::scoped_lock lock(engineMutex_);
  auto &storage = *pending.storage_;
  if (!storage.applied) return;
  const auto cached = assets_.find(assetKey(storage.asset.logicalId, storage.asset.slot));
  if (cached == assets_.end()) return;
  // Audio reads only the immutable map key and atomic state. The replay cache
  // and its old payload are owned solely by control, including reclamation.
  cached->second.asset = std::move(storage.asset);
}

bool EngineHost::setAsset(RuntimeAsset asset, std::string *error) {
  std::scoped_lock lock(engineMutex_);
  sortSamplePages(asset);
  const auto key = (static_cast<std::uint64_t>(asset.logicalId) << 32u) | asset.slot;
  const auto instance = instances_.find(asset.logicalId);
  if (instance == instances_.end()) {
    setError(error, "DSP asset target is unavailable");
    return false;
  }
  const auto budget = instance->second.assetBudget;
  std::uint64_t aggregate = asset.footprintBytes + retainedPageBytes(asset);
  for (const auto &[cachedKey, cached] : assets_) {
    if (cachedKey != key && cached.budget == budget) {
      aggregate += cached.asset.footprintBytes + retainedPageBytes(cached.asset);
    }
  }
  if (aggregate > budget) {
    setError(error, "DSP asset budget exceeded");
    return false;
  }
  const auto cached = assets_.find(key);
  if (cached != assets_.end() && instance != instances_.end() &&
      sameAsset(cached->second.asset, asset)) {
    if (instance->second.contextuallyBypassed) {
      return true;
    }
    if (hasResidentAsset(engine_->instanceAssetState(instance->second.instance, asset.slot))) {
      (void)refreshAssetStatesUnlocked();
      return true;
    }
  }
  const auto previousLatency =
      instance == instances_.end() ? 0u : engine_->instanceLatency(instance->second.instance);
  if (!stageAssetUnlocked(asset, error)) {
    return false;
  }
  const auto logicalId = asset.logicalId;
  const auto slot = asset.slot;
  try {
    assets_[key].asset = std::move(asset);
    assets_[key].budget = budget;
    assets_[key].replayFailed = false;
  } catch (const std::bad_alloc &) {
    const auto found = instances_.find(logicalId);
    if (found != instances_.end() && !found->second.contextuallyBypassed) {
      engine_->abortInstanceAsset(found->second.instance, slot);
      found->second.impulseTailFrames = 0;
      (void)refreshLatencyUnlocked();
    }
    assetPreparationLatencyPolling_ = refreshAssetStatesUnlocked();
    setError(error, "DSP asset cache could not be allocated");
    return false;
  }
  // Asset commit changes the resident convolution, and therefore its latency,
  // inside this already non-real-time mutation window. Publish that change now:
  // a stopped host may not render another block, so leaving discovery to block
  // housekeeping would strand both the compensation refresh and the UI delay
  // display until an unrelated topology edit.
  const auto instanceLatencyChanged =
      instance != instances_.end() &&
      engine_->instanceLatency(instance->second.instance) != previousLatency;
  (void)refreshLatencyUnlocked();
  if (instanceLatencyChanged) {
    pipelinePlanRevision_.fetch_add(1, std::memory_order_acq_rel);
  }
  // Staging leaves the latency polling flag set on purpose: the state the
  // block-end scan will observe is published here so the UI can follow the
  // preparation without opening a window of its own.
  (void)refreshAssetStatesUnlocked();
  return true;
}

bool EngineHost::clearAsset(const std::uint32_t logicalId, const std::uint32_t slot) {
  std::scoped_lock lock(engineMutex_);
  const auto found = instances_.find(logicalId);
  const auto previousLatency =
      found == instances_.end() ? 0u : engine_->instanceLatency(found->second.instance);
  if (found != instances_.end() && !found->second.contextuallyBypassed) {
    engine_->abortInstanceAsset(found->second.instance, slot);
    if (slot == 0) found->second.impulseTailFrames = 0;
  }
  const auto key = (static_cast<std::uint64_t>(logicalId) << 32u) | slot;
  const auto cached = assets_.find(key);
  if (cached != assets_.end() && found != instances_.end() &&
      et_kernel_asset_capacity(found->second.kernelIndex, slot) != 0) {
    if (found->second.assetBudget == kSfzAssetBudgetBytes && slot == 0) {
      found->second.sampleAssetUnavailable = false;
      found->second.midiRendering = false;
    }
    cached->second.asset = {};
    cached->second.asset.logicalId = logicalId;
    cached->second.asset.slot = slot;
    cached->second.replayFailed = false;
    cached->second.requestRevision.fetch_add(1, std::memory_order_acq_rel);
  } else {
    assets_.erase(key);
  }
  assetPreparationLatencyPolling_ = refreshAssetStatesUnlocked();
  const auto instanceLatencyChanged =
      found != instances_.end() &&
      engine_->instanceLatency(found->second.instance) != previousLatency;
  (void)refreshLatencyUnlocked();
  if (instanceLatencyChanged) {
    pipelinePlanRevision_.fetch_add(1, std::memory_order_acq_rel);
  }
  return found != instances_.end();
}

std::uint32_t EngineHost::assetState(const std::uint32_t logicalId,
                                     const std::uint32_t slot) const {
  // Reads the published projection instead of the kernel, so the caller needs
  // no quiet engine: polling the preparation state must never cost a block.
  std::scoped_lock lock(engineMutex_);
  const auto found =
      assets_.find((static_cast<std::uint64_t>(logicalId) << 32u) | slot);
  return found == assets_.end()
             ? static_cast<std::uint32_t>(ET_ASSET_STATE_NONE)
             : found->second.state.load(std::memory_order_acquire);
}

void EngineHost::retainAssets(const std::span<const std::uint32_t> logicalIds) {
  std::scoped_lock lock(engineMutex_);
  for (auto item = assets_.begin(); item != assets_.end();) {
    const auto retained =
        std::find(logicalIds.begin(), logicalIds.end(), item->second.asset.logicalId) !=
        logicalIds.end();
    if (!retained) {
      item = assets_.erase(item);
    } else {
      ++item;
    }
  }
  for (auto item = soundFontMixers_.begin(); item != soundFontMixers_.end();) {
    if (!instances_.contains(item->first) &&
        std::find(logicalIds.begin(), logicalIds.end(), item->first) == logicalIds.end())
      item = soundFontMixers_.erase(item);
    else
      ++item;
  }
  assetPreparationLatencyPolling_ = refreshAssetStatesUnlocked();
}

std::optional<SoundFontMixerState> EngineHost::soundFontMixerState(
    const std::uint32_t logicalId) const {
  std::scoped_lock lock(engineMutex_);
  const auto found = soundFontMixers_.find(logicalId);
  return found == soundFontMixers_.end() ? std::nullopt : found->second->read();
}

std::size_t EngineHost::maximumSoundFontSamples() noexcept {
  return effetune::plugins::others::sfz::SamplePageCache::kMaxSamples;
}

std::uint64_t EngineHost::soundFontControlTargetRevision(const std::uint32_t logicalId) const {
  std::scoped_lock lock(engineMutex_);
  const auto instance = instances_.find(logicalId);
  const auto bank = assets_.find(static_cast<std::uint64_t>(logicalId) << 32u);
  if (instance == instances_.end() || !instance->second.soundFont ||
      instance->second.contextuallyBypassed || bank == assets_.end() ||
      (bank->second.state.load(std::memory_order_acquire) & 0xffu) != ET_ASSET_STATE_ACTIVE)
    return 0;
  return bank->second.requestRevision.load(std::memory_order_acquire);
}

void EngineHost::replaceSoundFontMixerStates(
    const std::map<std::uint32_t, SoundFontMixerState> &states) {
  std::map<std::uint32_t, std::unique_ptr<SoundFontMixerProjection>> replacement;
  for (const auto &[id, state] : states) {
    auto projection = std::make_unique<SoundFontMixerProjection>();
    projection->publish(state);
    replacement.emplace(id, std::move(projection));
  }
  std::scoped_lock lock(engineMutex_);
  soundFontMixers_.swap(replacement);
  for (auto &[id, entry] : instances_) {
    const auto state = soundFontMixers_.find(id);
    entry.soundFontMixer = entry.soundFont && state != soundFontMixers_.end()
        ? state->second.get() : nullptr;
  }
}

bool EngineHost::applyCommandUnlocked(const AudioCommand &command,
                                      bool *pipelinePlanDirty) noexcept {
  switch (command.type) {
  case AudioCommandType::setParameters:
    if (command.floatCount > command.packed.size() ||
        command.parameterByteCount > command.parameterBytes.size()) {
      return false;
    }
    {
      const auto instance = instances_.find(command.logicalId);
      const auto previousLatency =
          instance == instances_.end() ? 0u : engine_->instanceLatency(instance->second.instance);
      const auto updated = updateParametersUnlocked(
          command.logicalId,
          std::span<const float>(command.packed.data(), command.floatCount), command.paramsHash,
          std::span<const std::uint8_t>(command.parameterBytes.data(),
                                        command.parameterByteCount));
      if (pipelinePlanDirty != nullptr && instance != instances_.end() &&
          engine_->instanceLatency(instance->second.instance) != previousLatency) {
        *pipelinePlanDirty = true;
      }
      return updated;
    }
  case AudioCommandType::setDescriptor:
    // Pipeline configuration may allocate compensation delay storage. Descriptor
    // commands are therefore serviced only by the processor's non-real-time
    // control service and are rejected from ProcessBatch.
    return false;
  case AudioCommandType::reset:
    analysisSourcesDirty_ = true;
    for (auto &[id, entry] : instances_) {
      (void)id;
      entry.swingClock = {};
    }
    return engine_->reset() == ET_OK;
  case AudioCommandType::resetInstance: {
    const auto found = instances_.find(command.logicalId);
    // A topology edit may have removed or replaced this queued target.
    if (found == instances_.end() || found->second.paramsHash != command.paramsHash ||
        found->second.contextuallyBypassed) return true;
    analysisSourcesDirty_ = true;
    found->second.swingClock = {};
    return engine_->resetInstance(found->second.instance) == ET_OK;
  }
  case AudioCommandType::soundFontMidiControl:
    return applySoundFontControlUnlocked(command);
  }
  return false;
}

bool EngineHost::applySoundFontControlUnlocked(const AudioCommand &command) noexcept {
  const auto &control = command.soundFontControl;
  const auto found = instances_.find(command.logicalId);
  if (found == instances_.end() || !found->second.soundFont || found->second.contextuallyBypassed)
    return control.requestId == 0;
  const auto instance = found->second.instance;
  if (control.requestId != 0) {
    const auto bank = assets_.find(static_cast<std::uint64_t>(command.logicalId) << 32u);
    if (bank == assets_.end() || control.targetRevision == 0 ||
        bank->second.requestRevision.load(std::memory_order_acquire) != control.targetRevision ||
        (engine_->instanceAssetState(instance, 0) & 0xffu) != ET_ASSET_STATE_ACTIVE)
      return false;
  }
  switch (control.kind) {
  case SoundFontControlKind::metering:
    return engine_->setInstanceMidiMetering(instance, control.value) == ET_OK;
  case SoundFontControlKind::mix:
    // Establish the first generation before the mixer changes a channel mask.
    if (engine_->instanceMidiGeneration(instance) == 0u)
      (void)engine_->setInstanceMidiEvents(instance, nullptr, 0u, 1u, ET_MIDI_RETIME);
    return engine_->setInstanceMidiChannelMix(instance, control.channel, control.value) == ET_OK;
  case SoundFontControlKind::channel: {
    if (control.messageCount == 0 || control.messageCount > control.messages.size()) return false;
    std::array<et_midi_event, 3> edits{};
    for (std::uint32_t index = 0; index < control.messageCount; ++index)
      edits[index].message = control.messages[index];
    // A bank can be cleared or exchanged after the UI queued this edit.
    const auto status = engine_->setInstanceMidiEvents(instance, edits.data(), control.messageCount,
        engine_->instanceMidiGeneration(instance), ET_MIDI_CONTROL_ONLY);
    return control.requestId == 0 || status == ET_OK;
  }
  }
  return false;
}

void EngineHost::restoreSoundFontMixerUnlocked(InstanceEntry &entry) noexcept {
  if (!entry.soundFontMixer ||
      (engine_->instanceAssetState(entry.instance, 0) & 0xffu) != ET_ASSET_STATE_ACTIVE)
    return;
  const auto state = entry.soundFontMixer->readOnOwner();
  if (!state) return;
  auto generation = engine_->instanceMidiGeneration(entry.instance);
  if (generation == 0u) generation = 1u;
  // Retiming with no events consumes a prepared bank's pending note reset
  // before channel hydration, without starting notes or playback.
  if (engine_->setInstanceMidiEvents(entry.instance, nullptr, 0u, generation, ET_MIDI_RETIME) != ET_OK)
    return;

  std::array<et_midi_event, 1u + 16u * 11u> events{};
  std::uint32_t count = 0;
  events[count++] = {0u, 0u, state->system, ET_MIDI_SYSTEM_RESET, 0u, 0u};
  const bool xg = state->system == ET_MIDI_SYSTEM_XG;
  for (std::uint32_t channel = 0; channel < state->channels.size(); ++channel) {
    const auto &row = state->channels[channel];
    const bool drumPart = ((state->drumParts >> channel) & 1u) != 0;
    events[count++] = {0u, (channel << 8u) | (drumPart ? 0x10000u : 0u), 0u,
                       ET_MIDI_DRUM_MODE, 0u, 0u};
    const auto cc = [&](const std::uint32_t controller, const std::uint32_t value) {
      events[count++] = {0u, 0xb0u | channel | (controller << 8u) | (value << 16u), 0u,
                         ET_MIDI_HYDRATE_CHANNEL_ONLY, 0u, 0u};
    };
    if (xg) {
      // An XG bank can select percussion even on a melodic part. Replaying
      // it as a permanent drum part would prevent a later melodic patch.
      const bool drumBank = row.selectedBank == 128u;
      cc(0, drumBank && (!drumPart || row.bankMsb >= 126u) ? 127u : 0u);
      cc(32, drumBank ? row.bankLsb : row.selectedBank);
    } else {
      cc(0, drumPart ? row.bankMsb : row.selectedBank);
    }
    events[count++] = {0u, 0xc0u | channel | (std::uint32_t{row.program} << 8u), 0u,
                       ET_MIDI_HYDRATE_CHANNEL_ONLY, 0u, 0u};
    // Pending Bank Select can differ from the bank that the program selected.
    cc(0, row.bankMsb);
    cc(32, row.bankLsb);
    cc(7, row.volume);
    cc(10, row.pan);
    cc(11, row.expression);
    cc(91, row.reverb);
    cc(93, row.chorus);
  }
  if (engine_->setInstanceMidiEvents(entry.instance, events.data(), count, generation,
                                    ET_MIDI_HYDRATE_CHANNEL_STATE) == ET_OK)
    entry.drumParts = state->drumParts;
}

void EngineHost::resetSoundFontInputUnlocked(InstanceEntry &entry) noexcept {
  if (!entry.midiRendering) return;
  // A skipped node will miss note-offs. Release its input state before
  // it can rejoin the active pipeline.
  const auto generation = engine_->instanceMidiGeneration(entry.instance);
  (void)engine_->setInstanceMidiEvents(entry.instance, nullptr, 0u, generation, ET_MIDI_RESET);
  entry.midiRendering = false;
  restoreSoundFontMixerUnlocked(entry);
}

void EngineHost::stageMidiUnlocked(const std::span<const et_midi_event> events,
                                  const std::uint32_t channels,
                                  const bool masterBypass) noexcept {
  if (!hasSoundFont_ || activeDescriptorByteCount_ == 0) return;
  const auto nodeCount = readUint32(activeDescriptor_.data() + 4u);
  for (std::uint32_t index = 0; index < nodeCount; ++index) {
    auto *entry = analysisNodes_[index];
    if (entry == nullptr || !entry->soundFont || entry->contextuallyBypassed) continue;
    const auto *node = activeDescriptor_.data() + kPipelineDescriptorHeaderBytes +
                       index * kPipelineDescriptorNodeBytes;
    if (masterBypass || !midiNodeRuns(node, channels)) {
      resetSoundFontInputUnlocked(*entry);
      continue;
    }
    const auto instance = entry->instance;
    if ((engine_->instanceAssetState(instance, 0) & 0xffu) != ET_ASSET_STATE_ACTIVE) continue;
    const auto generation = engine_->instanceMidiGeneration(instance);
    const auto attached = generation == 0u ? 1u : generation;
    if ((generation == 0u || !events.empty()) &&
        engine_->setInstanceMidiEvents(instance, events.empty() ? nullptr : events.data(),
            static_cast<std::uint32_t>(events.size()), attached,
            generation == 0u ? static_cast<std::uint32_t>(ET_MIDI_RETIME) : 0u) != ET_OK) {
      recordProcessFailure(ProcessError::midiEventsRejected);
      continue;
    }
    // Telemetry exposes effective percussion, which includes XG Bank Select.
    // Remember the independent SysEx part designation for project restoration.
    for (const auto &event : events) {
      if (event.flags == ET_MIDI_SYSTEM_RESET) entry->drumParts = 1u << 9u;
      if (event.flags == ET_MIDI_DRUM_MODE) {
        const auto bit = 1u << ((event.message >> 8u) & 15u);
        entry->drumParts = static_cast<std::uint16_t>(
            (event.message >> 16u) ? entry->drumParts | bit : entry->drumParts & ~bit);
      }
    }
    if (engine_->setInstanceMidiClock(instance, engine_->instanceMidiClock(instance),
                                     attached, ET_MIDI_CLOCK_RUNNING) == ET_OK)
      entry->midiRendering = true;
  }
}

bool EngineHost::tryProcessBlock(float *const *channels, const std::uint32_t channelCount,
                                 const std::uint32_t frameCount, const double timeSeconds,
                                 const bool masterBypass,
                                 AudioCommandQueue *commands) noexcept {
  return tryProcessBlock(channels, channelCount, frameCount, timeSeconds, masterBypass,
                         commands, nullptr);
}

bool EngineHost::tryProcessBlock(float *const *channels, const std::uint32_t channelCount,
                                 const std::uint32_t frameCount, const double timeSeconds,
                                 const bool masterBypass,
                                 AudioCommandQueue *commands,
                                 LatestParameterMailbox *parameterMailbox) noexcept {
  if (channels == nullptr || channelCount == 0 || channelCount > channels_ ||
      frameCount == 0 || frameCount > maxProcessFrames_ ||
      !std::isfinite(timeSeconds)) {
    return false;
  }
  ProcessBatch batch;
  if (!beginProcessBatch(batch, commands, parameterMailbox)) {
    return false;
  }
  const auto processed =
      batch.processChunk(channels, channelCount, frameCount, timeSeconds, masterBypass);
  return batch.finish() && processed;
}

EngineHost::ProcessBatch::~ProcessBatch() { (void)finish(); }

bool EngineHost::ProcessBatch::stageParameters(
    const std::uint32_t logicalId, const std::span<const float> packed,
    const std::uint32_t paramsHash,
    const std::span<const std::uint8_t> parameterBytes) noexcept {
  ResolvedParameterTarget target;
  if (!resolveParameterTarget(logicalId, paramsHash, target)) {
    return false;
  }
  return stageParameters(target, packed, parameterBytes);
}

bool EngineHost::ProcessBatch::resolveParameterTarget(
    const std::uint32_t logicalId, const std::uint32_t paramsHash,
    ResolvedParameterTarget &target) noexcept {
  target = {};
  if (host_ == nullptr || failed_) {
    return false;
  }
  const auto found = host_->instances_.find(logicalId);
  if (found == host_->instances_.end() || found->second.paramsHash != paramsHash) {
    host_->processCounterAtoms_.parameterStageFailures.fetch_add(
        1, std::memory_order_relaxed);
    host_->recordProcessFailure(ProcessError::parameterTargetUnavailable);
    failed_ = true;
    return false;
  }
  target = {logicalId, found->second.instance, paramsHash,
            found->second.contextuallyBypassed};
  return true;
}

bool EngineHost::ProcessBatch::stageParameters(
    const ResolvedParameterTarget &target, const std::span<const float> packed,
    const std::span<const std::uint8_t> parameterBytes) noexcept {
  if (host_ == nullptr || failed_ || !target ||
      packed.size() > std::numeric_limits<std::uint32_t>::max() ||
      parameterBytes.size() > std::numeric_limits<std::uint32_t>::max()) {
    if (host_ != nullptr) {
      host_->processCounterAtoms_.parameterStageFailures.fetch_add(
          1, std::memory_order_relaxed);
      host_->recordProcessFailure(ProcessError::parameterStageRejected);
    }
    failed_ = true;
    return false;
  }
  if (target.contextuallyBypassed) {
    return true;
  }
  const auto previousLatency = host_->engine_->instanceLatency(target.instance);
  const auto parametersStaged = host_->updateParametersUnlocked(
      target.logicalId, packed, target.paramsHash, parameterBytes);
  if (host_->engine_->instanceLatency(target.instance) != previousLatency) {
    pipelinePlanDirty_ = true;
  }
  if (!parametersStaged) {
    host_->processCounterAtoms_.parameterStageFailures.fetch_add(
        1, std::memory_order_relaxed);
    host_->recordProcessFailure(ProcessError::parameterStageRejected);
    failed_ = true;
    return false;
  }
  return true;
}

bool EngineHost::ProcessBatch::processChunk(float *const *channels,
                                            const std::uint32_t channelCount,
                                            const std::uint32_t frameCount,
                                            const double timeSeconds,
                                            const bool masterBypass) noexcept {
  return processChunk(channels, channels, channelCount, frameCount, timeSeconds, masterBypass);
}

bool EngineHost::ProcessBatch::processChunk(const float *const *input, float *const *output,
                                            const std::uint32_t channelCount,
                                            const std::uint32_t frameCount,
                                            const double timeSeconds,
                                            const bool masterBypass,
                                            const std::span<const et_midi_event> midiEvents,
                                            const et_host_transport *transport) noexcept {
  if (host_ == nullptr || failed_ || input == nullptr || output == nullptr || channelCount == 0 ||
      channelCount > host_->channels_ || frameCount == 0 ||
      frameCount > host_->maxProcessFrames_ || !std::isfinite(timeSeconds)) {
    if (host_ != nullptr) {
      host_->processCounterAtoms_.processFailures.fetch_add(1,
                                                            std::memory_order_relaxed);
      host_->recordProcessFailure(ProcessError::invalidProcessChunk);
    }
    failed_ = true;
    return false;
  }
  for (std::uint32_t channel = 0; channel < channelCount; ++channel) {
    if (input[channel] == nullptr || output[channel] == nullptr) {
      host_->processCounterAtoms_.processFailures.fetch_add(1,
                                                            std::memory_order_relaxed);
      host_->recordProcessFailure(ProcessError::invalidProcessChunk);
      failed_ = true;
      return false;
    }
    std::memcpy(host_->combined_ + static_cast<std::size_t>(channel) * frameCount,
                input[channel], sizeof(float) * frameCount);
  }
  constexpr auto pauseOffset =
      offsetof(generated::TonalBalanceEQPluginParams, measurementPaused) / sizeof(float);
  for (auto &[logicalId, entry] : host_->instances_) {
    (void)logicalId;
    if (entry.analysisRole == AnalysisRole::swing &&
        !host_->stageSwingTransport(entry, masterBypass ? nullptr : transport,
                                    frameCount, blockFrames_ + frameCount)) {
      host_->recordProcessFailure(ProcessError::commandRejected);
      failed_ = true;
      return false;
    }
    if (!entry.measurementParameters.empty() &&
        entry.measurementParameters[pauseOffset] !=
            (host_->frequencyPreviewActive_ ? 1.0f : 0.0f) &&
        !host_->stageFloatsUnlocked(entry, entry.measurementParameters, entry.paramsHash)) {
      host_->processCounterAtoms_.parameterStageFailures.fetch_add(1, std::memory_order_relaxed);
      host_->recordProcessFailure(ProcessError::parameterStageRejected);
      failed_ = true;
      return false;
    }
  }
  et_status status = ET_ERR_STATE;
  if (!host_->refreshAnalysisSourcesUnlocked(channelCount, masterBypass)) {
    host_->recordProcessFailure(ProcessError::commandRejected);
    failed_ = true;
    return false;
  }
  if (midiEvents.size() <= kMaxMidiEvents &&
      (midiEvents.empty() || midiEvents.back().offset_frames < frameCount)) {
    host_->stageMidiUnlocked(midiEvents, channelCount, masterBypass);
  } else {
    host_->recordProcessFailure(ProcessError::midiEventsRejected);
    host_->stageMidiUnlocked({}, channelCount, masterBypass);
  }
  if (transport == nullptr) {
    host_->engine_->setHostTransport(nullptr);
  } else {
    const HostTransport context{transport->flags, transport->tempo_bpm, transport->ppq_position,
        transport->bar_start_ppq, transport->time_signature_numerator,
        transport->time_signature_denominator};
    host_->engine_->setHostTransport(&context);
  }
  host_->spectrumCapture_.beginBlock(masterBypass);
  {
#if defined(_M_IX86) || defined(_M_X64) || defined(__i386__) || defined(__x86_64__)
    const ScopedMxcsrDenormalFlush mxcsrDenormalFlush;
#endif
    status = host_->engine_->processPipeline(channelCount, frameCount, timeSeconds,
                                             masterBypass ? 1u : 0u);
  }
  if (status != ET_OK) {
    host_->processCounterAtoms_.processFailures.fetch_add(1,
                                                          std::memory_order_relaxed);
    host_->recordProcessFailure(ProcessError::engineProcessRejected);
    failed_ = true;
    return false;
  }
  for (std::uint32_t channel = 0; channel < channelCount; ++channel) {
    std::memcpy(output[channel],
                host_->combined_ + static_cast<std::size_t>(channel) * frameCount,
                sizeof(float) * frameCount);
  }
  host_->processedFrames_ += frameCount;
  blockFrames_ += frameCount;
  host_->mixerProcessedFrames_ += frameCount;
  return true;
}

bool EngineHost::ProcessBatch::finish(const bool refreshLatency) noexcept {
  if (host_ == nullptr) {
    return !failed_;
  }
  auto *host = host_;
  auto instanceLatencyChanged = false;
  // A kernel may publish latency only after processing a parameter transition.
  // This bounded observation reads existing instances without preparing plans.
  (void)host->refreshLatencyUnlocked(&instanceLatencyChanged);
  if (latencyDirty_ || pipelinePlanDirty_ || refreshLatency || instanceLatencyChanged) {
    host->processCounterAtoms_.latencyRefreshes.fetch_add(1,
                                                          std::memory_order_relaxed);
  }
  if (pipelinePlanDirty_ || instanceLatencyChanged) {
    host->pipelinePlanRevision_.fetch_add(1, std::memory_order_acq_rel);
  }
  if (host->assetPreparationLatencyPolling_) {
    host->assetPreparationLatencyPolling_ = host->refreshAssetStatesUnlocked();
  }
  host->drainTelemetryUnlocked();
  host->refreshCircuitFaultsUnlocked();
  host->processCounterAtoms_.telemetryDrains.fetch_add(1,
                                                       std::memory_order_relaxed);
  host->processCounterAtoms_.completedBatches.fetch_add(1,
                                                        std::memory_order_relaxed);
  const auto succeeded = !failed_;
  host_ = nullptr;
  return succeeded;
}

bool EngineHost::beginProcessBatch(
    ProcessBatch &batch, AudioCommandQueue *commands,
    LatestParameterMailbox *parameterMailbox) noexcept {
  if (batch.active()) {
    return false;
  }
  processCounterAtoms_.batchAttempts.fetch_add(1, std::memory_order_relaxed);
  // No lock is taken here. The owner only mutates the engine from a control
  // thread after it has proven that no block is in flight, so concurrent
  // control work can never cost the audio callback a block.
  if (!prepared_ || combined_ == nullptr) {
    recordProcessFailure(ProcessError::notPrepared);
    return false;
  }
  batch.host_ = this;
  batch.blockFrames_ = 0;
  // Asset preparation becomes active from processPipeline(), so its latency
  // must be observed at block housekeeping until it reaches a terminal state.
  batch.latencyDirty_ = assetPreparationLatencyPolling_;
  batch.pipelinePlanDirty_ = false;
  batch.failed_ = false;

  const auto apply = [this, &batch](const AudioCommand &command) noexcept {
    if (command.type == AudioCommandType::soundFontMidiControl &&
        command.soundFontControl.requestId != 0) {
      const auto &control = command.soundFontControl;
      SoundFontControlResult result{control.requestId, control.pageGeneration, std::nullopt};
      if (applySoundFontControlUnlocked(command)) result.appliedFrame = mixerProcessedFrames_;
      // The bridge reserves result capacity before enqueueing tracked controls.
      (void)soundFontControlResults_.push(result);
      return;
    }
    if (applyCommandUnlocked(command, &batch.pipelinePlanDirty_)) {
      batch.latencyDirty_ = true;
    } else {
      batch.failed_ = true;
      processCounterAtoms_.commandFailures.fetch_add(1,
                                                      std::memory_order_relaxed);
      recordProcessFailure(ProcessError::commandRejected);
    }
  };
  if (commands != nullptr) {
    AudioCommand command;
    while (commands->pop(command)) {
      apply(command);
    }
  }
  if (parameterMailbox != nullptr) {
    parameterMailbox->consumePending(apply);
  }
  if (batch.failed_) {
    (void)batch.finish();
    return false;
  }
  return true;
}

void EngineHost::refreshCircuitFaultsUnlocked() noexcept {
  static_assert(std::atomic<std::uint64_t>::is_always_lock_free);
  for (const auto &[id, entry] : instances_) {
    (void)id;
    if (!entry.circuitFault) continue;
    effetune::RuntimeEventState event{};
    if (engine_->readInstanceRuntimeEvent(entry.instance, event) != ET_OK) continue;
    const auto state = static_cast<std::uint64_t>(event.generation) |
        (static_cast<std::uint64_t>(event.latched != 0) << 32u) |
        (static_cast<std::uint64_t>(event.cause) << 33u);
    entry.circuitFault->state.store(state, std::memory_order_release);
  }
}

std::vector<EngineHost::CircuitFaultSnapshot> EngineHost::circuitFaults() const {
  // Like assetState(), this locks only control-side instance lifetime. The audio
  // owner never takes the mutex; it publishes each complete event in one store.
  std::scoped_lock lock(engineMutex_);
  std::vector<CircuitFaultSnapshot> result;
  if (!validDescriptor(activeDescriptor_.data(), activeDescriptorByteCount_)) return result;
  const auto nodeCount = readUint32(activeDescriptor_.data() + 4u);
  for (const auto &[id, entry] : instances_) {
    if (!entry.circuitFault) continue;
    bool inPipeline = false;
    for (std::uint32_t node = 0; node < nodeCount; ++node) {
      if (readUint32(activeDescriptor_.data() + kPipelineDescriptorHeaderBytes +
                     node * kPipelineDescriptorNodeBytes) == entry.instance) {
        inPipeline = true;
        break;
      }
    }
    if (!inPipeline) continue;
    const auto state = entry.circuitFault->state.load(std::memory_order_acquire);
    result.push_back({id, entry.circuitFault->instanceEpoch, static_cast<std::uint32_t>(state),
                      ((state >> 32u) & 1u) != 0, static_cast<std::uint32_t>(state >> 33u),
                      entry.circuitFault->kind});
  }
  return result;
}

EngineHost::ProcessCounters EngineHost::processCounters() const noexcept {
  return {processCounterAtoms_.batchAttempts.load(std::memory_order_relaxed),
          processCounterAtoms_.commandFailures.load(std::memory_order_relaxed),
          processCounterAtoms_.parameterStageFailures.load(std::memory_order_relaxed),
          processCounterAtoms_.processFailures.load(std::memory_order_relaxed),
          processCounterAtoms_.completedBatches.load(std::memory_order_relaxed),
          processCounterAtoms_.telemetryDrains.load(std::memory_order_relaxed),
          processCounterAtoms_.latencyRefreshes.load(std::memory_order_relaxed)};
}

void EngineHost::recordProcessFailure(const ProcessError error) noexcept {
  lastProcessError_.store(error, std::memory_order_relaxed);
  processFailureSequence_.fetch_add(1, std::memory_order_release);
}

EngineHost::ProcessFailureDiagnostic EngineHost::processFailureDiagnostic() const noexcept {
  const auto sequence = processFailureSequence_.load(std::memory_order_acquire);
  return {sequence, lastProcessError_.load(std::memory_order_relaxed)};
}

std::uint32_t EngineHost::pipelineLatency() const {
  return pipelineLatency_.load(std::memory_order_acquire);
}

bool EngineHost::refreshPipelinePlan(std::uint64_t &refreshedRevision,
                                     std::string *error) {
  std::scoped_lock lock(engineMutex_);
  if (!prepared_ || !validDescriptor(activeDescriptor_.data(), activeDescriptorByteCount_)) {
    setError(error, "DSP pipeline is not configured");
    return false;
  }
  effetune::Engine::PipelineLatencySnapshot snapshot;
  effetune::Engine::PipelineLatencyUpdate update;
  auto status = engine_->capturePipelineLatencySnapshot(snapshot);
  if (status == ET_OK) {
    status = effetune::Engine::preparePipelineLatencyUpdate(snapshot, update);
  }
  if (status == ET_OK) {
    status = engine_->applyPipelineLatencyUpdate(update);
  }
  if (status != ET_OK) {
    setError(error, "Pipeline latency update failed with status " + std::to_string(status));
    return false;
  }
  refreshedRevision = pipelinePlanRevision_.load(std::memory_order_acquire);
  analysisSourcesDirty_ = true;
  (void)refreshLatencyUnlocked();
  return true;
}

bool EngineHost::capturePipelineLatencyUpdate() noexcept {
  if (!prepared_ ||
      engine_->capturePipelineLatencySnapshot(latencyUpdate_->snapshot) != ET_OK) {
    return false;
  }
  latencyUpdate_->revision = pipelinePlanRevision();
  return true;
}

bool EngineHost::preparePipelineLatencyUpdate(std::uint32_t &latency) noexcept {
  // Only the transferred snapshot is read here, never the live Engine.
  auto update = std::unique_ptr<effetune::Engine::PipelineLatencyUpdate>(
      new (std::nothrow) effetune::Engine::PipelineLatencyUpdate);
  if (!update || effetune::Engine::preparePipelineLatencyUpdate(
                     latencyUpdate_->snapshot, *update) != ET_OK) {
    return false;
  }
  latency = update->plannedLatency();
  latencyUpdate_->update.swap(update);
  return true;
}

bool EngineHost::applyPipelineLatencyUpdate(std::uint64_t &revision) noexcept {
  if (!latencyUpdate_->update ||
      engine_->applyPipelineLatencyUpdate(*latencyUpdate_->update) != ET_OK) {
    return false;
  }
  revision = latencyUpdate_->revision;
  analysisSourcesDirty_ = true;
  (void)refreshLatencyUnlocked();
  return true;
}

void EngineHost::discardPipelineLatencyUpdate() noexcept {
  latencyUpdate_->update.reset();
}

void EngineHost::storeActiveDescriptorUnlocked(const std::uint8_t *descriptor,
                                               const std::uint32_t byteCount) noexcept {
  spectrumCapture_.invalidate();
  analysisSourcesDirty_ = true;
  analysisNodes_.fill(nullptr);
  if (!validDescriptor(descriptor, byteCount) || byteCount > activeDescriptor_.size()) {
    activeDescriptorByteCount_ = 0;
    return;
  }
  std::copy_n(descriptor, byteCount, activeDescriptor_.begin());
  activeDescriptorByteCount_ = byteCount;
  const auto nodeCount = readUint32(descriptor + 4u);
  for (std::uint32_t index = 0; index < nodeCount; ++index) {
    const auto instance = readUint32(descriptor + kPipelineDescriptorHeaderBytes +
                                    index * kPipelineDescriptorNodeBytes);
    const auto logical = spectrumInstanceIds_.find(instance);
    if (logical != spectrumInstanceIds_.end()) {
      const auto entry = instances_.find(logical->second);
      if (entry != instances_.end()) {
        analysisNodes_[index] = &entry->second;
        const auto channelSpec = descriptor[kPipelineDescriptorHeaderBytes +
                                            index * kPipelineDescriptorNodeBytes + 7];
        entry->second.renderChannels = samplePlayerProcessingChannels(
            static_cast<std::int8_t>(channelSpec), channels_);
      }
    }
  }
  if (hasSoundFont_) {
    for (auto &[id, entry] : instances_) {
      (void)id;
      if (!entry.midiRendering) continue;
      const auto active = std::find(analysisNodes_.begin(), analysisNodes_.end(), &entry);
      if (active == analysisNodes_.end() ||
          !midiNodeRuns(descriptor + kPipelineDescriptorHeaderBytes +
                           std::distance(analysisNodes_.begin(), active) * kPipelineDescriptorNodeBytes,
                       channels_))
        resetSoundFontInputUnlocked(entry);
    }
  }
}

bool EngineHost::refreshAnalysisSourcesUnlocked(const std::uint32_t channels,
                                                const bool masterBypass) noexcept {
  if (!analysisSourcesDirty_ && channels == analysisChannels_ &&
      masterBypass == analysisMasterBypass_) return true;
  for (auto &[id, entry] : instances_) {
    (void)id;
    entry.pendingAnalysisSource = 0;
  }
  // Match findUpstreamAnalysisSource() against the descriptor actually being rendered.
  // Control-side edits and a pending latency plan cannot change this audio-owned view.
  if (!masterBypass && validDescriptor(activeDescriptor_.data(), activeDescriptorByteCount_)) {
    const auto nodeCount = readUint32(activeDescriptor_.data() + 4u);
    const auto *nodes = activeDescriptor_.data() + kPipelineDescriptorHeaderBytes;
    for (std::uint32_t index = 0; index < nodeCount; ++index) {
      const auto *node = nodes + index * kPipelineDescriptorNodeBytes;
      auto *entry = analysisNodes_[index];
      if (!entry || entry->contextuallyBypassed || !midiNodeRuns(node, channels)) continue;
      const bool swing = entry->analysisRole == AnalysisRole::swing;
      if (!swing && entry->analysisRole != AnalysisRole::consumer) continue;
      const auto role = swing ? AnalysisRole::rhythm : AnalysisRole::producer;
      for (auto previous = index; previous > 0;) {
        const auto *source = analysisNodes_[--previous];
        const auto *upstream = nodes + previous * kPipelineDescriptorNodeBytes;
        if (!source || !upstream[4] || !upstream[8]) continue;
        if (source->analysisRole == role) {
          const bool compatible = swing ? source->defaultRhythmRange && !source->metronomeClick :
              source->minimumMidi == entry->minimumMidi && source->maximumMidi == entry->maximumMidi;
          if (compatible && !source->contextuallyBypassed &&
              upstream[5] == node[5] && upstream[7] == node[7]) {
            Engine::PipelineTapLatency sourceTiming, consumerTiming;
            if (engine_->pipelineTapLatency(source->instance, sourceTiming) &&
                engine_->pipelineTapLatency(entry->instance, consumerTiming) &&
                sourceTiming.input == consumerTiming.input)
              entry->pendingAnalysisSource = source->instance;
            break;
          }
          if (!swing) break; // SFZ only considers the nearest Note Spectrogram.
        }
        const auto pureDisplay = source->analysisRole == AnalysisRole::display ||
            source->analysisRole == AnalysisRole::producer ||
            (source->analysisRole == AnalysisRole::rhythm && !source->metronomeClick);
        if (upstream[6] == node[5] && (upstream[5] != upstream[6] || !pureDisplay)) break;
      }
    }
  }
  for (auto &[id, entry] : instances_) {
    (void)id;
    if ((entry.analysisRole != AnalysisRole::consumer && entry.analysisRole != AnalysisRole::swing) ||
        entry.contextuallyBypassed ||
        entry.analysisSource == entry.pendingAnalysisSource) continue;
    if (engine_->setInstanceAnalysisSource(entry.instance, entry.pendingAnalysisSource) != ET_OK)
      return false;
    entry.analysisSource = entry.pendingAnalysisSource;
  }
  analysisSourcesDirty_ = false;
  analysisChannels_ = channels;
  analysisMasterBypass_ = masterBypass;
  return true;
}

bool EngineHost::refreshLatencyUnlocked(bool *instanceLatencyChanged) noexcept {
  if (instanceLatencyChanged != nullptr) {
    *instanceLatencyChanged = false;
  }
  if (!validDescriptor(activeDescriptor_.data(), activeDescriptorByteCount_)) {
    observedLatencyNodes_.fill(false);
    convolutionTailFrames_.store(0, std::memory_order_release);
    const auto previous = pipelineLatency_.exchange(0, std::memory_order_acq_rel);
    if (previous != 0) {
      latencyRevision_.fetch_add(1, std::memory_order_acq_rel);
    }
    return previous != 0;
  }
  std::array<std::uint64_t, kMaxBus + 1> tails{};
  const auto previousLatencies = observedInstanceLatencies_;
  const auto previousNodes = observedLatencyNodes_;
  observedLatencyNodes_.fill(false);
  const auto nodeCount = readUint32(activeDescriptor_.data() + 4u);
  for (std::uint32_t index = 0; index < nodeCount; ++index) {
    const auto *node = activeDescriptor_.data() + kPipelineDescriptorHeaderBytes +
                       index * kPipelineDescriptorNodeBytes;
    const auto inputBus = node[5];
    const auto outputBus = node[6];
    if (node[4] == 0 || node[8] == 0 || inputBus > kMaxBus || outputBus > kMaxBus) {
      continue;
    }

    const auto channelSpec = static_cast<std::int8_t>(node[7]);
    std::uint32_t firstChannel = 0;
    std::uint32_t routedChannels = channels_;
    if (channelSpec != -2) {
      if (channelSpec == -1) {
        routedChannels = 2;
      } else if (channelSpec >= 16 && channelSpec <= 19) {
        firstChannel = static_cast<std::uint32_t>(channelSpec - 16) * 2u;
        routedChannels = 2;
      } else if (channelSpec >= 0 && channelSpec < 8) {
        firstChannel = static_cast<std::uint32_t>(channelSpec);
        routedChannels = 1;
      } else {
        continue;
      }
    }
    if (firstChannel + routedChannels > channels_) {
      continue;
    }

    const auto *entry = analysisNodes_[index];
    auto tail = tails[inputBus];
    if (entry && entry->impulseTailFrames)
      tail += std::uint64_t{entry->impulseTailFrames} + entry->preDelayFrames;
    // SwingPlugin.getOfflineTailSeconds() excludes its fixed pipeline latency.
    if (entry && entry->analysisRole == AnalysisRole::swing)
      tail += static_cast<std::uint32_t>(std::ceil(sampleRate_ * 260. / 1000.));
    tails[outputBus] = std::max(tails[outputBus], tail);
    const auto instanceLatency = engine_->instanceLatency(readUint32(node));
    observedInstanceLatencies_[index] = instanceLatency;
    observedLatencyNodes_[index] = true;
    if (instanceLatencyChanged != nullptr &&
        ((!previousNodes[index] && instanceLatency != 0u) ||
         (previousNodes[index] && previousLatencies[index] != instanceLatency))) {
      *instanceLatencyChanged = true;
    }
  }

  // Kernel latencies above detect a stale plan, but only the upstream applied
  // plan is the latency the host may advertise.
  convolutionTailFrames_.store(static_cast<std::uint32_t>(std::min<std::uint64_t>(tails[0], UINT32_MAX)),
                               std::memory_order_release);
  const auto pipelineLatency = engine_->pipelineLatency();
  const auto previous = pipelineLatency_.exchange(pipelineLatency, std::memory_order_acq_rel);
  if (previous != pipelineLatency) {
    latencyRevision_.fetch_add(1, std::memory_order_acq_rel);
  }
  return previous != pipelineLatency;
}

bool EngineHost::updateSoundFontMixerTelemetryUnlocked(
    const std::span<const std::uint8_t> bytes) noexcept {
  if (soundFontMixerTaps_.empty()) return false;
  auto hasMixerFrame = false;
  for (std::size_t offset = 0; bytes.size() - offset >= 16u;) {
    const auto *header = bytes.data() + offset;
    const auto size = readUint16(header + 12u);
    const auto frameBytes = (16u + size + 3u) & ~3u;
    if (frameBytes > bytes.size() - offset) break;
    offset += frameBytes;
    if (readUint16(header) != 35u || readUint16(header + 2u) != 3u || size != 588u) continue;
    const auto found = soundFontMixerTaps_.find(readUint32(header + 4u));
    if (found == soundFontMixerTaps_.end()) continue;
    hasMixerFrame = true;
    const auto &entry = *found->second;
    // An unloaded player emits default-looking rows. Keep a saved mixer
    // available for the bank that has yet to load.
    if (!entry.soundFontMixer ||
        (engine_->instanceAssetState(entry.instance, 0) & 0xffu) != ET_ASSET_STATE_ACTIVE)
      continue;
    SoundFontMixerState mixer;
    mixer.system = header[16u + 584u];
    mixer.drumParts = 0;
    for (std::size_t channel = 0; channel < mixer.channels.size(); ++channel) {
      const auto *row = header + 16u + 8u + 32u * channel;
      const auto bank = readUint16(row);
      const auto resolved = bank <= 128u && row[2] <= 127u;
      const bool percussion = (row[8] & 4u) != 0;
      if (percussion) mixer.drumParts |= static_cast<std::uint16_t>(1u << channel);
      mixer.channels[channel] = {row[14], row[15], resolved ? row[2] : row[9],
                                 row[3], row[4], row[5], row[6], row[7],
                                 static_cast<std::uint8_t>(
                                     percussion ? 128u : resolved ? bank :
                                     row[mixer.system == ET_MIDI_SYSTEM_XG ? 15 : 14])};
    }
    // GM/GS report the part designation directly. XG can also reach the drum
    // bank with CC0, without changing the part's designation.
    if (mixer.system == ET_MIDI_SYSTEM_XG) mixer.drumParts &= entry.drumParts;
    entry.soundFontMixer->publish(mixer);
  }
  return hasMixerFrame;
}

void EngineHost::drainTelemetryUnlocked() noexcept {
  const auto write = telemetry_->write.load(std::memory_order_relaxed);
  const auto next = (write + 1u) % TelemetryStorage::kSlotCount;
  std::uint32_t dropped = 0;
  if (next == telemetry_->read.load(std::memory_order_acquire)) {
    const auto bytes = engine_->readTelemetry(
        telemetry_->discard.data(), static_cast<std::uint32_t>(telemetry_->discard.size()),
        &dropped);
    (void)updateSoundFontMixerTelemetryUnlocked(std::span(telemetry_->discard).first(bytes));
    addDroppedFrames(telemetry_->producerDroppedFrames,
                     static_cast<std::uint64_t>(dropped) +
                         countTelemetryFrames(telemetry_->discard.data(), bytes));
    return;
  }
  auto &slot = telemetry_->slots[write];
  slot.byteCount = engine_->readTelemetry(slot.bytes.data(),
                                          static_cast<std::uint32_t>(slot.bytes.size()), &dropped);
  slot.droppedFrames = dropped;
  slot.mixerEndFrame.reset();
  if (updateSoundFontMixerTelemetryUnlocked(std::span(slot.bytes).first(slot.byteCount)))
    slot.mixerEndFrame = mixerProcessedFrames_;
  if (slot.byteCount != 0 || dropped != 0) {
    telemetry_->write.store(next, std::memory_order_release);
  }
}

std::uint32_t EngineHost::readTelemetry(const std::span<std::uint8_t> destination,
                                        std::uint32_t &droppedFrames,
                                        std::map<std::uint32_t, std::uint64_t> *sources,
                                        std::optional<std::uint64_t> *mixerEndFrame) {
  std::scoped_lock lock(engineMutex_);
  if (sources) *sources = telemetrySources_;
  if (mixerEndFrame) mixerEndFrame->reset();
  const auto read = telemetry_->read.load(std::memory_order_relaxed);
  const auto write = telemetry_->write.load(std::memory_order_acquire);
  if (read == write || destination.empty()) {
    droppedFrames = 0;
    return 0;
  }
  std::uint64_t dropped = telemetry_->producerDroppedFrames.exchange(
      0, std::memory_order_acq_rel);
  dropped += telemetry_->deliveryDroppedFrames.exchange(0, std::memory_order_acq_rel);
  auto index = read;
  std::size_t bytes = 0;
  while (index != write) {
    const auto &slot = telemetry_->slots[index];
    if (slot.byteCount > destination.size() - bytes) {
      break;
    }
    std::memcpy(destination.data() + bytes, slot.bytes.data(), slot.byteCount);
    bytes += slot.byteCount;
    dropped += slot.droppedFrames;
    // The bridge combines slots. Stamp them with the oldest mixer snapshot's
    // boundary so a queued pre-edit snapshot cannot settle a new edit.
    if (mixerEndFrame && !*mixerEndFrame && slot.mixerEndFrame)
      *mixerEndFrame = slot.mixerEndFrame;
    index = (index + 1u) % TelemetryStorage::kSlotCount;
  }
  droppedFrames = static_cast<std::uint32_t>(std::min<std::uint64_t>(
      dropped, std::numeric_limits<std::uint32_t>::max()));
  telemetry_->read.store(index, std::memory_order_release);
  return static_cast<std::uint32_t>(bytes);
}

void EngineHost::discardTelemetry() noexcept {
  std::scoped_lock lock(engineMutex_);
  const auto read = telemetry_->read.load(std::memory_order_relaxed);
  const auto write = telemetry_->write.load(std::memory_order_acquire);
  std::uint64_t dropped = telemetry_->producerDroppedFrames.exchange(
      0, std::memory_order_acq_rel);
  auto index = read;
  while (index != write) {
    const auto &slot = telemetry_->slots[index];
    dropped += slot.droppedFrames;
    dropped += countTelemetryFrames(slot.bytes.data(), slot.byteCount);
    index = (index + 1u) % TelemetryStorage::kSlotCount;
  }
  telemetry_->read.store(write, std::memory_order_release);
  addDroppedFrames(telemetry_->deliveryDroppedFrames, dropped);
}

} // namespace effetune::vst
