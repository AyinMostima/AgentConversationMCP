// Tests for src/core/processes: telling what a running program is to the
// applications, who started it, and reading what is needed of a process.
#include "core/processes.hpp"

#include <catch2/catch_test_macros.hpp>

#include <algorithm>
#include <filesystem>

#ifdef _WIN32
#include <process.h>
#include <windows.h>
#endif

using acm::classify_process;
using acm::Opener;
using acm::opener_of;
using acm::ProcessKind;
using acm::ProcessRecord;

namespace {

const std::string kCodex = R"(C:\Users\someone\AppData\Roaming\npm\node_modules\@openai\codex\vendor\bin\codex.exe)";
const std::string kClaudeCode = R"(C:\Users\someone\AppData\Local\Claude-Data\claude_x\claude-code\2.1.335\b4d8\claude.exe)";
const std::string kClaudeApp = R"(C:\Program Files\WindowsApps\Claude_1.0_x64__abc\app\claude.exe)";
const std::string kCursorNode = R"(C:\Users\someone\AppData\Local\cursor-agent\versions\2026.12.01-2cce722\node.exe)";

ProcessRecord program(std::string name, std::string path = {}, std::vector<std::string> arguments = {}, std::int64_t pid = 1) {
    ProcessRecord record;
    record.pid = pid;
    record.program = std::move(name);
    record.path = std::move(path);
    record.arguments = std::move(arguments);
    record.readable = true;
    return record;
}

}  // namespace

TEST_CASE("a Codex process is a task, somebody's terminal, or the desktop application's own server", "[processes][classify]") {
    // As a coordinator starts a worker: one task, a model, a folder; the task itself is the last word.
    const ProcessKind job = classify_process("codex.exe", kCodex,
                                             {"exec", "-m", "gpt-5.2-codex", "-c", "model_reasoning_effort=high", "--skip-git-repo-check", "-C",
                                              R"(C:\Projects\demo\tasks)", "-o", R"(C:\Projects\demo\out.md)", "Review the report and exec the plan"});
    REQUIRE(job.app == "codex");
    REQUIRE(job.role == "job");
    REQUIRE(job.listed());
    REQUIRE(job.model == "gpt-5.2-codex");
    REQUIRE(job.workdir == R"(C:\Projects\demo\tasks)");
    REQUIRE(job.client_session.empty());
    REQUIRE(classify_process("codex.exe", kCodex, {"exec", "resume", "01a22b4f-ac56-7341-b415-72f2faf876fe", "go on"}).client_session ==
            "01a22b4f-ac56-7341-b415-72f2faf876fe");
    const std::string id = "0199aaaa-1111-2222-3333-444444444444";
    REQUIRE(classify_process("codex.exe", kCodex, {"exec", "resume", "--skip-git-repo-check", id, "go on"}).client_session == id);
    REQUIRE(classify_process("codex.exe", kCodex, {"exec", "resume", "--skip-git-repo-check", "--json", id, "go on"}).client_session == id);
    REQUIRE(classify_process("codex.exe", kCodex, {"resume", "--model", "test-model", id}).client_session == id);
    REQUIRE(classify_process("codex.exe", kCodex, {"exec", "resume", "--last", "continue"}).client_session.empty());
    REQUIRE(classify_process("codex.exe", kCodex, {"exec", "resume", "-s", "workspace-write", id, "go on"}).client_session == id);
    REQUIRE(classify_process("codex.exe", kCodex, {"exec", "resume", "--skip-git-repo-check"}).client_session.empty());

    const ProcessKind typed = classify_process("codex.exe", kCodex, {});
    REQUIRE(typed.role == "terminal");
    REQUIRE(typed.listed());

    for (const auto& arguments : {std::vector<std::string>{"-c", "features.code_mode_host=true", "app-server", "--analytics-default-enabled"},
                                  std::vector<std::string>{"-c", "x=y", "exec-server", "--concurrent-requests", "32", "--remote", "https://example.invalid"},
                                  std::vector<std::string>{"--listen", "--managed-daemon"}}) {
        const ProcessKind server = classify_process("codex.exe", kCodex, arguments);
        REQUIRE(server.app == "codex");
        REQUIRE(server.role == "backend");
        REQUIRE_FALSE(server.listed());
    }
    REQUIRE(classify_process("codex.exe", kCodex, {"mcp", "list"}).role == "helper");
}

