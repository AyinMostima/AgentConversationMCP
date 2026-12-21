#include "processes.hpp"

#include <algorithm>
#include <array>
#include <cctype>
#include <initializer_list>
#include <tuple>
#include <unordered_map>

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

#include <shellapi.h>
#include <tlhelp32.h>
#include <winternl.h>
#pragma comment(lib, "ntdll.lib")
#endif

namespace acm {

namespace {

std::string lower(std::string_view text) {
    std::string out(text);
    std::transform(out.begin(), out.end(), out.begin(), [](unsigned char letter) { return static_cast<char>(std::tolower(letter)); });
    return out;
}

// Lower case, with forward slashes: one form for paths from anywhere.
std::string plain_path(std::string_view path) {
    std::string out = lower(path);
    std::replace(out.begin(), out.end(), '\\', '/');
    return out;
}

bool has(const std::vector<std::string>& arguments, std::initializer_list<std::string_view> words) {
    return std::any_of(arguments.begin(), arguments.end(), [&](const std::string& argument) {
        return std::find(words.begin(), words.end(), std::string_view(argument)) != words.end();
    });
}

// The value of an option, written "--name value" or "--name=value".
std::string value_of(const std::vector<std::string>& arguments, std::initializer_list<std::string_view> names) {
    for (std::size_t index = 0; index < arguments.size(); index += 1) {
        for (const auto name : names) {
            const std::string& argument = arguments[index];
            if (argument == name && index + 1 < arguments.size() && !arguments[index + 1].starts_with("-")) {
                return arguments[index + 1];
            }
            if (argument.size() > name.size() + 1 && argument.starts_with(name) && argument[name.size()] == '=') {
                return argument.substr(name.size() + 1);
            }
        }
    }
    return {};
}

// A conversation id as the clients write them: letters, digits and dashes, not a sentence.
bool is_id(std::string_view text) {
    return text.size() >= 8 && text.size() <= 64 &&
           std::all_of(text.begin(), text.end(), [](unsigned char letter) { return std::isalnum(letter) != 0 || letter == '-' || letter == '_'; });
}

std::string id_or_empty(std::string value) {
    return is_id(value) ? value : std::string();
}

// The gateway puts options between resume and the conversation id.
std::string id_after(const std::vector<std::string>& arguments, std::string_view word) {
    auto it = std::find(arguments.begin(), arguments.end(), word);
    while (it != arguments.end() && ++it != arguments.end()) {
        const std::string& arg = *it;
        if (!arg.starts_with("-")) {
            return id_or_empty(arg);
        }
        if (arg == "--last") {
            return {};
        }
        // Options whose value is the next word: "workspace-write" would pass for an id.
        static constexpr std::array<std::string_view, 24> kValued = {
            "-m", "--model", "-c", "--config", "-C", "--cd", "-i", "--image", "-o", "--output-last-message", "-s", "--sandbox",
            "-p", "--profile", "-a", "--ask-for-approval", "--add-dir", "--output-schema", "--color", "--enable", "--disable",
            "--local-provider", "--remote", "--remote-auth-token-env"};
        if (std::ranges::find(kValued, std::string_view(arg)) != kValued.end() && ++it == arguments.end()) {
            return {};
        }
    }
    return {};
}

// A model name, not a path and not a sentence.
std::string model_or_empty(std::string value) {
    const bool plain = !value.empty() && value.size() <= 80 &&
                       std::all_of(value.begin(), value.end(), [](unsigned char letter) { return std::isalnum(letter) != 0 || std::string_view("-_.:[]=,").find(static_cast<char>(letter)) != std::string_view::npos; });
    // "default" and "auto" are an application's own choice, not the name of a model.
    return plain && value != "default" && value != "auto" ? value : std::string();
}

// The desktop applications, by the program that is theirs.
std::string desktop_application(std::string_view program) {
    static const std::pair<std::string_view, std::string_view> known[] = {
        {"chatgpt.exe", "ChatGPT"}, {"antigravity.exe", "Antigravity"}, {"cursor.exe", "Cursor"},
        {"claude.exe", "Claude"},   {"code.exe", "VS Code"},
    };
    for (const auto& [name, title] : known) {
        if (program == name) {
            return std::string(title);
        }
    }
    return {};
}

// Programs somebody types into, or that run what was typed.
std::string terminal_name(std::string_view program) {
    static const std::pair<std::string_view, std::string_view> known[] = {
        {"windowsterminal.exe", "Windows Terminal"}, {"wt.exe", "Windows Terminal"}, {"openconsole.exe", ""},
        {"conhost.exe", ""},     {"powershell.exe", "PowerShell"}, {"pwsh.exe", "PowerShell"},
        {"cmd.exe", "cmd"},      {"bash.exe", "Git Bash"},         {"sh.exe", "sh"},
        {"zsh.exe", "zsh"},      {"mintty.exe", "Git Bash"},       {"wsl.exe", "WSL"},
        {"alacritty.exe", "Alacritty"}, {"wezterm-gui.exe", "WezTerm"},
    };
    for (const auto& [name, title] : known) {
        if (program == name) {
            return title.empty() ? std::string("terminal") : std::string(title);
        }
    }
    return {};
}

}  // namespace

ProcessKind classify_process(std::string_view program, std::string_view path, const std::vector<std::string>& arguments) {
    ProcessKind kind;
    const std::string name = lower(program);
    const std::string where = plain_path(path);

    if (name == "codex.exe" || name == "codex") {
        kind.app = "codex";
        // The desktop application's own servers are not somebody's task.
        if (has(arguments, {"app-server", "exec-server", "--managed-daemon", "--listen"})) {
            kind.role = "backend";
        } else if (has(arguments, {"exec"})) {
            kind.role = "job";
            kind.client_session = id_after(arguments, "resume");
        } else if (has(arguments, {"mcp", "mcp-server", "proto", "login", "logout", "sandbox", "completion"})) {
            kind.role = "helper";
        } else {
            kind.role = "terminal";
            kind.client_session = id_after(arguments, "resume");
        }
        kind.model = model_or_empty(value_of(arguments, {"-m", "--model"}));
        kind.workdir = value_of(arguments, {"-C", "--cd"});
        return kind;
    }
    // Grok Build is one program under two names; "agent" is a name others use too.
    if (name == "grok.exe" || name == "grok" || ((name == "agent.exe" || name == "agent") && where.find("/.grok/") != std::string::npos)) {
        kind.app = "grok-build";
        if (!arguments.empty() && (arguments[0] == "mcp" || arguments[0] == "worker" || arguments[0] == "login" || arguments[0] == "update")) {
            kind.role = arguments[0] == "worker" ? "backend" : "helper";
        } else {
            kind.role = has(arguments, {"--single", "-p", "--prompt-file", "--prompt-json"}) ? "job" : "terminal";
        }
        kind.model = model_or_empty(value_of(arguments, {"-m", "--model"}));
        kind.client_session = id_or_empty(value_of(arguments, {"-r", "--resume"}));
        kind.workdir = value_of(arguments, {"--cwd"});
        return kind;
    }
    if (name == "agy.exe" || name == "agy") {
        kind.app = "antigravity";
        kind.role = has(arguments, {"--print", "-p"}) ? "job" : "terminal";
        kind.model = model_or_empty(value_of(arguments, {"--model"}));
        kind.client_session = id_or_empty(value_of(arguments, {"--conversation"}));
        return kind;
    }
    // Cursor's command line is a script run by the Node it brings along.
    if ((name == "node.exe" || name == "node") && where.find("/cursor-agent/versions/") != std::string::npos) {
        kind.app = "cursor";
        // In print mode the prompt can itself be a command name.
        if (has(arguments, {"-p", "--print"})) {
            kind.role = "job";
        } else if (has(arguments, {"mcp", "worker", "login", "logout", "status", "whoami", "update", "about"})) {
            kind.role = has(arguments, {"worker"}) ? "backend" : "helper";
        } else {
            kind.role = "terminal";
        }
        kind.model = model_or_empty(value_of(arguments, {"--model"}));
        kind.client_session = id_or_empty(value_of(arguments, {"--resume"}));
        kind.workdir = value_of(arguments, {"--workspace"});
        return kind;
    }
    if (name == "claude.exe" || name == "claude") {
        // The desktop application is a program of the same name: its windows and helpers are
        // not conversations. Claude Code itself is kept in a folder of its own.
        const bool helper = std::any_of(arguments.begin(), arguments.end(), [](const std::string& argument) { return argument.starts_with("--type="); });
        if (helper || where.find("claude-code") == std::string::npos) {
            return kind;
        }
        kind.app = "claude";
        if (has(arguments, {"--input-format"})) {
            kind.role = "session";
        } else if (has(arguments, {"-p", "--print"})) {
            kind.role = "job";
        } else if (!arguments.empty() && (arguments[0] == "mcp" || arguments[0] == "update" || arguments[0] == "doctor" || arguments[0] == "install")) {
            kind.role = "helper";
        } else {
            kind.role = "terminal";
        }
        kind.model = model_or_empty(value_of(arguments, {"--model"}));
        kind.client_session = id_or_empty(value_of(arguments, {"--resume", "--session-id", "-r"}));
        return kind;
    }
    return kind;
}

std::string account_home(std::string_view app, const std::map<std::string, std::string>& marks) {
    static const std::pair<std::string_view, std::string_view> homes[] = {
        {"codex", "CODEX_HOME"}, {"claude", "CLAUDE_CONFIG_DIR"}, {"grok-build", "GROK_HOME"}, {"cursor", "CURSOR_CONFIG_DIR"}};
    for (const auto& [name, variable] : homes) {
        if (app == name) {
            const auto set = marks.find(std::string(variable));
            return set == marks.end() ? std::string() : set->second;
        }
    }
    return {};
}

std::string account_pool(std::string_view app, const std::map<std::string, std::string>& marks) {
    // Where each application looks for the folder of its account, and what that folder is
    // called when nobody says otherwise.
    static const std::tuple<std::string_view, std::string_view, std::string_view> homes[] = {
        {"codex", "CODEX_HOME", ".codex"},
        {"claude", "CLAUDE_CONFIG_DIR", ".claude"},
        {"grok-build", "GROK_HOME", ".grok"},
        {"cursor", "CURSOR_CONFIG_DIR", ".cursor"},
    };
    for (const auto& [name, variable, usual] : homes) {
        if (app != name) {
            continue;
        }
        const auto set = marks.find(std::string(variable));
        if (set == marks.end()) {
            return {};
        }
        std::string folder = plain_path(set->second);
        while (!folder.empty() && folder.back() == '/') {
            folder.pop_back();
        }
        const auto slash = folder.find_last_of('/');
        std::string last = slash == std::string::npos ? folder : folder.substr(slash + 1);
        // Pointed at the usual folder: the default account after all.
        if (last == usual) {
            return {};
        }
        std::size_t end = 64;
        while (end > 0 && end < last.size() && (static_cast<unsigned char>(last[end]) & 0xC0) == 0x80) {
            --end;
        }
        return last.substr(0, end);
    }
    return {};
}

Opener opener_of(const ProcessRecord& process, const ProcessKind& kind, const std::vector<ProcessRecord>& ancestors) {
    // The service's own gateway first: what it starts inherits whatever started the service,
    // and is nobody's but the service's.
    for (const auto& above : ancestors) {
        const bool node = lower(above.program) == "node.exe" || lower(above.program) == "node";
        if (node && std::any_of(above.arguments.begin(), above.arguments.end(), [](const std::string& argument) { return plain_path(argument).ends_with("/mcp/server.mjs"); })) {
            return {.type = "agora", .pid = above.pid};
        }
    }
    // A conversation hands its id down to everything it starts.
    if (const auto claude = process.marks.find("CLAUDE_CODE_SESSION_ID"); claude != process.marks.end() && is_id(claude->second) &&
                                                                         !(kind.app == "claude" && kind.client_session == claude->second)) {
        return {.type = "window", .app = "claude", .client_session = claude->second};
    }
    if (const auto grok = process.marks.find("GROK_SESSION_ID"); grok != process.marks.end() && is_id(grok->second) && kind.app != "grok-build") {
        return {.type = "window", .app = "grok-build", .client_session = grok->second};
    }
    std::string terminal;
    for (const auto& above : ancestors) {
        const std::string program = lower(above.program);
        // Another command line of the applications: its conversation, or the process itself.
        const ProcessKind other = classify_process(above.program, above.path, above.arguments);
        if (other.listed()) {
            return other.client_session.empty() ? Opener{.type = "process", .app = other.app, .pid = above.pid}
                                                : Opener{.type = "window", .app = other.app, .client_session = other.client_session, .pid = above.pid};
        }
        if (other.app == "codex" && other.role == "backend") {
            return {.type = "app", .app = "codex", .name = "ChatGPT", .pid = above.pid};
        }
        if (const std::string application = desktop_application(program); !application.empty()) {
            return {.type = "app", .name = application, .pid = above.pid};
        }
        if (const std::string name = terminal_name(program); !name.empty()) {
            // The window somebody sits at counts for more than the shell inside it.
            if (terminal.empty() || terminal == "terminal" || name == "Windows Terminal") {
                terminal = name;
            }
            continue;
        }
        if (program == "explorer.exe") {
            return terminal.empty() ? Opener{.type = "desktop"} : Opener{.type = "terminal", .name = terminal};
        }
    }
    if (!terminal.empty()) {
        return {.type = "terminal", .name = terminal};
    }
    return ancestors.empty() ? Opener{.type = "unknown"} : Opener{.type = "unknown", .name = ancestors.front().program, .pid = ancestors.front().pid};
}

Activity ActivityWatch::note(std::int64_t pid, std::optional<TimePoint> started_at, std::uint64_t cpu_ticks, std::uint64_t io_bytes,
                             std::int64_t tree, bool expected, TimePoint now) {
    const auto seconds = [](TimePoint from, TimePoint to) { return std::chrono::duration_cast<std::chrono::seconds>(to - from).count(); };
    auto known = seen_.find(pid);
    if (known == seen_.end() || known->second.started_at != started_at) {
        known = seen_.insert_or_assign(pid, Seen{started_at, now, now, cpu_ticks, io_bytes, tree, std::nullopt}).first;
    } else {
        Seen& seen = known->second;
        const auto between = static_cast<std::uint64_t>(std::max<std::int64_t>(1, seconds(seen.measured, now)));
        // Fewer or more processes below it, or a number that went back because one of them
        // ended: something happened there.
        const bool reshaped = tree != seen.tree || cpu_ticks < seen.cpu_ticks || io_bytes < seen.io_bytes;
        if (reshaped || cpu_ticks - seen.cpu_ticks >= between * kCpuTicksPerSecond || io_bytes - seen.io_bytes >= between * kIoBytesPerSecond) {
            seen.moved = now;
        }
        seen.measured = now;
        seen.cpu_ticks = cpu_ticks;
        seen.io_bytes = io_bytes;
        seen.tree = tree;
    }
    const Seen& seen = known->second;
    Activity progress;
    progress.watched_seconds = seconds(seen.first, now);
    progress.quiet_seconds = seconds(seen.moved.value_or(seen.first), now);
    if (seen.moved && progress.quiet_seconds <= kWorkingSeconds) {
        progress.state = "working";
    } else if (!seen.moved && progress.watched_seconds < kWorkingSeconds) {
        progress.state = "new";
    } else if (!expected) {
        progress.state = "waiting";
    } else {
        progress.state = progress.quiet_seconds >= kStalledSeconds ? "stalled" : "quiet";
    }
    return progress;
}

void ActivityWatch::sweep(TimePoint now) {
    std::erase_if(seen_, [&](const auto& entry) { return entry.second.measured != now; });
}

#ifdef _WIN32

namespace {

std::string utf8(std::wstring_view wide) {
    if (wide.empty()) {
        return {};
    }
    const int size = WideCharToMultiByte(CP_UTF8, 0, wide.data(), static_cast<int>(wide.size()), nullptr, 0, nullptr, nullptr);
    std::string out(static_cast<std::size_t>(size), '\0');
    WideCharToMultiByte(CP_UTF8, 0, wide.data(), static_cast<int>(wide.size()), out.data(), size, nullptr, nullptr);
    return out;
}

struct Handle {
    HANDLE value = nullptr;
    explicit Handle(HANDLE handle) : value(handle == INVALID_HANDLE_VALUE ? nullptr : handle) {}
    Handle(const Handle&) = delete;
    Handle& operator=(const Handle&) = delete;
    ~Handle() {
        if (value != nullptr) {
            CloseHandle(value);
        }
    }
    explicit operator bool() const { return value != nullptr; }
};

template <typename T>
bool peek(HANDLE process, std::uintptr_t address, T& out) {
    SIZE_T got = 0;
    return ReadProcessMemory(process, reinterpret_cast<LPCVOID>(address), &out, sizeof(T), &got) != 0 && got == sizeof(T);
}

// A UNICODE_STRING of another process: its length, then where its letters are.
std::wstring peek_string(HANDLE process, std::uintptr_t address, std::size_t most_letters) {
    USHORT bytes = 0;
    std::uintptr_t letters = 0;
    if (!peek(process, address, bytes) || !peek(process, address + 8, letters) || letters == 0) {
        return {};
    }
    std::wstring text(std::min<std::size_t>(bytes / sizeof(wchar_t), most_letters), L'\0');
    SIZE_T got = 0;
    if (text.empty() || ReadProcessMemory(process, reinterpret_cast<LPCVOID>(letters), text.data(), text.size() * sizeof(wchar_t), &got) == 0) {
        return {};
    }
    text.resize(got / sizeof(wchar_t));
    return text;
}

TimePoint from_filetime(const FILETIME& time) {
    const std::uint64_t ticks = (static_cast<std::uint64_t>(time.dwHighDateTime) << 32) | time.dwLowDateTime;
    // 100 ns since 1601 to microseconds since 1970.
    const std::int64_t micro = static_cast<std::int64_t>((ticks - 116444736000000000ULL) / 10);
    return TimePoint(std::chrono::duration_cast<TimePoint::duration>(std::chrono::microseconds(micro)));
}

// Processor time and bytes moved of one process; false when it may not be asked.
bool usage_of(std::int64_t pid, std::uint64_t& cpu_ticks, std::uint64_t& io_bytes) {
    const Handle process(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, static_cast<DWORD>(pid)));
    if (!process) {
        return false;
    }
    FILETIME created{};
    FILETIME ended{};
    FILETIME kernel{};
    FILETIME user{};
    if (GetProcessTimes(process.value, &created, &ended, &kernel, &user) != 0) {
        cpu_ticks += ((static_cast<std::uint64_t>(kernel.dwHighDateTime) << 32) | kernel.dwLowDateTime) +
                     ((static_cast<std::uint64_t>(user.dwHighDateTime) << 32) | user.dwLowDateTime);
    }
    IO_COUNTERS counters{};
    if (GetProcessIoCounters(process.value, &counters) != 0) {
        io_bytes += counters.ReadTransferCount + counters.WriteTransferCount + counters.OtherTransferCount;
    }
    return true;
}

void fill_basics(HANDLE process, ProcessRecord& record) {
    wchar_t path[1024];
    DWORD size = static_cast<DWORD>(std::size(path));
    if (QueryFullProcessImageNameW(process, 0, path, &size) != 0) {
        record.path = utf8(std::wstring_view(path, size));
        const auto slash = record.path.find_last_of("\\/");
        record.program = slash == std::string::npos ? record.path : record.path.substr(slash + 1);
    }
    FILETIME created{};
    FILETIME ended{};
    FILETIME kernel{};
    FILETIME user{};
    if (GetProcessTimes(process, &created, &ended, &kernel, &user) != 0) {
        record.started_at = from_filetime(created);
    }
}

}  // namespace

