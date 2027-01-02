#include "survey.hpp"

#include <algorithm>
#include <condition_variable>
#include <cstdio>
#include <cwctype>
#include <memory>
#include <mutex>
#include <thread>

#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

#include <winioctl.h>

namespace acm::survey {

namespace {

constexpr std::size_t kBuffer = 256 * 1024;
constexpr int kDeepest = 512;
constexpr std::size_t kDeniedTold = 40;

std::string utf8(std::wstring_view text) {
    if (text.empty()) {
        return {};
    }
    // Half a pair of surrogates, which a name on a disk may hold, comes out as a question mark.
    const int length = WideCharToMultiByte(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), nullptr, 0, nullptr, nullptr);
    std::string out(static_cast<std::size_t>(length), '\0');
    WideCharToMultiByte(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), out.data(), length, nullptr, nullptr);
    return out;
}

// A path as the system takes it at any length.
std::wstring long_path(const std::filesystem::path& path) {
    std::wstring text = std::filesystem::absolute(path).make_preferred().wstring();
    if (text.starts_with(L"\\\\?\\")) {
        return text;
    }
    return text.starts_with(L"\\\\") ? L"\\\\?\\UNC\\" + text.substr(2) : L"\\\\?\\" + text;
}

std::wstring lower(std::wstring text) {
    std::transform(text.begin(), text.end(), text.begin(), [](wchar_t letter) { return static_cast<wchar_t>(std::towlower(letter)); });
    while (text.size() > 7 && text.ends_with(L'\\')) {
        text.pop_back();
    }
    return text;
}

