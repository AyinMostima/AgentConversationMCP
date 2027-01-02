#include "core/programs.hpp"
#include "test_support.hpp"

#include <catch2/catch_test_macros.hpp>

#include <algorithm>
#include <filesystem>
#include <format>

#include <windows.h>

using acm::json;
namespace programs = acm::programs;

namespace {

// A program that runs for a while and starts another one; whatever happens, both are gone at the end.
struct Started {
    PROCESS_INFORMATION process{};
    HANDLE job = CreateJobObjectW(nullptr, nullptr);
    explicit Started(std::wstring line) {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION limit{};
        limit.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limit, sizeof limit);
        STARTUPINFOW how{};
        how.cb = sizeof how;
        REQUIRE(CreateProcessW(nullptr, line.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW | CREATE_SUSPENDED, nullptr, nullptr, &how, &process) != 0);
        AssignProcessToJobObject(job, process.hProcess);
        ResumeThread(process.hThread);
        Sleep(700);
    }
    ~Started() {
        CloseHandle(process.hThread);
        CloseHandle(process.hProcess);
        CloseHandle(job);
    }
    programs::Target target() const {
        FILETIME created{}, ended{}, kernel{}, user{};
        GetProcessTimes(process.hProcess, &created, &ended, &kernel, &user);
        const auto ticks = (static_cast<std::int64_t>(created.dwHighDateTime) << 32) | created.dwLowDateTime;
        return {static_cast<std::int64_t>(process.dwProcessId), ticks / 10'000 - 11'644'473'600'000};
    }
    bool runs() const { return WaitForSingleObject(process.hProcess, 0) == WAIT_TIMEOUT; }
};

std::string code_of(const std::function<void()>& work) {
    try {
        work();
    } catch (const acm::ControlError& error) {
        return error.code();
    }
    return "";
}

}  // namespace

TEST_CASE("a program is told by its script, and nothing else of its command line", "[programs]") {
    REQUIRE(programs::does("python.exe", {"C:\\work\\train.py", "--token", "abc"}) == "train.py");
    REQUIRE(programs::does("node", {"-u", "scripts/run model.mjs"}) == "run model.mjs");
    REQUIRE(programs::does("Python3.12.exe", {"-m", "pytest", "-q"}) == "-m pytest");
    REQUIRE(programs::does("python", {"-m", "tell me; a secret"}) == "-m");
    REQUIRE(programs::does("python", {"-c", "import os; open('x.py')"}).empty());
    REQUIRE(programs::does("powershell.exe", {"-Command", "C:\\secret.ps1"}).empty());
    REQUIRE(programs::does("node", {"exec", "write the report"}).empty());
    // What another program is given may be a name and a password: it has no script.
    REQUIRE(programs::does("curl.exe", {"--user", "alice:secret.py"}).empty());
}

TEST_CASE("the computer and what takes of it are measured", "[programs]") {
    // Keeps one core at work.
    Started busy(L"powershell.exe -NoProfile -Command \"while ($true) {}\"");
    const json seen = programs::look(800);
    REQUIRE(seen.at("cores").get<int>() > 0);
    REQUIRE(seen.at("cpu").get<double>() >= 0);
    REQUIRE(seen.at("memory").at("total").get<std::uint64_t>() > seen.at("memory").at("free").get<std::uint64_t>());
    const auto target = busy.target();
    const double one_core = 100.0 / seen.at("cores").get<double>();
    bool found = false;
    for (const auto& each : seen.at("programs")) {
        if (each.at("pid") == target.pid) {
            found = true;
            REQUIRE(each.at("start") == target.start);
            REQUIRE(each.at("name") == "powershell.exe");
            REQUIRE(each.at("cpu").get<double>() <= one_core * 2);
            REQUIRE_FALSE(each.contains("does"));
        }
    }
    // With many cores one of them is less than what is told of a program nobody started for a session.
    REQUIRE((found || one_core < 1.5));
}

TEST_CASE("a program is ended with what it started, and only the one that was meant", "[programs]") {
    Started program(L"cmd.exe /c ping -n 60 127.0.0.1 >nul");
    auto target = program.target();
    REQUIRE(code_of([&] { programs::end({target.pid, target.start + 5}, {}, false); }) == "NOT_THERE");
    REQUIRE(code_of([&] { programs::end(target, {target.pid}, false); }) == "NOT_ALLOWED");
    REQUIRE(program.runs());
    REQUIRE(programs::ease(target, {}).at("done").get<int>() >= 2);
    REQUIRE(GetPriorityClass(program.process.hProcess) == BELOW_NORMAL_PRIORITY_CLASS);
    // Only what was looked at before: it started another one nobody had looked at.
    REQUIRE(code_of([&] { programs::end(target, {}, false, {target}); }) == "NOT_ALLOWED");
    REQUIRE(program.runs());
    const json done = programs::end(target, {}, false);
    REQUIRE(done.at("done").get<int>() >= 2);
    REQUIRE(done.at("left").empty());
    REQUIRE_FALSE(program.runs());
    REQUIRE(code_of([&] { programs::end(target, {}, false); }) == "NOT_THERE");
}

TEST_CASE("a conversation of its own below a program stays when the program is ended", "[programs]") {
    // A command line that started another program by the name of an AI application.
    const auto folder = std::filesystem::temp_directory_path() / std::format("acm-nested-{}", GetCurrentProcessId());
    std::filesystem::create_directories(folder);
    wchar_t system[MAX_PATH]{};
    GetSystemDirectoryW(system, MAX_PATH);
    const auto nested = folder / "codex.exe";
    std::filesystem::copy_file(std::filesystem::path(system) / "ping.exe", nested, std::filesystem::copy_options::overwrite_existing);
    {
        Started program(L"cmd.exe /c \"" + nested.wstring() + L"\" -n 60 127.0.0.1 >nul");
        const json done = programs::end(program.target(), {}, false);
        REQUIRE_FALSE(program.runs());
        REQUIRE(std::any_of(done.at("left").begin(), done.at("left").end(), [](const json& each) { return each.at("why").get<std::string>().contains("codex.exe"); }));
    }
    Sleep(300);
    std::error_code ignored;
    std::filesystem::remove_all(folder, ignored);
}

TEST_CASE("this service and what runs it are never ended", "[programs]") {
    const auto self = static_cast<std::int64_t>(GetCurrentProcessId());
    FILETIME created{}, ended{}, kernel{}, user{};
    GetProcessTimes(GetCurrentProcess(), &created, &ended, &kernel, &user);
    const auto ticks = (static_cast<std::int64_t>(created.dwHighDateTime) << 32) | created.dwLowDateTime;
    REQUIRE(code_of([&] { programs::end({self, ticks / 10'000 - 11'644'473'600'000}, {}, false); }) == "NOT_ALLOWED");
}
