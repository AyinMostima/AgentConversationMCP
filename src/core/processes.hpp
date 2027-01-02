// What is running on this computer for the applications the service knows: the
// command lines that are at work (Codex, Grok Build, Antigravity's agy, Claude
// Code), where each works, and who started it.
//
// A process is told by its program and its command line (classify_process), and
// who started it by what it inherited and by the programs above it (opener_of):
// a conversation of Claude or Grok Build hands its id down to everything it
// starts, the service's own gateway starts the turns that wake an idle window,
// and the rest is a desktop application, a terminal, or the desktop itself.
//
// Only what is needed for that is read from another process: its command line,
// its working directory, when it started, and two variables of its environment
// (kMarks). Nothing else of an environment is kept, and no argument that is not
// an option is passed on, so a prompt never leaves here.
#pragma once

#include "common.hpp"

#include <cstdint>
#include <map>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_map>
#include <vector>

namespace acm {

// What a running program is to the applications this service knows.
struct ProcessKind {
    std::string app;             // "claude", "codex", "antigravity", "grok-build"; empty: none of them
    std::string role;            // "job" (one task, no window), "terminal" (someone types into it),
                                 // "session" (a conversation of a desktop app), "backend", "helper"
    std::string model;           // named on the command line, or empty
    std::string client_session;  // the conversation it continues, when the command line names one
    std::string workdir;         // a working directory named on the command line, or empty

    // Whether it is something a person would count as "a command line at work".
    bool listed() const { return !app.empty() && (role == "job" || role == "terminal" || role == "session"); }
};

// `arguments` are the words after the program itself.
ProcessKind classify_process(std::string_view program, std::string_view path, const std::vector<std::string>& arguments);

// What was read of one process. Optional parts are missing when the process could not be read.
struct ProcessRecord {
    std::int64_t pid = 0;
    std::int64_t parent_pid = 0;
    std::string program;                       // "codex.exe"
    std::string path;                          // where the program is, or empty
    std::vector<std::string> arguments;        // the words after the program
    std::optional<std::string> cwd;
    std::optional<TimePoint> started_at;
    std::map<std::string, std::string> marks;  // the variables of kMarks it has
    bool readable = false;
};

// The variables that are read of a process: which conversation started it, which registered
// folder it was started for, and which account it runs under. An application keeps an account's settings and sign-in in a folder,
// and a tool that runs several accounts side by side points each copy at a folder of its own.
inline constexpr const char* kMarks[] = {"CLAUDE_CODE_SESSION_ID", "GROK_SESSION_ID", "CODEX_HOME",
                                         "CLAUDE_CONFIG_DIR",      "GROK_HOME",       "AGORA_PLACE"};

// The account a process of `app` runs under: empty for the application's own default
// account, else the name of the folder that account is kept in (an instance of a tool that
// runs several accounts). Limits of a vendor count per account, so tasks are counted per pool.
std::string account_pool(std::string_view app, const std::map<std::string, std::string>& marks);
// The folder the application was pointed at for its settings, as it was written; empty when
// it was not pointed anywhere. This is what a further task under the same account is started with.
std::string account_home(std::string_view app, const std::map<std::string, std::string>& marks);

// Who started a process.
//   window    a conversation: {app, client_session}
//   process   another listed command line that names no conversation: {app, pid}
//   agora     this service, waking an idle window
//   app       a desktop application: {name}
//   terminal  somebody at a terminal: {name}
//   desktop   started from the desktop (Explorer, the Start menu)
//   unknown   {name: the program above it, when there is one}
struct Opener {
    std::string type;
    std::string app;
    std::string name;
    std::string client_session;
    std::int64_t pid = 0;
};

// `ancestors` are the programs above it, the nearest first.
Opener opener_of(const ProcessRecord& process, const ProcessKind& kind, const std::vector<ProcessRecord>& ancestors);

struct RunningProcess {
    ProcessRecord process;
    ProcessKind kind;
    Opener opener;
    // How much the process and everything it started have worked so far: processor time, and
    // bytes read and written. A number that stands still means nothing moved; `tree` is how many
    // processes it was added up over. Zero for a process that is not listed.
    std::uint64_t cpu_ticks = 0;  // 100 ns
    std::uint64_t io_bytes = 0;
    std::int64_t tree = 0;
    // The account it runs under (account_pool); empty for the default one.
    std::string pool;
};

// How a listed process is doing, judged by whether its work moved between two looks.
//   working   something moved a moment ago
//   new       seen for too short a time to say
//   waiting   nothing moves, and nothing is expected of it: it waits for a person
//   quiet     nothing has moved for a while (a model that thinks, a long wait)
//   stalled   nothing has moved for so long that it has probably come to a halt
struct Activity {
    std::string state;
    std::int64_t quiet_seconds = 0;    // since something last moved, or since it was first seen
    std::int64_t watched_seconds = 0;  // how long it has been looked at
};

// Remembers what was measured of each process the last time, and tells from the next
// measurement whether it worked in between. A guess from the outside: a process whose own
// numbers stand still may still wait for something that is right to wait for.
class ActivityWatch {
public:
    // Less than this per second between two looks is the ticking of an idle program, not work.
    static constexpr std::uint64_t kCpuTicksPerSecond = 50'000;  // 5 ms of processor time
    static constexpr std::uint64_t kIoBytesPerSecond = 2'048;
    static constexpr std::int64_t kWorkingSeconds = 90;
    static constexpr std::int64_t kStalledSeconds = 15 * 60;

    // `expected` says whether it should be at work now: a task always, a conversation only
    // while its turn runs. A process is told from a later one with the same id by its start.
    Activity note(std::int64_t pid, std::optional<TimePoint> started_at, std::uint64_t cpu_ticks, std::uint64_t io_bytes,
                  std::int64_t tree, bool expected, TimePoint now);
    // Forgets every process that was not noted at `now`.
    void sweep(TimePoint now);
    std::size_t size() const { return seen_.size(); }

private:
    struct Seen {
        std::optional<TimePoint> started_at;
        TimePoint first;
        TimePoint measured;
        std::uint64_t cpu_ticks = 0;
        std::uint64_t io_bytes = 0;
        std::int64_t tree = 0;
        std::optional<TimePoint> moved;
    };
    std::map<std::int64_t, Seen> seen_;
};

// A process as the system lists it: all of them come in one call, and none is opened for it.
struct Measured {
    std::int64_t pid = 0;
    std::int64_t parent = 0;
    std::string name;
    std::int64_t created = 0;  // file time
    std::uint64_t ticks = 0;   // processor time, 100 ns
    std::uint64_t io = 0;      // bytes read, written and otherwise moved
    std::uint64_t memory = 0;  // what it holds for itself
    unsigned long session = 0;
    long priority = 8;
};
using Everything = std::unordered_map<std::int64_t, Measured>;

// Whether this build can look at other processes at all (Windows only).
bool process_scan_supported();
// One process by its id; `readable` is false when it is gone or may not be read.
ProcessRecord read_process(std::int64_t pid);
// All processes there are; throws NOT_READ.
Everything everything();
// What started it, when that is still running and is what started it: numbers are given out again.
const Measured* parent_of(const Everything& all, const Measured& one);
// What a process of the list says of itself, read once and remembered while it runs.
ProcessRecord known_process(const Measured& one);
// What is not in the list any more is forgotten. Who looks again and again calls it at each look.
void forget_gone_processes(const Everything& all);
// Every process that belongs to one of the known applications (listed or not), with who started it.
std::vector<RunningProcess> scan_processes();

}  // namespace acm
