#include "programs.hpp"

#include "processes.hpp"

#include <algorithm>
#include <bit>
#include <cctype>
#include <cstdio>
#include <format>
#include <map>
#include <set>
#include <sstream>
#include <unordered_map>
#include <utility>

#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>

#include <iphlpapi.h>

#include <dxgi.h>
#include <pdh.h>
#include <pdhmsg.h>
#include <winternl.h>

#pragma comment(lib, "pdh.lib")
#pragma comment(lib, "dxgi.lib")
#pragma comment(lib, "ntdll.lib")
#pragma comment(lib, "iphlpapi.lib")

namespace acm::programs {

namespace {

std::string utf8(std::wstring_view text) {
    if (text.empty()) {
        return {};
    }
    const int length = WideCharToMultiByte(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), nullptr, 0, nullptr, nullptr);
    std::string out(static_cast<std::size_t>(length), '\0');
    WideCharToMultiByte(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), out.data(), length, nullptr, nullptr);
    return out;
}

std::string lower(std::string text) {
    std::transform(text.begin(), text.end(), text.begin(), [](unsigned char letter) { return static_cast<char>(std::tolower(letter)); });
    return text;
}

std::int64_t unix_ms(std::int64_t filetime) { return filetime / 10'000 - 11'644'473'600'000; }

// The graphics card, from the counters Windows keeps for each process.
class Graphics {
public:
    Graphics() {
        if (PdhOpenQueryW(nullptr, 0, &query_) != ERROR_SUCCESS) {
            query_ = nullptr;
            return;
        }
        known_ = PdhAddEnglishCounterW(query_, L"\\GPU Engine(*)\\Utilization Percentage", 0, &engines_) == ERROR_SUCCESS;
        PdhAddEnglishCounterW(query_, L"\\GPU Process Memory(*)\\Dedicated Usage", 0, &memory_);
    }
    ~Graphics() {
        if (query_ != nullptr) {
            PdhCloseQuery(query_);
        }
    }
    Graphics(const Graphics&) = delete;
    Graphics& operator=(const Graphics&) = delete;

    // What is told is what was used between this and collect().
    void begin() {
        measured = false;
        percent = 0;
        used.clear();
        memory.clear();
        if (known_) {
            PdhCollectQueryData(query_);
        }
    }
    void collect() {
        if (!known_ || PdhCollectQueryData(query_) != ERROR_SUCCESS) {
            return;
        }
        // A program counts with the part of the card it uses most, as in the Task Manager.
        std::map<std::string, double> by_engine;
        std::map<std::pair<std::int64_t, std::string>, double> by_part;
        std::map<std::string, int> cards;
        read(engines_, [&](const std::string& name, double value) {
            const auto pid = pid_in(name);
            const auto type = name.find("engtype_");
            if (pid == 0 || type == std::string::npos || value <= 0) {
                return;
            }
            const auto luid = name.find("luid_");
            by_engine[name.substr(luid == std::string::npos ? 0 : luid)] += value;
            // Each card by itself: two that are half at work are not one at its limit.
            const auto engine = name.find("_eng_", luid == std::string::npos ? 0 : luid);
            const std::string card = luid == std::string::npos || engine == std::string::npos ? "" : name.substr(luid, engine - luid);
            const int number = cards.try_emplace(card, static_cast<int>(cards.size())).first->second;
            by_part[{pid, std::to_string(number) + ":" + name.substr(type + 8)}] += value;
        });
        for (const auto& [engine, value] : by_engine) {
            percent = std::max(percent, value);
        }
        for (const auto& [part, value] : by_part) {
            if (auto& most = used[part.first]; value > most.first) {
                most = {std::min(100.0, value), part.second};
            }
        }
        read(memory_, [&](const std::string& name, double value) {
            if (const auto pid = pid_in(name); pid != 0) {
                memory[pid] += static_cast<std::uint64_t>(value);
            }
        });
        percent = std::min(100.0, percent);
        measured = true;
    }

    bool measured = false;
    double percent = 0;
    std::unordered_map<std::int64_t, std::pair<double, std::string>> used;  // how much, of which part
    std::unordered_map<std::int64_t, std::uint64_t> memory;

private:
    static std::int64_t pid_in(const std::string& name) {
        return name.starts_with("pid_") ? std::atoll(name.c_str() + 4) : 0;
    }
    template <typename Take>
    static void read(PDH_HCOUNTER counter, Take&& take) {
        DWORD size = 0;
        DWORD count = 0;
        if (counter == nullptr || PdhGetFormattedCounterArrayW(counter, PDH_FMT_DOUBLE | PDH_FMT_NOCAP100, &size, &count, nullptr) != static_cast<PDH_STATUS>(PDH_MORE_DATA)) {
            return;
        }
        std::vector<std::byte> buffer(size);
        auto* items = reinterpret_cast<PDH_FMT_COUNTERVALUE_ITEM_W*>(buffer.data());
        if (PdhGetFormattedCounterArrayW(counter, PDH_FMT_DOUBLE | PDH_FMT_NOCAP100, &size, &count, items) != ERROR_SUCCESS) {
            return;
        }
        for (DWORD index = 0; index < count; ++index) {
            if (items[index].FmtValue.CStatus == PDH_CSTATUS_VALID_DATA || items[index].FmtValue.CStatus == PDH_CSTATUS_NEW_DATA) {
                take(lower(utf8(items[index].szName)), items[index].FmtValue.doubleValue);
            }
        }
    }
    PDH_HQUERY query_ = nullptr;
    PDH_HCOUNTER engines_ = nullptr;
    PDH_HCOUNTER memory_ = nullptr;
    bool known_ = false;
};

// Who waits for others to call, and where; who can be reached without a connection; whether all of it could be read.
struct Waiting {
    std::unordered_map<std::int64_t, std::set<int>> ports;
    std::set<std::int64_t> datagrams;
    bool known = true;
};
Waiting listeners() {
    Waiting waiting;
    auto& found = waiting.ports;
    const auto take = [&](ULONG family, auto* shape) {
        using Table = std::remove_pointer_t<decltype(shape)>;
        DWORD size = 0;
        GetExtendedTcpTable(nullptr, &size, FALSE, family, TCP_TABLE_OWNER_PID_LISTENER, 0);
        for (int round = 0; round < 4; ++round) {
            std::vector<std::byte> buffer(size + 4096);
            size = static_cast<DWORD>(buffer.size());
            if (GetExtendedTcpTable(buffer.data(), &size, FALSE, family, TCP_TABLE_OWNER_PID_LISTENER, 0) != NO_ERROR) {
                continue;
            }
            const auto& table = *reinterpret_cast<const Table*>(buffer.data());
            for (DWORD index = 0; index < table.dwNumEntries; ++index) {
                found[table.table[index].dwOwningPid].insert(_byteswap_ushort(static_cast<unsigned short>(table.table[index].dwLocalPort)));
            }
            return;
        }
        waiting.known = false;
    };
    const auto take_datagrams = [&](ULONG family, auto* shape) {
        using Table = std::remove_pointer_t<decltype(shape)>;
        DWORD size = 0;
        GetExtendedUdpTable(nullptr, &size, FALSE, family, UDP_TABLE_OWNER_PID, 0);
        for (int round = 0; round < 4; ++round) {
            std::vector<std::byte> buffer(size + 4096);
            size = static_cast<DWORD>(buffer.size());
            if (GetExtendedUdpTable(buffer.data(), &size, FALSE, family, UDP_TABLE_OWNER_PID, 0) != NO_ERROR) {
                continue;
            }
            const auto& table = *reinterpret_cast<const Table*>(buffer.data());
            for (DWORD index = 0; index < table.dwNumEntries; ++index) {
                waiting.datagrams.insert(table.table[index].dwOwningPid);
            }
            return;
        }
        waiting.known = false;
    };
    take(AF_INET, static_cast<MIB_TCPTABLE_OWNER_PID*>(nullptr));
    take(AF_INET6, static_cast<MIB_TCP6TABLE_OWNER_PID*>(nullptr));
    take_datagrams(AF_INET, static_cast<MIB_UDPTABLE_OWNER_PID*>(nullptr));
    take_datagrams(AF_INET6, static_cast<MIB_UDP6TABLE_OWNER_PID*>(nullptr));
    return waiting;
}

BOOL CALLBACK with_window(HWND window, LPARAM into) {
    DWORD pid = 0;
    RECT at{};
    if (IsWindowVisible(window) != 0 && GetWindow(window, GW_OWNER) == nullptr && GetWindowRect(window, &at) != 0 && at.right - at.left > 60 && at.bottom - at.top > 60) {
        GetWindowThreadProcessId(window, &pid);
        reinterpret_cast<std::set<std::int64_t>*>(into)->insert(pid);
    }
    return TRUE;
}

// The memory of the largest graphics card; 0 without one.
std::uint64_t card_memory() {
    IDXGIFactory1* factory = nullptr;
    if (FAILED(CreateDXGIFactory1(__uuidof(IDXGIFactory1), reinterpret_cast<void**>(&factory)))) {
        return 0;
    }
    std::uint64_t most = 0;
    IDXGIAdapter1* adapter = nullptr;
    for (UINT index = 0; factory->EnumAdapters1(index, &adapter) == S_OK; ++index) {
        DXGI_ADAPTER_DESC1 about{};
        if (SUCCEEDED(adapter->GetDesc1(&about)) && (about.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) == 0) {
            most = std::max<std::uint64_t>(most, about.DedicatedVideoMemory);
        }
        adapter->Release();
    }
    factory->Release();
    return most;
}

double rounded(double value) { return static_cast<double>(static_cast<std::int64_t>(value * 10 + 0.5)) / 10; }

// A program with everything it started, each older than what it started; the first is the program.
// What belongs to a conversation of its own below it (an application of an AI, and all that one
// started) is not part of it: `others` are those.
std::vector<Measured> tree_of(const Everything& all, const Target& target, std::vector<Measured>& others) {
    const auto found = all.find(target.pid);
    if (found == all.end() || unix_ms(found->second.created) != target.start) {
        fail("NOT_THERE", "this program is not running any more");
    }
    std::vector<Measured> tree{found->second};
    for (std::size_t at = 0; at < tree.size() && tree.size() < 2000; ++at) {
        for (const auto& [pid, one] : all) {
            if (one.parent == tree[at].pid && one.created >= tree[at].created && one.pid != tree[at].pid &&
                std::none_of(tree.begin(), tree.end(), [&](const Measured& had) { return had.pid == one.pid; })) {
                const ProcessRecord record = known_process(one);
                const bool own = classify_process(record.program.empty() ? one.name : record.program, record.path, record.arguments).app.empty();
                (own ? tree : others).push_back(one);
            }
        }
    }
    return tree;
}

// Why an order may not reach a process, or empty.
std::string kept(const Everything& all, const Measured& one, const std::vector<std::int64_t>& spare) {
    static const std::set<std::string> windows = {"explorer.exe", "dwm.exe", "csrss.exe", "winlogon.exe", "wininit.exe", "services.exe", "lsass.exe", "svchost.exe",
                                                  "smss.exe", "sihost.exe", "ctfmon.exe", "fontdrvhost.exe", "runtimebroker.exe", "searchhost.exe", "taskmgr.exe"};
    if (one.session == 0 || windows.contains(lower(one.name))) {
        return "it belongs to Windows";
    }
    // This service, and whatever runs this very look.
    std::set<std::int64_t> own(spare.begin(), spare.end());
    for (auto at = all.find(static_cast<std::int64_t>(GetCurrentProcessId())); at != all.end();) {
        own.insert(at->first);
        const Measured* above = parent_of(all, at->second);
        at = above == nullptr || lower(above->name) == "explorer.exe" ? all.end() : all.find(above->pid);
    }
    return own.contains(one.pid) ? "it is this service, or runs it" : "";
}

// The process that was meant, held so that its number cannot be given to another: null when it is gone.
HANDLE held(const Measured& one, DWORD rights) {
    const HANDLE process = OpenProcess(rights | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, static_cast<DWORD>(one.pid));
    if (process == nullptr) {
        return nullptr;
    }
    FILETIME created{}, ended{}, kernel{}, user{};
    const bool same = GetProcessTimes(process, &created, &ended, &kernel, &user) != 0 &&
                      ((static_cast<std::int64_t>(created.dwHighDateTime) << 32) | created.dwLowDateTime) == one.created;
    BOOL critical = FALSE;
    if (!same || (IsProcessCritical(process, &critical) != 0 && critical != FALSE)) {
        CloseHandle(process);
        return nullptr;
    }
    return process;
}

// Asks the windows of a program to close, as a click on their cross does.
BOOL CALLBACK ask_to_close(HWND window, LPARAM wanted) {
    DWORD pid = 0;
    GetWindowThreadProcessId(window, &pid);
    auto& asked = *reinterpret_cast<std::pair<DWORD, int>*>(wanted);
    if (pid == asked.first && IsWindowVisible(window) != 0) {
        PostMessageW(window, WM_CLOSE, 0, 0);
        asked.second += 1;
    }
    return TRUE;
}

}  // namespace