std::int64_t unix_seconds(std::int64_t filetime) { return filetime <= 0 ? 0 : filetime / 10'000'000 - 11'644'473'600; }

// The files that were seen, by their number on the disk. Open addressing: a drive has millions.
class Seen {
public:
    Seen() : slots_(1u << 16, 0) {}
    // False when it was there already.
    bool add(std::uint64_t id) {
        if (id == 0) {
            return true;
        }
        if (count_ * 2 >= slots_.size()) {
            grow();
        }
        if (!put(slots_, id)) {
            return false;
        }
        count_ += 1;
        return true;
    }

private:
    static bool put(std::vector<std::uint64_t>& slots, std::uint64_t id) {
        const std::size_t mask = slots.size() - 1;
        for (std::size_t at = static_cast<std::size_t>((id * 0x9E3779B97F4A7C15ull) >> 20) & mask;; at = (at + 1) & mask) {
            if (slots[at] == id) {
                return false;
            }
            if (slots[at] == 0) {
                slots[at] = id;
                return true;
            }
        }
    }
    void grow() {
        std::vector<std::uint64_t> larger(slots_.size() * 2, 0);
        for (const auto id : slots_) {
            if (id != 0) {
                put(larger, id);
            }
        }
        slots_ = std::move(larger);
    }
    std::vector<std::uint64_t> slots_;
    std::size_t count_ = 0;
};

struct Node {
    std::wstring name;
    std::uint64_t bytes = 0, own = 0, shared = 0, files = 0, folders = 0, denied = 0, links = 0, untold = 0;
    std::int64_t newest = 0;
    bool closed = false;
    std::vector<Node> in;
};

// One folder as it was read: its files still one by one, so that a file with several names is
// given to the same folder every time, whichever of the readers came to it first.
struct Folder {
    std::wstring name;
    Folder* above = nullptr;
    std::vector<std::unique_ptr<Folder>> in;
    std::vector<std::pair<std::uint64_t, std::uint64_t>> files;  // number on the disk, bytes
    std::uint64_t count = 0, links = 0;
    std::int64_t newest = 0;
    bool closed = false, denied = false;
};

class Walk {
public:
    explicit Walk(const Options& options) : options_(options) {
        for (const auto& each : options.closed) {
            closed_.push_back(lower(long_path(each)));
        }
    }

    Node run() {
        base_ = long_path(options_.root);
        while (base_.ends_with(L'\\')) {
            base_.pop_back();
        }
        Folder top;
        waiting_.push_back(&top);
        const unsigned readers = std::clamp(options_.readers, 1u, 16u);
        std::vector<std::thread> threads;
        for (unsigned index = 1; index < readers; ++index) {
            threads.emplace_back([this] { read_on(); });
        }
        read_on();
        for (auto& thread : threads) {
            thread.join();
        }
        return sum(top, base_, 0);
    }

    std::vector<std::string> denied;

private:
    // A disk answers several questions at once faster than one after the other.
    void read_on() {
        const std::unique_ptr<std::byte[]> buffer(new std::byte[kBuffer]);
        std::unique_lock lock(mutex_);
        while (true) {
            more_.wait(lock, [this] { return !waiting_.empty() || reading_ == 0; });
            if (waiting_.empty()) {
                more_.notify_all();
                return;
            }
            // The newest first: the list of those that wait stays short.
            Folder* const folder = waiting_.back();
            waiting_.pop_back();
            reading_ += 1;
            lock.unlock();
            look_into(*folder, buffer.get());
            lock.lock();
            reading_ -= 1;
            for (const auto& each : folder->in) {
                if (!each->closed) {
                    waiting_.push_back(each.get());
                }
            }
            more_.notify_all();
        }
    }

    std::wstring path_of(const Folder& folder) const {
        std::vector<const Folder*> names;
        for (const Folder* at = &folder; at->above != nullptr; at = at->above) {
            names.push_back(at);
        }
        std::wstring path = base_;
        for (auto at = names.rbegin(); at != names.rend(); ++at) {
            path += L'\\';
            path += (*at)->name;
        }
        return path;
    }

    void look_into(Folder& folder, std::byte* buffer) {
        const std::wstring path = path_of(folder);
        if (is_closed(path)) {
            folder.closed = true;
            return;
        }
        const std::wstring opened = path.size() == 6 && path.ends_with(L':') ? path + L'\\' : path;
        const HANDLE handle = CreateFileW(opened.c_str(), FILE_LIST_DIRECTORY, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
                                          OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
        if (handle == INVALID_HANDLE_VALUE) {
            folder.denied = true;
            return;
        }
        bool first = true;
        while (true) {
            if (!GetFileInformationByHandleEx(handle, first ? FileIdBothDirectoryRestartInfo : FileIdBothDirectoryInfo, buffer, kBuffer)) {
                // A file system that cannot tell this, or a folder that went in between.
                folder.denied = GetLastError() != ERROR_NO_MORE_FILES;
                break;
            }
            first = false;
            const std::byte* at = buffer;
            while (true) {
                const auto& entry = *reinterpret_cast<const FILE_ID_BOTH_DIR_INFO*>(at);
                take(entry, folder);
                if (entry.NextEntryOffset == 0) {
                    break;
                }
                at += entry.NextEntryOffset;
            }
        }
        CloseHandle(handle);
        folder.files.shrink_to_fit();
    }

    bool is_closed(const std::wstring& path) const {
        if (closed_.empty()) {
            return false;
        }
        const std::wstring plain = lower(path);
        return std::find(closed_.begin(), closed_.end(), plain) != closed_.end();
    }

    static void take(const FILE_ID_BOTH_DIR_INFO& entry, Folder& folder) {
        const std::wstring_view name(entry.FileName, entry.FileNameLength / sizeof(wchar_t));
        if (name == L"." || name == L"..") {
            return;
        }
        const DWORD attributes = entry.FileAttributes;
        if ((attributes & FILE_ATTRIBUTE_DIRECTORY) != 0) {
            // With a reparse point, EaSize is its tag. One that stands for another place is not
            // followed, nor one that is kept in a cloud: looking into it would fetch it.
            const bool elsewhere = (attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 && IsReparseTagNameSurrogate(entry.EaSize);
            if (elsewhere || (attributes & (FILE_ATTRIBUTE_RECALL_ON_OPEN | FILE_ATTRIBUTE_OFFLINE)) != 0) {
                folder.links += 1;
                return;
            }
            auto below = std::make_unique<Folder>();
            below->name = name;
            below->above = &folder;
            folder.in.push_back(std::move(below));
            return;
        }
        folder.count += 1;
        folder.newest = std::max(folder.newest, unix_seconds(entry.LastWriteTime.QuadPart));
        if (entry.AllocationSize.QuadPart > 0) {
            folder.files.emplace_back(static_cast<std::uint64_t>(entry.FileId.QuadPart), static_cast<std::uint64_t>(entry.AllocationSize.QuadPart));
        }
    }

    // Adds up from below, always in the same order; what was read is given back on the way.
    Node sum(Folder& folder, const std::wstring& path, int level) {
        Node node;
        node.name = std::move(folder.name);
        node.closed = folder.closed;
        node.files = folder.count;
        node.links = folder.links;
        node.newest = folder.newest;
        if (folder.denied) {
            node.denied = 1;
            if (denied.size() < kDeniedTold) {
                denied.push_back(utf8(path.substr(4)));
            }
        }
        for (const auto& [id, bytes] : folder.files) {
            if (seen_.add(id)) {
                node.own += bytes;
            } else {
                node.shared += bytes;
            }
        }
        node.bytes = node.own;
        for (auto& each : folder.in) {
            Node below = level < kDeepest ? sum(*each, path + L'\\' + each->name, level + 1) : Node{};
            each.reset();
            node.bytes += below.bytes;
            node.shared += below.shared;
            node.files += below.files;
            node.folders += below.folders + 1;
            node.denied += below.denied;
            node.links += below.links;
            node.newest = std::max(node.newest, below.newest);
            if (level < options_.levels || below.bytes >= options_.least || below.closed) {
                node.in.push_back(std::move(below));
            } else {
                node.untold += 1;
            }
        }
        return node;
    }

    const Options& options_;
    std::wstring base_;
    std::vector<std::wstring> closed_;
    Seen seen_;
    std::mutex mutex_;
    std::condition_variable more_;
    std::vector<Folder*> waiting_;
    std::size_t reading_ = 0;
};

void sizes(const Node& node, int level, int levels, std::vector<std::uint64_t>& deep, std::size_t& told) {
    told += 1;
    if (level > levels && !node.closed) {
        deep.push_back(node.bytes);
    }
    for (const auto& each : node.in) {
        sizes(each, level + 1, levels, deep, told);
    }
}

void drop_below(Node& node, int level, int levels, std::uint64_t least) {
    if (level >= levels) {
        const auto before = node.in.size();
        std::erase_if(node.in, [&](const Node& each) { return each.bytes < least && !each.closed; });
        node.untold += before - node.in.size();
    }
    for (auto& each : node.in) {
        drop_below(each, level + 1, levels, least);
    }
}

json told(Node& node) {
    json out = {{"n", utf8(node.name)}, {"b", node.bytes}, {"f", node.files}};
    const auto add = [&](const char* name, std::uint64_t value) {
        if (value != 0) {
            out[name] = value;
        }
    };
    add("o", node.own);
    add("s", node.shared);
    add("d", node.folders);
    add("x", node.denied);
    add("l", node.links);
    add("m", node.untold);
    if (node.newest > 0) {
        out["t"] = node.newest;
    }
    if (node.closed) {
        out["c"] = 1;
    }
    if (!node.in.empty()) {
        std::sort(node.in.begin(), node.in.end(), [](const Node& left, const Node& right) { return left.bytes != right.bytes ? left.bytes > right.bytes : left.name < right.name; });
        json& in = out["k"] = json::array();
        for (auto& each : node.in) {
            in.push_back(told(each));
        }
    }
    return out;
}

// The number of the disk a drive lies on; -1 without one.
int disk_of(wchar_t letter) {
    const std::wstring path = std::wstring(L"\\\\.\\") + letter + L':';
    const HANDLE handle = CreateFileW(path.c_str(), 0, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, 0, nullptr);
    if (handle == INVALID_HANDLE_VALUE) {
        return -1;
    }
    STORAGE_DEVICE_NUMBER number{};
    DWORD length = 0;
    const bool found = DeviceIoControl(handle, IOCTL_STORAGE_GET_DEVICE_NUMBER, nullptr, 0, &number, sizeof number, &length, nullptr) != 0;
    CloseHandle(handle);
    return found && number.DeviceType == FILE_DEVICE_DISK ? static_cast<int>(number.DeviceNumber) : -1;
}

}  // namespace

json look(const Options& options) {
    const ULONGLONG begun = GetTickCount64();
    Walk walk(options);
    Node tree = walk.run();
    std::vector<std::uint64_t> deep;
    std::size_t count = 0;
    sizes(tree, 0, options.levels, deep, count);
    std::uint64_t least = options.least;
    if (count > options.most && !deep.empty()) {
        // As many of the deep ones as there is room for, the largest.
        const std::size_t shallow = count - deep.size();
        const std::size_t room = options.most > shallow ? options.most - shallow : 0;
        std::sort(deep.begin(), deep.end(), std::greater<>());
        least = room == 0 ? deep.front() + 1 : deep[std::min(room, deep.size() - 1)] + 1;
        drop_below(tree, 0, options.levels, least);
    }
    json out = {{"root", utf8(options.root.wstring())}, {"at", to_rfc3339(std::chrono::system_clock::now())}, {"least", least}, {"denied", walk.denied}, {"tree", told(tree)}};
    ULARGE_INTEGER free{}, total{};
    if (GetDiskFreeSpaceExW(long_path(options.root).c_str(), nullptr, &total, &free)) {
        out["total"] = total.QuadPart;
        out["free"] = free.QuadPart;
    }
    out["ms"] = GetTickCount64() - begun;
    return out;
}

json drives() {
    json out = json::array();
    const DWORD all = GetLogicalDrives();
    for (int index = 0; index < 26; ++index) {
        if ((all & (1u << index)) == 0) {
            continue;
        }
        const wchar_t letter = static_cast<wchar_t>(L'A' + index);
        const std::wstring root = std::wstring(1, letter) + L":\\";
        if (GetDriveTypeW(root.c_str()) != DRIVE_FIXED) {
            continue;
        }
        const int disk = disk_of(letter);
        ULARGE_INTEGER free{}, total{};
        if (disk < 0 || !GetDiskFreeSpaceExW(root.c_str(), nullptr, &total, &free)) {
            continue;
        }
        wchar_t label[MAX_PATH + 1] = {};
        GetVolumeInformationW(root.c_str(), label, MAX_PATH, nullptr, nullptr, nullptr, nullptr, 0);
        out.push_back({{"drive", utf8(root.substr(0, 2))}, {"disk", disk}, {"total", total.QuadPart}, {"free", free.QuadPart}, {"label", utf8(label)}});
    }
    return out;
}

int main(int argc, wchar_t** argv) {
    // It yields to everything else that runs.
    SetPriorityClass(GetCurrentProcess(), BELOW_NORMAL_PRIORITY_CLASS);
    SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOOPENFILEERRORBOX);
    Options options;
    bool list = false;
    for (int index = 2; index < argc; ++index) {
        const std::wstring_view name = argv[index];
        if (name == L"--drives") {
            list = true;
            continue;
        }
        if (index + 1 >= argc) {
            throw std::runtime_error("missing value for " + utf8(name));
        }
        const std::wstring value = argv[++index];
        if (name == L"--root") {
            options.root = value;
        } else if (name == L"--closed") {
            options.closed.emplace_back(value);
        } else if (name == L"--levels") {
            options.levels = std::stoi(value);
        } else if (name == L"--least") {
            options.least = std::stoull(value);
        } else if (name == L"--readers") {
            options.readers = static_cast<unsigned>(std::stoul(value));
        } else if (name == L"--most") {
            options.most = std::stoull(value);
        } else {
            throw std::runtime_error("unknown option " + utf8(name));
        }
    }
    if (!list && options.root.empty()) {
        throw std::runtime_error("survey takes --drives or --root");
    }
    const std::string text = (list ? drives() : look(options)).dump(-1, ' ', false, json::error_handler_t::replace);
    std::fwrite(text.data(), 1, text.size(), stdout);
    std::fputc('\n', stdout);
    return 0;
}

}  // namespace acm::survey