TEST_CASE("Claude Code is told from the desktop application of the same name", "[processes][classify]") {
    // A conversation of the desktop application: Claude Code, fed by the application.
    const ProcessKind session = classify_process("claude.exe", kClaudeCode,
                                                 {"--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--effort=high",
                                                  "--model=claude-opus-4-6", "--resume=a11ce5e5-0000-4000-8000-00000000c0de"});
    REQUIRE(session.app == "claude");
    REQUIRE(session.role == "session");
    REQUIRE(session.model == "claude-opus-4-6");
    REQUIRE(session.client_session == "a11ce5e5-0000-4000-8000-00000000c0de");
    REQUIRE(classify_process("claude.exe", kClaudeCode, {"-p", "say hi", "--model", "claude-sonnet-4-6"}).role == "job");
    REQUIRE(classify_process("claude.exe", kClaudeCode, {}).role == "terminal");
    // "default" is the application's own choice, not the name of a model.
    REQUIRE(classify_process("claude.exe", kClaudeCode, {"--input-format", "stream-json", "--model", "default"}).model.empty());
    REQUIRE(classify_process("claude.exe", kClaudeCode, {"mcp", "list"}).role == "helper");
    // The application's window and its helpers are none of this.
    REQUIRE(classify_process("claude.exe", kClaudeApp, {}).app.empty());
    REQUIRE(classify_process("claude.exe", kClaudeApp, {"--type=renderer", "--enable-sandbox"}).app.empty());
    REQUIRE(classify_process("claude.exe", kClaudeCode, {"--type=utility"}).app.empty());
}

TEST_CASE("Grok Build and Antigravity's agy are told by their programs", "[processes][classify]") {
    const ProcessKind turn = classify_process("grok.exe", R"(C:\Users\someone\.grok\bin\grok.exe)",
                                              {"--resume", "01a227d8-323a-7a00-b296-00000000aaaa", "--output-format", "json", "--single", "[ACM] Urgent: one message"});
    REQUIRE(turn.app == "grok-build");
    REQUIRE(turn.role == "job");
    REQUIRE(turn.client_session == "01a227d8-323a-7a00-b296-00000000aaaa");
    REQUIRE(classify_process("grok.exe", R"(C:\Users\someone\.grok\bin\grok.exe)", {}).role == "terminal");
    REQUIRE(classify_process("grok.exe", R"(C:\Users\someone\.grok\bin\grok.exe)", {"mcp", "list"}).role == "helper");
    REQUIRE(classify_process("grok.exe", R"(C:\Users\someone\.grok\bin\grok.exe)", {"worker"}).role == "backend");
    // The same program under its other name; another program called "agent" is not it.
    REQUIRE(classify_process("agent.exe", R"(C:\Users\someone\.grok\bin\agent.exe)", {"-p", "hello"}).app == "grok-build");
    REQUIRE(classify_process("agent.exe", R"(C:\Program Files\Other\agent.exe)", {}).app.empty());

    const ProcessKind agy = classify_process("agy.exe", R"(C:\Users\someone\AppData\Local\agy\bin\agy.exe)",
                                             {"--conversation", "0a1b2c3d-0000-4000-8000-000000000001", "--print", "text"});
    REQUIRE(agy.app == "antigravity");
    REQUIRE(agy.role == "job");
    REQUIRE(agy.client_session == "0a1b2c3d-0000-4000-8000-000000000001");

    // Cursor is no client of this service: its agent is nobody's command line here.
    REQUIRE(classify_process("node.exe", kCursorNode, {"index.js", "-p", "text"}).app.empty());
    // Any other Node program is nobody's command line, the wrapper that starts Codex included.
    REQUIRE(classify_process("node.exe", R"(C:\Program Files\nodejs\node.exe)", {R"(C:\npm\node_modules\@openai\codex\bin\codex.js)", "exec"}).app.empty());
    REQUIRE(classify_process("notepad.exe", R"(C:\Windows\notepad.exe)", {}).app.empty());
}