std::string does(std::string_view program, const std::vector<std::string>& arguments) {
    // Only what runs a script has one. What another program is given (a name and a password, for one) is not looked at.
    static const std::vector<std::string> runners = {"python", "pythonw", "py", "node", "deno", "bun", "bash", "sh", "powershell", "pwsh", "rscript", "rterm", "julia", "ruby", "perl", "java", "octave", "matlab"};
    std::string name = lower(std::string(program));
    if (name.ends_with(".exe")) {
        name.resize(name.size() - 4);
    }
    // python3.12 is python.
    while (!name.empty() && (std::isdigit(static_cast<unsigned char>(name.back())) != 0 || name.back() == '.')) {
        name.pop_back();
    }
    if (std::find(runners.begin(), runners.end(), name) == runners.end()) {
        return "";
    }
    static const std::set<std::string> scripts = {".py", ".pyw", ".mjs", ".js", ".cjs", ".ts", ".sh", ".ps1", ".bat", ".cmd", ".r", ".jl", ".ipynb", ".exe", ".jar", ".m", ".pl", ".rb"};
    for (std::size_t index = 0; index < arguments.size() && index < 12; ++index) {
        const std::string& word = arguments[index];
        if (word == "-m" && index + 1 < arguments.size()) {
            const std::string& module = arguments[index + 1];
            const bool plain = module.size() <= 60 && std::all_of(module.begin(), module.end(), [](unsigned char letter) { return std::isalnum(letter) != 0 || letter == '.' || letter == '_' || letter == '-'; });
            return plain ? "-m " + module : "-m";
        }
        // Text that is run, or a command for a shell: what it says is nobody's business here.
        if (word == "-c" || word == "-e" || word == "--eval" || word == "-Command" || word == "-EncodedCommand" || word == "/c") {
            return "";
        }
        if (word.empty() || word.front() == '-' || word.size() > 400 || word.find('\n') != std::string::npos) {
            continue;
        }
        const auto slash = word.find_last_of("\\/");
        const std::string name = slash == std::string::npos ? word : word.substr(slash + 1);
        const auto dot = name.find_last_of('.');
        if (dot != std::string::npos && name.size() <= 120 && scripts.contains(lower(name.substr(dot)))) {
            return name;
        }
    }
    return "";
}

