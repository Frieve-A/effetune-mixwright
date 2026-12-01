#pragma once

#include "engine/automation_scheduler.h"
#include "pluginterfaces/base/funknownimpl.h"
#include "pluginterfaces/vst/ivstevents.h"
#include "pluginterfaces/vst/ivstparameterchanges.h"

#include <algorithm>
#include <array>
#include <atomic>
#include <cstdint>
#include <cmath>
#include <span>
#include <tuple>

namespace effetune::au {

// AU hosts can send changes from the host control thread and the rendering
// thread. Each producer claims one slot. The single audio reader never waits
// for a producer that was interrupted between claiming and publishing it.
template <typename T, unsigned Capacity> class PendingEvents {
  struct Slot {
    std::atomic<unsigned> sequence{};
    T value{};
  };
  static_assert((Capacity & (Capacity - 1)) == 0);
  static_assert(std::atomic<unsigned>::is_always_lock_free);
  std::array<Slot, Capacity> slots_{};
  std::atomic<unsigned> write_{0};
  std::atomic<unsigned> read_{0};

public:
  PendingEvents() {
    for (unsigned i = 0; i < Capacity; ++i) slots_[i].sequence.store(i);
  }
  bool push(const T &value, unsigned limit = Capacity) noexcept {
    unsigned index = write_.load(std::memory_order_relaxed);
    for (unsigned attempt = 0; attempt < Capacity; ++attempt) {
      if (index - read_.load(std::memory_order_acquire) >= limit) return false;
      auto &slot = slots_[index % Capacity];
      if (slot.sequence.load(std::memory_order_acquire) != index) {
        const unsigned next = write_.load(std::memory_order_relaxed);
        if (next == index) return false;
        index = next;
        continue;
      }
      if (write_.compare_exchange_strong(index, index + 1, std::memory_order_relaxed)) {
        slot.value = value;
        slot.sequence.store(index + 1, std::memory_order_release);
        return true;
      }
    }
    return false;
  }
  bool pop(T &value) noexcept {
    const auto index = read_.load(std::memory_order_relaxed);
    auto &slot = slots_[index % Capacity];
    if (slot.sequence.load(std::memory_order_acquire) != index + 1) return false;
    value = slot.value;
    slot.sequence.store(index + Capacity, std::memory_order_release);
    read_.store(index + 1, std::memory_order_release);
    return true;
  }
};

struct Point {
  Steinberg::Vst::ParamID id{};
  Steinberg::Vst::ParamValue value{};
  Steinberg::int32 offset{};
  unsigned order{};
  std::uint64_t stateGeneration{};
  std::uint32_t duration{};
  double endValue{};
  bool rampTo{};
};

class PointQueue final : public Steinberg::U::ImplementsNonDestroyable<
                             Steinberg::U::Directly<Steinberg::Vst::IParamValueQueue>>, public vst::HostRampPoints {
public:
  std::span<const Point> points;
  bool rampsTo(std::int32_t index) const noexcept override { return points[index].rampTo; }
  Steinberg::Vst::ParamID PLUGIN_API getParameterId() override { return points.front().id; }
  Steinberg::int32 PLUGIN_API getPointCount() override { return static_cast<Steinberg::int32>(points.size()); }
  Steinberg::tresult PLUGIN_API getPoint(Steinberg::int32 index, Steinberg::int32 &offset,
                                        Steinberg::Vst::ParamValue &value) override {
    if (index < 0 || static_cast<size_t>(index) >= points.size()) return Steinberg::kInvalidArgument;
    offset = points[index].offset;
    value = points[index].value;
    return Steinberg::kResultTrue;
  }
  Steinberg::tresult PLUGIN_API addPoint(Steinberg::int32, Steinberg::Vst::ParamValue,
                                        Steinberg::int32 &) override { return Steinberg::kNotImplemented; }
};

class RenderParameters final : public Steinberg::U::ImplementsNonDestroyable<
                                   Steinberg::U::Directly<Steinberg::Vst::IParameterChanges>> {
  static constexpr unsigned capacity = 1024;
  PendingEvents<Point, capacity> pending_;
  static_assert(std::atomic<std::uint64_t>::is_always_lock_free);
  std::atomic<std::uint64_t> stateGeneration_{0};
  std::array<Point, capacity> events_{};
  std::array<Point, 2 * capacity> points_{};
  std::array<PointQueue, capacity> groups_{};
  Steinberg::int32 groupCount_ = 0;

public:
  bool addChange(Steinberg::Vst::ParamID id, Steinberg::Vst::ParamValue value,
                 Steinberg::int32 offset, std::uint32_t duration = 0, double endValue = 0) noexcept {
    return pending_.push({id, value, offset, 0, stateGeneration_.load(std::memory_order_acquire), duration, endValue});
  }
  void discardPending() noexcept { stateGeneration_.fetch_add(1, std::memory_order_acq_rel); }

  void prepareBlock(Steinberg::int32 frames) noexcept {
    unsigned count = 0;
    while (count < capacity && pending_.pop(events_[count])) {
      events_[count].order = count;
      ++count;
    }
    const auto generation = stateGeneration_.load(std::memory_order_acquire);
    const auto end = std::remove_if(events_.begin(), events_.begin() + count, [&](const Point &point) {
      return point.offset > frames || point.stateGeneration != generation;
    });
    std::sort(events_.begin(), end, [](const Point &a, const Point &b) {
      return std::tie(a.id, a.offset, a.order) < std::tie(b.id, b.offset, b.order);
    });
    count = 0;
    for (auto it = events_.begin(); it != end; ++it) {
      const auto &event = *it;
      if (!event.duration) {
        points_[count++] = event;
        continue;
      }
      // The host reschedules long ramps for each render with a signed start
      // offset. Clip at both block edges and at the next event on this lane.
      const auto limit = it + 1 != end && (it + 1)->id == event.id
          ? std::max(0, (it + 1)->offset) : frames;
      const auto start = std::max(0, event.offset);
      const auto finish = static_cast<std::int32_t>(std::clamp<std::int64_t>(
          std::int64_t{event.offset} + event.duration, start, limit));
      auto append = [&](std::int32_t offset, bool interpolated) {
        auto point = event;
        point.offset = offset;
        const double fraction = std::clamp((double(offset) - event.offset) / event.duration, 0.0, 1.0);
        point.value = std::lerp(event.value, event.endValue, fraction);
        point.rampTo = interpolated;
        points_[count++] = point;
      };
      append(start, false);
      if (finish > start) append(finish, true);
    }
    groupCount_ = 0;
    for (unsigned start = 0; start < count;) {
      unsigned end = start + 1;
      while (end < count && points_[end].id == points_[start].id) ++end;
      groups_[groupCount_++].points = std::span(points_).subspan(start, end - start);
      start = end;
    }
  }
  template<class F> void visitRampEnds(F update) const noexcept {
    for (Steinberg::int32 i = 0; i < groupCount_; ++i) {
      const auto &last = groups_[i].points.back();
      if (last.duration) update(last.id, static_cast<float>(last.value));
    }
  }
  void clear() noexcept {
    Point unused;
    for (unsigned received = 0; received < capacity && pending_.pop(unused); ++received) {
    }
    groupCount_ = 0;
  }
  Steinberg::int32 PLUGIN_API getParameterCount() override { return groupCount_; }
  Steinberg::Vst::IParamValueQueue *PLUGIN_API getParameterData(Steinberg::int32 index) override {
    return index >= 0 && index < groupCount_ ? &groups_[index] : nullptr;
  }
  Steinberg::Vst::IParamValueQueue *PLUGIN_API addParameterData(const Steinberg::Vst::ParamID &,
                                                                Steinberg::int32 &) override { return nullptr; }
};

class RenderMidi final : public Steinberg::U::ImplementsNonDestroyable<
                             Steinberg::U::Directly<Steinberg::Vst::IEventList>> {
  using Event = Steinberg::Vst::Event;
  // General traffic cannot occupy the space reserved for pending note releases.
  static constexpr unsigned generalCapacity = 1024;
  static constexpr unsigned capacity = 4096;
  struct Message {
    Event event{};
    std::array<Steinberg::uint8, 11> bytes{};
  };
  PendingEvents<Message, capacity> pending_;
  std::array<Message, capacity> messages_{};
  Steinberg::int32 count_ = 0;

public:
  bool push(const Event &event) noexcept {
    return pending_.push({event, {}}, event.type == Event::kNoteOffEvent ? capacity : generalCapacity);
  }

  bool pushSysEx(std::span<const Steinberg::uint8> bytes) noexcept {
    Message message;
    if (bytes.size() > message.bytes.size()) return false;
    message.event.type = Event::kDataEvent;
    message.event.data.type = Steinberg::Vst::DataEvent::kMidiSysEx;
    message.event.data.size = static_cast<Steinberg::uint32>(bytes.size());
    std::copy(bytes.begin(), bytes.end(), message.bytes.begin());
    return pending_.push(message, generalCapacity);
  }

  void prepareBlock(Steinberg::int32 frames) noexcept {
    count_ = 0;
    for (unsigned received = 0; received < capacity && pending_.pop(messages_[count_]); ++received) {
      auto &message = messages_[count_];
      if (message.event.sampleOffset < frames) {
        if (message.event.type == Event::kDataEvent) message.event.data.bytes = message.bytes.data();
        ++count_;
      }
    }
  }
  void clear() noexcept { prepareBlock(0); }

  Steinberg::int32 PLUGIN_API getEventCount() override { return count_; }
  Steinberg::tresult PLUGIN_API getEvent(Steinberg::int32 index, Event &event) override {
    if (index < 0 || index >= count_) return Steinberg::kInvalidArgument;
    event = messages_[index].event;
    return Steinberg::kResultTrue;
  }
  Steinberg::tresult PLUGIN_API addEvent(Event &) override { return Steinberg::kNotImplemented; }
};

} // namespace effetune::au