TEST_CASE("nothing that is not an option is taken for a model, a folder or a conversation", "[processes][classify]") {
    // A prompt that happens to follow an option, or to contain option-like words, is left alone.
    const ProcessKind prompt = classify_process("grok.exe", R"(C:\Users\someone\.grok\bin\grok.exe)",
                                                {"--single", "use --model secret-thing and --resume later", "--model", "please summarise the notes in this folder"});
    REQUIRE(prompt.model.empty());
    REQUIRE(prompt.client_session.empty());
    REQUIRE(classify_process("codex.exe", kCodex, {"exec", "resume", "not an id at all"}).client_session.empty());
}

TEST_CASE("who started a process: a conversation, the service, an application, a terminal, or the desktop", "[processes][opener]") {
    const ProcessKind job = classify_process("codex.exe", kCodex, {"exec", "-m", "gpt-5.2-codex", "task"});
    const std::vector<ProcessRecord> from_shell = {program("node.exe", R"(C:\Program Files\nodejs\node.exe)", {"codex.js", "exec"}, 11),
                                                   program("sh.exe", R"(C:\Program Files\Git\usr\bin\sh.exe)", {}, 12)};

    SECTION("a conversation of Claude hands its id down") {
        ProcessRecord worker = program("codex.exe", kCodex, {"exec"}, 10);
        worker.marks["CLAUDE_CODE_SESSION_ID"] = "a11ce5e5-0000-4000-8000-00000000c0de";
        const Opener opener = opener_of(worker, job, from_shell);
        REQUIRE(opener.type == "window");
        REQUIRE(opener.app == "claude");
        REQUIRE(opener.client_session == "a11ce5e5-0000-4000-8000-00000000c0de");
    }
    SECTION("a conversation is not said to have started itself") {
        const ProcessKind session = classify_process("claude.exe", kClaudeCode, {"--input-format", "stream-json", "--resume=a11ce5e5-0000-4000-8000-00000000c0de"});
        ProcessRecord own = program("claude.exe", kClaudeCode, {}, 20);
        own.marks["CLAUDE_CODE_SESSION_ID"] = "a11ce5e5-0000-4000-8000-00000000c0de";
        const Opener opener = opener_of(own, session, {program("claude.exe", kClaudeApp, {}, 21), program("explorer.exe", R"(C:\Windows\explorer.exe)", {}, 22)});
        REQUIRE(opener.type == "app");
        REQUIRE(opener.name == "Claude");
    }
    SECTION("Grok Build hands its session down too") {
        ProcessRecord worker = program("codex.exe", kCodex, {"exec"}, 10);
        worker.marks["GROK_SESSION_ID"] = "01a227d8-323a-7a00-b296-00000000aaaa";
        const Opener opener = opener_of(worker, job, from_shell);
        REQUIRE(opener.type == "window");
        REQUIRE(opener.app == "grok-build");
    }
    SECTION("what the service's gateway starts is the service's, whatever the gateway inherited") {
        const ProcessKind turn = classify_process("grok.exe", R"(C:\Users\someone\.grok\bin\grok.exe)", {"--resume", "01a227d8-323a-7a00-b296-00000000aaaa", "--single", "x"});
        ProcessRecord woken = program("grok.exe", R"(C:\Users\someone\.grok\bin\grok.exe)", {}, 30);
        woken.marks["CLAUDE_CODE_SESSION_ID"] = "a11ce5e5-0000-4000-8000-00000000c0de";
        const Opener opener = opener_of(woken, turn, {program("node.exe", R"(C:\Program Files\nodejs\node.exe)", {R"(F:\repo\src\mcp\server.mjs)", "--takeover"}, 31)});
        REQUIRE(opener.type == "agora");
    }
    SECTION("another command line that names its conversation, or only itself") {
        const std::vector<ProcessRecord> under_session = {program("bash.exe", {}, {}, 41),
                                                          program("claude.exe", kClaudeCode, {"--input-format", "stream-json", "--resume=aaaaaaaa-0000-4000-8000-000000000001"}, 42)};
        const Opener named = opener_of(program("agy.exe", {}, {}, 40), classify_process("agy.exe", "", {"--print", "x"}), under_session);
        REQUIRE(named.type == "window");
        REQUIRE(named.client_session == "aaaaaaaa-0000-4000-8000-000000000001");
        const Opener unnamed = opener_of(program("agy.exe", {}, {}, 40), classify_process("agy.exe", "", {"--print", "x"}),
                                         {program("codex.exe", kCodex, {"exec", "task"}, 43)});
        REQUIRE(unnamed.type == "process");
        REQUIRE(unnamed.app == "codex");
        REQUIRE(unnamed.pid == 43);
    }
    SECTION("a desktop application") {
        const Opener chatgpt = opener_of(program("codex.exe", kCodex, {}, 50), job, {program("codex.exe", kCodex, {"app-server"}, 51), program("ChatGPT.exe", {}, {}, 52)});
        REQUIRE(chatgpt.type == "app");
        REQUIRE(chatgpt.name == "ChatGPT");
        const Opener antigravity = opener_of(program("agy.exe", {}, {}, 53), classify_process("agy.exe", "", {}), {program("language_server.exe", {}, {}, 54), program("Antigravity.exe", {}, {}, 55)});
        REQUIRE(antigravity.type == "app");
        REQUIRE(antigravity.name == "Antigravity");
    }
    SECTION("somebody at a terminal: the window counts for more than the shell in it") {
        const Opener typed = opener_of(program("codex.exe", kCodex, {}, 60), classify_process("codex.exe", kCodex, {}),
                                       {program("powershell.exe", {}, {}, 61), program("WindowsTerminal.exe", {}, {}, 62), program("explorer.exe", {}, {}, 63)});
        REQUIRE(typed.type == "terminal");
        REQUIRE(typed.name == "Windows Terminal");
        // The terminal is gone, the shell is all that is left above it.
        const Opener orphan = opener_of(program("codex.exe", kCodex, {}, 60), job, from_shell);
        REQUIRE(orphan.type == "terminal");
        REQUIRE(orphan.name == "sh");
    }
    SECTION("the desktop, or nothing that can be told") {
        REQUIRE(opener_of(program("grok.exe", {}, {}, 70), classify_process("grok.exe", "", {}), {program("explorer.exe", {}, {}, 71)}).type == "desktop");
        REQUIRE(opener_of(program("grok.exe", {}, {}, 70), classify_process("grok.exe", "", {}), {}).type == "unknown");
        const Opener odd = opener_of(program("grok.exe", {}, {}, 70), classify_process("grok.exe", "", {}), {program("scheduler.exe", {}, {}, 72)});
        REQUIRE(odd.type == "unknown");
        REQUIRE(odd.name == "scheduler.exe");
    }
}