bool process_scan_supported() {
    return true;
}

ProcessRecord read_process(std::int64_t pid) {
    ProcessRecord record;
    record.pid = pid;
    const Handle process(OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, FALSE, static_cast<DWORD>(pid)));
    if (!process) {
        // Another user's, or a protected one: where it is and when it started may still be told.
        const Handle limited(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, static_cast<DWORD>(pid)));
        if (limited) {
            fill_basics(limited.value, record);
        }
        return record;
    }
    fill_basics(process.value, record);
    PROCESS_BASIC_INFORMATION basic{};
    if (NtQueryInformationProcess(process.value, ProcessBasicInformation, &basic, sizeof(basic), nullptr) < 0 || basic.PebBaseAddress == nullptr) {
        return record;
    }
    record.parent_pid = static_cast<std::int64_t>(reinterpret_cast<ULONG_PTR>(basic.Reserved3));
    // The process's own description of itself (64-bit layout): parameters at +0x20 of its
    // environment block; in them the working directory at +0x38, the command line at +0x70,
    // the environment at +0x80 and its size at +0x3F0.
    std::uintptr_t parameters = 0;
    if (!peek(process.value, reinterpret_cast<std::uintptr_t>(basic.PebBaseAddress) + 0x20, parameters) || parameters == 0) {
        return record;
    }
    if (std::wstring folder = peek_string(process.value, parameters + 0x38, 2048); !folder.empty()) {
        while (folder.size() > 3 && (folder.back() == L'\\' || folder.back() == L'/')) {
            folder.pop_back();
        }
        record.cwd = utf8(folder);
    }
    if (const std::wstring line = peek_string(process.value, parameters + 0x70, 32767); !line.empty()) {
        int count = 0;
        if (wchar_t** words = CommandLineToArgvW(line.c_str(), &count); words != nullptr) {
            for (int index = 1; index < count; index += 1) {
                record.arguments.push_back(utf8(words[index]));
            }
            LocalFree(words);
        }
    }
    std::uintptr_t environment = 0;
    SIZE_T bytes = 0;
    if (peek(process.value, parameters + 0x80, environment) && peek(process.value, parameters + 0x3F0, bytes) && environment != 0 && bytes > 0) {
        std::wstring block(std::min<std::size_t>(bytes, 512 * 1024) / sizeof(wchar_t), L'\0');
        SIZE_T got = 0;
        if (ReadProcessMemory(process.value, reinterpret_cast<LPCVOID>(environment), block.data(), block.size() * sizeof(wchar_t), &got) != 0) {
            block.resize(got / sizeof(wchar_t));
            // NAME=value, one after the other; only the marks are taken, the rest is let go.
            for (std::size_t start = 0; start < block.size();) {
                const std::size_t end = std::min(block.find(L'\0', start), block.size());
                if (end == start) {
                    break;
                }
                const std::wstring_view entry(block.data() + start, end - start);
                if (const auto equals = entry.find(L'=', 1); equals != std::wstring_view::npos) {
                    const std::string name = utf8(entry.substr(0, equals));
                    for (const char* mark : kMarks) {
                        if (_stricmp(name.c_str(), mark) == 0) {
                            record.marks[mark] = utf8(entry.substr(equals + 1));
                        }
                    }
                }
                start = end + 1;
            }
        }
    }
    record.readable = true;
    return record;
}