namespace {

// Opening the counters of the graphics card takes longer than all the rest of a look: who looks
// again and again keeps them open.
json look(int ms, Graphics& graphics) {
    const ULONGLONG begun = GetTickCount64();
    graphics.begin();
    LARGE_INTEGER frequency{}, from{}, to{};
    QueryPerformanceFrequency(&frequency);
    FILETIME idle[2]{}, kernel[2]{}, user[2]{};
    QueryPerformanceCounter(&from);
    GetSystemTimes(&idle[0], &kernel[0], &user[0]);
    const Everything before = everything();
    Sleep(static_cast<DWORD>(std::clamp(ms, 100, 10'000)));
    QueryPerformanceCounter(&to);
    GetSystemTimes(&idle[1], &kernel[1], &user[1]);
    const Everything now = everything();
    forget_gone_processes(now);
    graphics.collect();
    SYSTEM_INFO system{};
    GetSystemInfo(&system);
    const double seconds = static_cast<double>(to.QuadPart - from.QuadPart) / static_cast<double>(frequency.QuadPart);
    const double ticks_all = seconds * 1e7 * std::max<DWORD>(1, system.dwNumberOfProcessors);
    const auto count = [](const FILETIME& time) { return (static_cast<std::uint64_t>(time.dwHighDateTime) << 32) | time.dwLowDateTime; };
    // The kernel's time holds the idle time as well.
    const double all_time = static_cast<double>(count(kernel[1]) - count(kernel[0]) + count(user[1]) - count(user[0]));
    const double busy = all_time <= 0 ? 0 : 100.0 * (1.0 - static_cast<double>(count(idle[1]) - count(idle[0])) / all_time);

    // Whose each is: what the programs above it are, and the mark a conversation leaves on all it starts.
    struct Known {
        ProcessRecord record;
        ProcessKind kind;
    };
    std::unordered_map<std::int64_t, Known> known;
    const auto of = [&](const Measured& one) -> const Known& {
        if (const auto found = known.find(one.pid); found != known.end()) {
            return found->second;
        }
        Known fresh;
        if (one.session != 0) {
            fresh.record = known_process(one);
            if (fresh.record.program.empty()) {
                fresh.record.program = one.name;
            }
            fresh.kind = classify_process(fresh.record.program, fresh.record.path, fresh.record.arguments);
        }
        return known.emplace(one.pid, std::move(fresh)).first->second;
    };
    const auto listening = listeners();
    std::set<std::int64_t> windowed;
    EnumWindows(with_window, reinterpret_cast<LPARAM>(&windowed));
    json list = json::array();
    const auto share = [&](const Measured& one) {
        const auto earlier = before.find(one.pid);
        const bool same = earlier != before.end() && earlier->second.created == one.created;
        return same && one.ticks >= earlier->second.ticks ? 100.0 * static_cast<double>(one.ticks - earlier->second.ticks) / ticks_all : 0.0;
    };
    // What the service that asks takes itself: it, all it started, and what the applications keep running for it.
    struct Sum {
        int processes = 0;
        double cpu = 0;
        std::uint64_t memory = 0;
    };
    Sum service, bridges;
    const auto self = now.find(static_cast<std::int64_t>(GetCurrentProcessId()));
    const Measured* asking = self == now.end() ? nullptr : parent_of(now, self->second);
    std::string folder;
    const auto plain = [](std::string path) {
        std::ranges::replace(path, '\\', '/');
        return lower(std::move(path));
    };
    if (asking != nullptr) {
        for (const std::string& word : of(*asking).record.arguments) {
            if (const std::string path = plain(word); path.ends_with("/server.mjs")) {
                folder = path.substr(0, path.size() - std::string_view("server.mjs").size());
            }
        }
    }
    const auto take = [&](const Measured& one) {
        if (asking == nullptr) {
            return;
        }
        const Measured* up = &one;
        for (int level = 0; up != nullptr && up->pid != asking->pid && level < 8; ++level) {
            up = parent_of(now, *up);
        }
        Sum* sum = up != nullptr && up->pid == asking->pid ? &service : nullptr;
        if (sum == nullptr && !folder.empty() && lower(one.name) == "node.exe") {
            const auto& words = of(one).record.arguments;
            if (std::ranges::any_of(words, [&](const std::string& word) { return word.size() < 600 && plain(word).starts_with(folder); })) {
                sum = &bridges;
            }
        }
        if (sum != nullptr) {
            sum->processes += 1;
            sum->cpu += share(one);
            sum->memory += one.memory;
        }
    };
    for (const auto& [pid, one] : now) {
        take(one);
        if (pid == static_cast<std::int64_t>(GetCurrentProcessId())) {
            continue;
        }
        const double cpu = share(one);
        const auto card = graphics.used.find(pid);
        const double gpu = card == graphics.used.end() ? 0 : card->second.first;
        const auto held_there = graphics.memory.find(pid);
        const std::uint64_t gpu_memory = held_there == graphics.memory.end() ? 0 : held_there->second;
        json ai = nullptr;
        if (one.session != 0) {
            const Known& own = of(one);
            const auto mark = [](const ProcessRecord& record) -> std::pair<std::string, std::string> {
                if (const auto found = record.marks.find("CLAUDE_CODE_SESSION_ID"); found != record.marks.end() && !found->second.empty()) {
                    return {"claude", found->second};
                }
                if (const auto found = record.marks.find("GROK_SESSION_ID"); found != record.marks.end() && !found->second.empty()) {
                    return {"grok-build", found->second};
                }
                return {};
            };
            if (!own.kind.app.empty()) {
                ai = {{"app", own.kind.app}, {"role", own.kind.role}, {"session", own.kind.client_session}, {"pid", pid}, {"self", true}};
            } else {
                int depth = 0;
                for (const Measured* above = parent_of(now, one); above != nullptr && depth < 12; above = parent_of(now, *above), depth += 1) {
                    if (const Known& up = of(*above); !up.kind.app.empty()) {
                        ai = {{"app", up.kind.app}, {"role", up.kind.role}, {"session", up.kind.client_session}, {"pid", above->pid}, {"self", false}};
                        break;
                    }
                }
                if (const auto [app, session] = mark(own.record); !session.empty()) {
                    if (ai.is_null()) {
                        ai = {{"app", app}, {"role", "gone"}, {"pid", 0}, {"self", false}};
                    }
                    ai["session"] = session;
                }
            }
        }
        if (ai.is_null() && cpu < 1 && gpu < 1 && one.memory < 700ull * 1024 * 1024 && gpu_memory < 300ull * 1024 * 1024) {
            continue;
        }
        const Measured* above = parent_of(now, one);
        json told = {{"pid", pid},
                     {"start", unix_ms(one.created)},
                     {"parent", above == nullptr ? 0 : above->pid},
                     {"name", one.name},
                     {"cpu", rounded(cpu)},
                     {"cpu_ms", one.ticks / 10'000},
                     {"memory", one.memory},
                     {"moved", one.io},
                     {"gpu", rounded(gpu)},
                     {"gpu_memory", gpu_memory}};
        if (one.priority < 8) {
            told["low"] = true;
        }
        if (windowed.contains(pid)) {
            told["window"] = true;
        }
        if (gpu > 0) {
            told["gpu_on"] = card->second.second;
        }
        if (const auto ports = listening.ports.find(pid); ports != listening.ports.end() && !ai.is_null()) {
            told["listens"] = ports->second;
        }
        if (!ai.is_null() && listening.datagrams.contains(pid)) {
            told["datagrams"] = true;
        }
        if (one.session == 0) {
            told["service"] = true;
        } else if (const Known& own = of(one); own.record.readable) {
            if (const std::string what = does(own.record.program.empty() ? one.name : own.record.program, own.record.arguments); !what.empty() && own.kind.app.empty()) {
                told["does"] = what;
            }
            if (const auto place = own.record.marks.find("AGORA_PLACE"); place != own.record.marks.end() && place->second.starts_with("plc_") && place->second.size() <= 40) {
                told["place"] = place->second;
            }
            if (own.record.cwd && !ai.is_null()) {
                told["cwd"] = *own.record.cwd;
            }
        }
        if (!ai.is_null()) {
            told["ai"] = std::move(ai);
        }
        list.push_back(std::move(told));
    }
    std::sort(list.begin(), list.end(), [](const json& left, const json& right) { return left.at("pid").get<std::int64_t>() < right.at("pid").get<std::int64_t>(); });
    MEMORYSTATUSEX memory{};
    memory.dwLength = sizeof memory;
    GlobalMemoryStatusEx(&memory);
    json card = nullptr;
    if (graphics.measured) {
        std::uint64_t used = 0;
        for (const auto& [pid, bytes] : graphics.memory) {
            used += bytes;
        }
        card = {{"percent", rounded(graphics.percent)}, {"used", used}, {"total", card_memory()}};
    }
    return {{"at", to_rfc3339(std::chrono::system_clock::now())},
            {"cores", system.dwNumberOfProcessors},
            {"cpu", rounded(std::clamp(busy, 0.0, 100.0))},
            // What all programs together may still ask for, the paging file included: without it programs fail.
            {"memory", {{"total", memory.ullTotalPhys}, {"free", memory.ullAvailPhys}, {"promised_total", memory.ullTotalPageFile}, {"promised_free", memory.ullAvailPageFile}}},
            {"gpu", std::move(card)},
            {"ports_known", listening.known},
            {"own", {{"service", {{"processes", service.processes}, {"cpu", rounded(service.cpu)}, {"memory", service.memory}}},
                     {"bridges", {{"processes", bridges.processes}, {"cpu", rounded(bridges.cpu)}, {"memory", bridges.memory}}}}},
            {"programs", std::move(list)},
            {"ms", GetTickCount64() - begun}};
}

void answer_with(const json& answer) {
    const std::string text = answer.dump(-1, ' ', false, json::error_handler_t::replace);
    std::fwrite(text.data(), 1, text.size(), stdout);
    std::fputc('\n', stdout);
    std::fflush(stdout);
}

template <typename Work>
json told(Work&& work) {
    try {
        return work();
    } catch (const ControlError& error) {
        return {{"error", {{"code", error.code()}, {"message", error.what()}}}};
    }
}

// One look for each line that comes in, until whoever asks is gone.
// Below everything the operator works with: one that is lower already stays there.
bool lower_priority(HANDLE process) {
    const DWORD now = GetPriorityClass(process);
    return now == 0 || now == IDLE_PRIORITY_CLASS || now == BELOW_NORMAL_PRIORITY_CLASS ? now != 0
                                                                                        : SetPriorityClass(process, BELOW_NORMAL_PRIORITY_CLASS) != 0;
}

// The first `share` percent of the processors, the same for all that give way: together they take no more.
// A program that chose its processors itself keeps them, and none gets more than it had. False when it could not be done.
bool keep_within(HANDLE process, int share) {
    DWORD_PTR own = 0, system = 0;
    if (GetProcessAffinityMask(process, &own, &system) == 0 || own == 0 || system == 0) {
        return false;
    }
    const auto first = [&](int count) {
        DWORD_PTR mask = 0;
        for (DWORD_PTR bit = 1; bit != 0 && count > 0; bit <<= 1) {
            if ((system & bit) != 0) {
                mask |= bit;
                count -= 1;
            }
        }
        return mask;
    };
    const int all = std::popcount(static_cast<std::uint64_t>(system));
    const DWORD_PTR wanted = first(std::max(1, all * std::clamp(share, 1, 100) / 100));
    if ((own & ~wanted) == 0 || own != first(std::popcount(static_cast<std::uint64_t>(own)))) {
        return true;
    }
    return SetProcessAffinityMask(process, wanted) != 0;
}

// What the sessions' programs do on a computer that is busy: they go behind what the operator works with,
// and leave some processors free. What they start from then on does the same by itself.
json give_way(const std::vector<Target>& targets, int share, const std::vector<std::int64_t>& spare) {
    const Everything all = everything();
    json done = json::array();
    for (const Target& target : targets) {
        const auto root = all.find(target.pid);
        if (root == all.end() || unix_ms(root->second.created) != target.start) {
            continue;
        }
        std::vector<Measured> others;
        int reached = 0;
        int missed = 0;
        for (const auto& one : tree_of(all, target, others)) {
            if (!kept(all, one, spare).empty()) {
                continue;
            }
            if (const HANDLE process = held(one, PROCESS_SET_INFORMATION); process != nullptr) {
                const bool behind = lower_priority(process);
                const bool within = keep_within(process, share);
                (behind && within ? reached : missed) += 1;
                CloseHandle(process);
            } else {
                missed += 1;
            }
        }
        done.push_back({{"id", std::format("{}:{}", target.pid, target.start)}, {"done", reached}, {"missed", missed}});
    }
    return {{"gave_way", done}};
}

// A line for each look; `way <percent> pid ... pid:start ...` lets the latter give way, and never one of the former.
int stay(int ms) {
    Graphics graphics;
    std::string line;
    for (int letter = std::getchar(); letter != EOF; letter = std::getchar()) {
        if (letter != '\n') {
            if (line.size() < 20'000) {
                line += static_cast<char>(letter);
            }
            continue;
        }
        std::istringstream words(std::exchange(line, {}));
        std::string what;
        words >> what;
        answer_with(told([&] {
            if (what != "way") {
                return look(ms, graphics);
            }
            int share = 100;
            words >> share;
            std::vector<Target> targets;
            std::vector<std::int64_t> spare;
            for (Target one; words >> one.pid;) {
                if (words.peek() != ':') {
                    spare.push_back(one.pid);
                } else if (words.get(); words >> one.start) {
                    targets.push_back(one);
                }
            }
            return give_way(targets, share, spare);
        }));
    }
    return 0;
}

}  // namespace

json look(int ms) {
    Graphics graphics;
    return look(ms, graphics);
}

json end(const Target& target, const std::vector<std::int64_t>& spare, bool gentle, const std::vector<Target>& only) {
    const Everything all = everything();
    std::vector<Measured> others;
    const auto tree = tree_of(all, target, others);
    if (const std::string why = kept(all, tree.front(), spare); !why.empty()) {
        fail("NOT_ALLOWED", why);
    }
    // Nobody is asked about it: then only what was looked at goes, and the console of one of them with it.
    const auto looked_at = [&](const Measured& one) { return std::ranges::any_of(only, [&](const Target& each) { return each.pid == one.pid && each.start == unix_ms(one.created); }); };
    for (const auto& one : tree) {
        const bool seen = looked_at(one);
        std::string name = one.name;
        std::ranges::transform(name, name.begin(), [](unsigned char letter) { return static_cast<char>(std::tolower(letter)); });
        const bool console = (name == "conhost.exe" || name == "openconsole.exe") &&
                             std::ranges::any_of(tree, [&](const Measured& each) { return each.pid == one.parent && looked_at(each); }) &&
                             std::ranges::none_of(tree, [&](const Measured& each) { return each.parent == one.pid; });
        if (!only.empty() && !seen && !console) {
            fail("NOT_ALLOWED", "it started " + one.name + ", which was not looked at");
        }
    }
    json left = json::array();
    for (const auto& one : others) {
        left.push_back({{"pid", one.pid}, {"why", "a conversation of its own runs in " + one.name + ": it stays"}});
    }
    int done = 0;
    if (gentle) {
        // The one that was named and no other, held so that it stays the one that is asked.
        const HANDLE process = held(tree.front(), SYNCHRONIZE);
        std::pair<DWORD, int> asked{static_cast<DWORD>(target.pid), 0};
        if (process != nullptr) {
            EnumWindows(ask_to_close, reinterpret_cast<LPARAM>(&asked));
            CloseHandle(process);
        }
        if (asked.second == 0) {
            fail("NO_WINDOW", "it has no window that could be asked to close");
        }
        return {{"asked", asked.second}, {"left", left}};
    }
    // From the top: what starts others anew goes before they do.
    std::vector<Measured> closing;
    for (const auto& one : tree) {
        if (const std::string why = kept(all, one, spare); !why.empty()) {
            left.push_back({{"pid", one.pid}, {"why", why}});
            continue;
        }
        const HANDLE process = held(one, PROCESS_TERMINATE | SYNCHRONIZE);
        if (process == nullptr) {
            // Many a one ends by itself once what started it is gone: it is looked for again below.
            closing.push_back(one);
            continue;
        }
        // One that is ending already refuses the order, and ends all the same.
        TerminateProcess(process, 1);
        if (WaitForSingleObject(process, 5000) == WAIT_OBJECT_0) {
            done += 1;
        } else {
            left.push_back({{"pid", one.pid}, {"why", "it did not end"}});
        }
        CloseHandle(process);
    }
    for (int round = 0; !closing.empty() && round < 20; ++round) {
        Sleep(round == 0 ? 0 : 100);
        const Everything still = everything();
        done += static_cast<int>(std::erase_if(closing, [&](const Measured& one) {
            const auto found = still.find(one.pid);
            return found == still.end() || found->second.created != one.created;
        }));
    }
    for (const auto& one : closing) {
        left.push_back({{"pid", one.pid}, {"why", "Windows does not let it be ended from here"}});
    }
    return {{"done", done}, {"left", left}};
}

json ease(const Target& target, const std::vector<std::int64_t>& spare) {
    const Everything all = everything();
    std::vector<Measured> others;
    const auto tree = tree_of(all, target, others);
    json left = json::array();
    int done = 0;
    for (const auto& one : tree) {
        if (const std::string why = kept(all, one, spare); !why.empty()) {
            left.push_back({{"pid", one.pid}, {"why", why}});
            continue;
        }
        if (const HANDLE process = held(one, PROCESS_SET_INFORMATION); process != nullptr) {
            done += lower_priority(process) ? 1 : 0;
            CloseHandle(process);
        }
    }
    return {{"done", done}, {"left", left}};
}

int main(int argc, wchar_t** argv) {
    int ms = 1000;
    bool gentle = false;
    bool staying = false;
    std::string order;
    Target target;
    std::vector<std::int64_t> spare;
    std::vector<Target> only;
    const auto named = [](const std::wstring& value) {
        const auto colon = value.find(L':');
        if (colon == std::wstring::npos) {
            throw std::runtime_error("a program is named pid:start");
        }
        return Target{std::stoll(value.substr(0, colon)), std::stoll(value.substr(colon + 1))};
    };
    for (int index = 2; index < argc; ++index) {
        const std::wstring name = argv[index];
        if (name == L"--gentle") {
            gentle = true;
            continue;
        }
        if (name == L"--stay") {
            staying = true;
            continue;
        }
        if (index + 1 >= argc) {
            throw std::runtime_error("missing value for " + utf8(name));
        }
        const std::wstring value = argv[++index];
        if (name == L"--ms") {
            ms = std::stoi(value);
        } else if (name == L"--spare") {
            spare.push_back(std::stoll(value));
        } else if (name == L"--end" || name == L"--ease") {
            order = name == L"--end" ? "end" : "ease";
            target = named(value);
        } else if (name == L"--only") {
            only.push_back(named(value));
        } else {
            throw std::runtime_error("unknown option " + utf8(name));
        }
    }
    if (staying && order.empty()) {
        return stay(ms);
    }
    answer_with(told([&] { return order == "end" ? end(target, spare, gentle, only) : order == "ease" ? ease(target, spare) : look(ms); }));
    return 0;
}

}  // namespace acm::programs