TEST_CASE("a process runs under the default account, or under the one its settings folder names", "[processes][pool]") {
    using acm::account_pool;
    REQUIRE(account_pool("codex", {}).empty());
    // A tool that runs several accounts side by side points each copy at a folder of its own.
    REQUIRE(account_pool("codex", {{"CODEX_HOME", R"(C:\Users\someone\.cockpit_tools\instances\codex\cli-a1b2c3d4e5f6)"}}) == "cli-a1b2c3d4e5f6");
    REQUIRE(account_pool("codex", {{"CODEX_HOME", "C:/Users/someone/.cockpit_tools/instances/codex/1122334455667788/"}}) == "1122334455667788");
    const std::string prefix(63, 'a');
    REQUIRE(account_pool("codex", {{"CODEX_HOME", "C:/work/" + prefix + "\xE4\xB8\xAD"}}) == prefix);
    REQUIRE(account_pool("codex", {{"CODEX_HOME", "C:/work/" + prefix + "b"}}) == prefix + "b");
    // Pointed at the usual folder, it is the default account after all.
    REQUIRE(account_pool("codex", {{"CODEX_HOME", R"(C:\Users\someone\.codex)"}}).empty());
    // Each application has its own variable; another one's says nothing about it.
    REQUIRE(account_pool("claude", {{"CODEX_HOME", R"(C:\x\cli-1)"}}).empty());
    REQUIRE(account_pool("claude", {{"CLAUDE_CONFIG_DIR", R"(C:\x\accounts\work)"}}) == "work");
    REQUIRE(account_pool("grok-build", {{"GROK_HOME", R"(D:\grok-second)"}}) == "grok-second");
    REQUIRE(account_pool("antigravity", {{"CODEX_HOME", R"(C:\x\cli-1)"}}).empty());
}