std::vector<RunningProcess> scan_processes() {
    struct Listed {
        std::int64_t parent = 0;
        std::string program;
    };
    std::unordered_map<std::int64_t, Listed> everything;
    {
        const Handle snapshot(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0));
        PROCESSENTRY32W entry{};
        entry.dwSize = sizeof(entry);
        if (snapshot && Process32FirstW(snapshot.value, &entry) != 0) {
            do {
                everything[entry.th32ProcessID] = {entry.th32ParentProcessID, utf8(entry.szExeFile)};
            } while (Process32NextW(snapshot.value, &entry) != 0);
        }
    }
    std::unordered_map<std::int64_t, ProcessRecord> read;
    const auto record_of = [&](std::int64_t pid) -> const ProcessRecord& {
        if (const auto known = read.find(pid); known != read.end()) {
            return known->second;
        }
        ProcessRecord record = read_process(pid);
        const Listed& listed = everything.at(pid);
        if (record.program.empty()) {
            record.program = listed.program;
        }
        if (record.parent_pid == 0) {
            record.parent_pid = listed.parent;
        }
        return read.emplace(pid, std::move(record)).first->second;
    };

    std::vector<RunningProcess> found;
    for (const auto& [pid, listed] : everything) {
        const std::string program = lower(listed.program);
        if (program != "codex.exe" && program != "grok.exe" && program != "agent.exe" && program != "agy.exe" && program != "claude.exe" && program != "node.exe") {
            continue;
        }
        const ProcessRecord& record = record_of(pid);
        ProcessKind kind = classify_process(record.program, record.path, record.arguments);
        if (kind.app.empty()) {
            continue;
        }
        // The programs above it, as long as each is older than the one it is said to have started:
        // a number is given to a new process once its first owner is gone.
        std::vector<ProcessRecord> ancestors;
        const ProcessRecord* current = &record;
        for (int depth = 0; depth < 8; depth += 1) {
            const std::int64_t above = current->parent_pid;
            if (above == 0 || above == current->pid || !everything.contains(above)) {
                break;
            }
            const ProcessRecord& parent = record_of(above);
            if (parent.started_at && current->started_at && *parent.started_at > *current->started_at) {
                break;
            }
            ancestors.push_back(parent);
            current = &parent;
        }
        Opener opener = opener_of(record, kind, ancestors);
        std::string pool = account_pool(kind.app, record.marks);
        found.push_back({record, std::move(kind), std::move(opener)});
        found.back().pool = std::move(pool);
    }
    // A task is at work when anything below it is: what it started counts as its own.
    std::unordered_map<std::int64_t, std::vector<std::int64_t>> started_by;
    for (const auto& [pid, listed] : everything) {
        if (listed.parent != 0 && listed.parent != pid) {
            started_by[listed.parent].push_back(pid);
        }
    }
    for (RunningProcess& entry : found) {
        if (!entry.kind.listed()) {
            continue;
        }
        std::vector<std::int64_t> pending = {entry.process.pid};
        for (std::size_t index = 0; index < pending.size() && index < 400; index += 1) {
            if (usage_of(pending[index], entry.cpu_ticks, entry.io_bytes)) {
                entry.tree += 1;
            }
            if (const auto below = started_by.find(pending[index]); below != started_by.end()) {
                pending.insert(pending.end(), below->second.begin(), below->second.end());
            }
        }
    }
    std::sort(found.begin(), found.end(), [](const RunningProcess& left, const RunningProcess& right) {
        return left.process.started_at != right.process.started_at ? left.process.started_at > right.process.started_at : left.process.pid < right.process.pid;
    });
    return found;
}

#else

bool process_scan_supported() {
    return false;
}

ProcessRecord read_process(std::int64_t pid) {
    ProcessRecord record;
    record.pid = pid;
    return record;
}

std::vector<RunningProcess> scan_processes() {
    return {};
}

#endif

}  // namespace acm
