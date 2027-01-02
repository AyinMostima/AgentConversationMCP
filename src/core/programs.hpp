// What the programs of this computer take: processor, memory, graphics card, and whose they
// are as far as the sessions are concerned. Measured over a moment, by `acm-core programs`, a
// process of its own. Nothing of a command line leaves here but the program's name, its
// script's name and the folder it works in.
#pragma once

#include "common.hpp"

#include <cstdint>
#include <string>
#include <vector>

namespace acm::programs {

// {at, ms, cores, cpu, memory: {total, free}, gpu: {percent, used, total} | null, programs: [one]}.
// one: {pid, start, parent, name, does, cwd, cpu, cpu_ms, memory, moved, gpu, gpu_memory, low,
// window, listens: [port], service, place, ai}. cpu and gpu are percent of the whole computer,
// cpu_ms and moved (bytes read and written) what it used since it was started, start
// milliseconds since 1970; parent is 0 when what started it is gone; low: it gives way to
// others already; window: it has one on the screen; place: the registered folder it was started for. ai: {app, role, session, pid, self} when a program of the sessions' is above it, or
// its conversation left its mark on it; self: it is such a program.
// Told are those of the sessions, and of the others the ones that take something.
json look(int ms);

// The short name of what a command line does: "train.py", "-m pytest", "build". Never more of it.
std::string does(std::string_view program, const std::vector<std::string>& arguments);

// What the start of a process has to be for an order to reach it.
struct Target {
    std::int64_t pid = 0;
    std::int64_t start = 0;  // milliseconds since 1970
};
// Ends a program with everything it started, or has all of it give way to others. A process that
// took the number of an older one is never touched, nor what belongs to Windows, nor this
// service (`spare`). {done: n, left: [{pid, why}]}; throws NOT_THERE when the program is gone.
// `only`: what was looked at before; with anything else below the program nothing is ended (NOT_ALLOWED).
json end(const Target& target, const std::vector<std::int64_t>& spare, bool gentle, const std::vector<Target>& only = {});
json ease(const Target& target, const std::vector<std::int64_t>& spare);

// `acm-core programs [--ms n] [--stay]` (stay: one look, one line, for each line that comes in), `acm-core programs --end pid:start | --ease pid:start [--gentle] [--spare pid]... [--only pid:start]...`
int main(int argc, wchar_t** argv);

}  // namespace acm::programs