TEST_CASE("work is told from standstill by what moved between two looks", "[processes][progress]") {
    using namespace std::chrono_literals;
    acm::ActivityWatch watch;
    const acm::TimePoint start = std::chrono::system_clock::time_point(std::chrono::seconds(1'800'000'000));
    const std::optional<acm::TimePoint> born = start - 5min;
    const std::uint64_t second = 10'000'000;  // of processor time, in ticks

    // Seen for the first time: too early to say.
    REQUIRE(watch.note(7, born, 3 * second, 1'000'000, 2, true, start).state == "new");
    // It used the processor since: at work.
    REQUIRE(watch.note(7, born, 5 * second, 1'000'000, 2, true, start + 10s).state == "working");
    // Data moved, the processor hardly: a model that streams its answer. Still at work.
    REQUIRE(watch.note(7, born, 5 * second + 1'000, 1'400'000, 2, true, start + 20s).state == "working");
    // The ticking of an idle program is not work: a little later it is quiet, and long after, stalled.
    acm::Activity progress = watch.note(7, born, 5 * second + 200'000, 1'400'500, 2, true, start + 60s);
    REQUIRE(progress.state == "working");
    progress = watch.note(7, born, 5 * second + 900'000, 1'401'000, 2, true, start + 5min);
    REQUIRE(progress.state == "quiet");
    REQUIRE(progress.quiet_seconds == 280);
    progress = watch.note(7, born, 5 * second + 1'900'000, 1'402'000, 2, true, start + 20min);
    REQUIRE(progress.state == "stalled");
    REQUIRE(progress.quiet_seconds == 20 * 60 - 20);
    REQUIRE(progress.watched_seconds == 20 * 60);
    // What it started counts as its own: a child that came or went means something happened.
    REQUIRE(watch.note(7, born, 5 * second + 1'900'000, 1'402'000, 3, true, start + 21min).state == "working");
    REQUIRE(watch.note(7, born, 4 * second, 1'000'000, 2, true, start + 22min).state == "working");

    // A conversation that waits for a person is not stalled, however long it waits.
    REQUIRE(watch.note(8, born, second, 500, 1, false, start).state == "new");
    REQUIRE(watch.note(8, born, second, 500, 1, false, start + 3min).state == "waiting");
    REQUIRE(watch.note(8, born, second, 500, 1, false, start + 3h).state == "waiting");
    // Its turn runs and nothing moves for a long time: that is a standstill.
    REQUIRE(watch.note(8, born, second, 500, 1, true, start + 4h).state == "stalled");

    // Never seen to move: quiet counts from the first look.
    REQUIRE(watch.note(9, born, second, 500, 1, true, start).state == "new");
    progress = watch.note(9, born, second, 500, 1, true, start + 4min);
    REQUIRE(progress.state == "quiet");
    REQUIRE(progress.quiet_seconds == 240);

    // The same number given to a later process is a new process.
    REQUIRE(watch.note(9, start + 30min, 0, 0, 1, true, start + 31min).state == "new");

    // What was not looked at this time is forgotten.
    REQUIRE(watch.size() == 3);
    watch.note(7, born, 6 * second, 1'500'000, 2, true, start + 5h);
    watch.sweep(start + 5h);
    REQUIRE(watch.size() == 1);
}

#ifdef _WIN32
TEST_CASE("a process is read for what is needed, and no more of its environment than the marks", "[processes][read]") {
    REQUIRE(acm::process_scan_supported());
    SetEnvironmentVariableW(L"CLAUDE_CODE_SESSION_ID", L"a11ce5e5-0000-4000-8000-00000000c0de");
    SetEnvironmentVariableW(L"ACM_TEST_SECRET", L"not-to-be-read");
    const ProcessRecord own = acm::read_process(_getpid());
    REQUIRE(own.readable);
    REQUIRE(own.program.starts_with("test_core_processes"));
    REQUIRE(std::filesystem::path(own.path).filename() == std::filesystem::path(own.program));
    REQUIRE(own.parent_pid != 0);
    REQUIRE(own.started_at.has_value());
    REQUIRE(std::chrono::system_clock::now() - *own.started_at < std::chrono::minutes(10));
    REQUIRE(own.cwd.has_value());
    REQUIRE(std::filesystem::equivalent(*own.cwd, std::filesystem::current_path()));
    // Only the marks are kept: the one that is set here among them, and nothing that is not one.
    REQUIRE(own.marks.at("CLAUDE_CODE_SESSION_ID") == "a11ce5e5-0000-4000-8000-00000000c0de");
    REQUIRE_FALSE(own.marks.contains("ACM_TEST_SECRET"));
    for (const auto& [name, value] : own.marks) {
        REQUIRE(std::any_of(std::begin(acm::kMarks), std::end(acm::kMarks), [&](const char* mark) { return name == mark; }));
    }

    // A process that is not there is not readable, and nothing is made up for it.
    const ProcessRecord gone = acm::read_process(0x7ffffff0);
    REQUIRE_FALSE(gone.readable);
    REQUIRE(gone.program.empty());

    // The scan runs on whatever this computer has, and whatever it lists belongs to a known application.
    for (const auto& found : acm::scan_processes()) {
        REQUIRE_FALSE(found.kind.app.empty());
        REQUIRE_FALSE(found.opener.type.empty());
    }
}

TEST_CASE("a process is read once, and never taken for another that had its number", "[processes][read]") {
    const acm::Everything all = acm::everything();
    const auto own = all.find(_getpid());
    REQUIRE(own != all.end());
    REQUIRE(own->second.memory > 0);
    REQUIRE(own->second.ticks + own->second.io > 0);
    const ProcessRecord read = acm::read_process(_getpid());
    for (int time = 0; time < 2; ++time) {
        const ProcessRecord known = acm::known_process(own->second);
        REQUIRE(known.readable);
        REQUIRE(known.path == read.path);
        REQUIRE(known.arguments == read.arguments);
        REQUIRE(known.started_at == read.started_at);
    }
    // The same number with another start: what runs there now is not the one that was meant.
    acm::Measured older = own->second;
    older.created -= 10'000'000LL * 3600;
    const ProcessRecord other = acm::known_process(older);
    REQUIRE_FALSE(other.readable);
    REQUIRE(other.arguments.empty());
    REQUIRE(acm::known_process(own->second).readable);
    // What started it is older than it is, or it is not what started it.
    if (const acm::Measured* above = acm::parent_of(all, own->second); above != nullptr) {
        REQUIRE(above->created <= own->second.created);
    }
}
#endif
