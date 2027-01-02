// Tests for the ControlService Thunder Compute gate and state summary.
#include "core/control_service.hpp"
#include "test_support.hpp"

#include <catch2/catch_test_macros.hpp>

#include <algorithm>
#include <filesystem>

using acm::json;

namespace {

std::filesystem::path make_dir() {
    const auto dir = std::filesystem::temp_directory_path() / ("acm-control-" + acm::random_hex(8));
    std::filesystem::create_directories(dir);
    return dir;
}

struct Fixture {
    std::filesystem::path dir = make_dir();
    acm_test::FakeClock time;
    acm::ControlService service{dir, time.clock()};
    std::string token;

    Fixture() {
        service.admin("create_project", "", {{"project_id", "prj_thunder"}, {"name", "Thunder"}});
        service.admin("create_agent", "", {{"agent_id", "agt_test"}, {"provider", "test"},
                                             {"client_kind", "codex-desktop"}, {"display_name", "Test"}});
        const json pairing = service.admin("create_pairing", "", {{"agent_id", "agt_test"},
                                                                     {"project_id", "prj_thunder"},
                                                                     {"label", "test window"}});
        token = pairing.at("token").get<std::string>();
        service.call_tool(token, "request_pairing", {{"client_kind", "codex-desktop"}, {"cwd", "test"}});
    }

    ~Fixture() {
        std::error_code ignored;
        std::filesystem::remove_all(dir, ignored);
    }
};

}  // namespace

TEST_CASE("a recent delivery failure ends at a whole character in the running view", "[control_service][running]") {
    Fixture f;
    acm::Database database(f.dir / "acm.db");
    const std::string prefix(299, 'x');
    database.execute(
        "INSERT INTO deliveries (session_id, created_at, route, status, upto_rowid, messages, urgent, detail) "
        "SELECT session_id, ?, 'command', 'failed', 1, 1, 1, ? FROM agent_sessions WHERE agent_id = 'agt_test'",
        acm::to_rfc3339(f.time.clock()()), prefix + "\xE4\xB8\xAD");
    const json view = f.service.admin("running", "", {});
    REQUIRE_NOTHROW(view.dump());
    REQUIRE(view.at("sessions").at(0).at("recent_failure").at("detail") == prefix);
}

TEST_CASE("cloud state keeps whole characters at the text limit", "[control_service][colab][thunder]") {
    Fixture f;
    const std::string prefix(498, 'x');
    const json entry = {{"name", prefix + "\xE4\xB8\xAD"}};
    const json colab = {{"app", {{"installed", true}}}, {"runtimes", json::array({entry})}};
    const json thunder = {{"ready", true}, {"by_instance", json::array({entry})}};
    REQUIRE(f.service.admin("colab_state", "", colab).at("kept") == true);
    REQUIRE(f.service.admin("thunder_state", "", thunder).at("kept") == true);
    const json load = f.service.admin("running", "", {}).at("load");
    REQUIRE(load.at("colab").at("runtimes").at(0).at("name") == prefix);
    REQUIRE(load.at("thunder").at("by_instance").at(0).at("name") == prefix);
}

TEST_CASE("Thunder use is allowed by default and writes a change event", "[control_service][thunder]") {
    Fixture f;
    const json result = f.service.call_tool(f.token, "thunder_use",
                                            {{"tool", "thunder_call"}, {"changes", true}, {"detail", "create"}});
    REQUIRE(result.at("session_id").is_string());
    const json events = f.service.events_after(0, 100);
    REQUIRE(std::ranges::any_of(events.at("events"), [](const json& event) {
        return event.at("event_type") == "thunder.used";
    }));
    f.service.admin("set_settings", "", {{"thunder_sessions", false}});
    try {
        f.service.call_tool(f.token, "thunder_use", {{"tool", "thunder_status"}});
        FAIL("expected THUNDER_LOCKED");
    } catch (const acm::ControlError& error) {
        REQUIRE(error.code() == "THUNDER_LOCKED");
    }
}

TEST_CASE("Thunder state is bounded, expires, and appears in running load", "[control_service][thunder]") {
    Fixture f;
    const json state = {{"ready", true}, {"instances", 1}, {"gpus", 1}, {"per_hour", 3.39},
                        {"by_instance", json::array({{{"name", "train-a"}}})}};
    REQUIRE(f.service.admin("thunder_state", "", state).at("kept") == true);
    const json short_load = f.service.call_tool(f.token, "running_load", {});
    REQUIRE(short_load.at("thunder").at("instances") == 1);
    REQUIRE_FALSE(short_load.at("thunder").contains("by_instance"));
    const json full = f.service.admin("running", "", {});
    REQUIRE(full.at("load").at("thunder").at("by_instance").size() == 1);
    f.time.advance(std::chrono::seconds(301));
    REQUIRE_FALSE(f.service.call_tool(f.token, "running_load", {}).contains("thunder"));

    json oversized = {{"ready", true}, {"padding", std::string(17000, 'x')}};
    try {
        f.service.admin("thunder_state", "", oversized);
        FAIL("expected INVALID_ARGUMENT");
    } catch (const acm::ControlError& error) {
        REQUIRE(error.code() == "INVALID_ARGUMENT");
    }
}

TEST_CASE("Thunder sessions setting is present in read-back", "[control_service][thunder]") {
    Fixture f;
    REQUIRE(f.service.admin("bootstrap", "", {}).at("settings").at("thunder_sessions") == true);
    const json changed = f.service.admin("set_settings", "", {{"thunder_sessions", false}});
    REQUIRE(changed.at("thunder_sessions") == false);
}


TEST_CASE("Supercomputer use is allowed by default, recorded, and can be locked", "[control_service][hpc]") {
    Fixture f;
    const json result = f.service.call_tool(f.token, "hpc_use",
                                            {{"tool", "compute_exec:job"}, {"changes", true}, {"detail", "hpc:pi"}});
    REQUIRE(result.at("session_id").is_string());
    const json events = f.service.events_after(0, 100);
    REQUIRE(std::ranges::any_of(events.at("events"), [](const json& event) {
        return event.at("event_type") == "hpc.used";
    }));
    REQUIRE(f.service.admin("bootstrap", "", {}).at("settings").at("hpc_sessions") == true);
    REQUIRE(f.service.admin("set_settings", "", {{"hpc_sessions", false}}).at("hpc_sessions") == false);
    try {
        f.service.call_tool(f.token, "hpc_use", {{"tool", "hpc_call:status"}});
        FAIL("expected HPC_LOCKED");
    } catch (const acm::ControlError& error) {
        REQUIRE(error.code() == "HPC_LOCKED");
    }
    // Thunder has a switch of its own.
    REQUIRE(f.service.call_tool(f.token, "thunder_use", {{"tool", "thunder_status"}}).at("session_id").is_string());
}

TEST_CASE("a bad task rolls back the entire compaction", "[control_service][compact]") {
    Fixture f;
    const std::string lobby = f.service.call_tool(f.token, "list_conversations", {}).at("conversations").at(0).at("conversation_id");
    f.service.call_tool(f.token, "send_message", {{"conversation_id", lobby}, {"body", "keep this"}, {"idempotency_key", "note"}});
    f.service.call_tool(f.token, "create_task", {{"conversation_id", lobby}, {"title", "review"}});
    const json args = {{"conversation_id", lobby}, {"drop", json::array({1})}, {"close_tasks", json::array({1, 999})}};
    REQUIRE(acm_test::error_code([&] { f.service.call_tool(f.token, "compact_conversation", args); }) == "NOT_FOUND");
    const json state = f.service.admin("get_conversation", lobby, {});
    REQUIRE(state.at("context_counts").at("dropped") == 0);
    REQUIRE(state.at("open_tasks") == 1);
    const json done = f.service.admin("compact_conversation", lobby, {{"drop", json::array({1})}, {"close_tasks", json::array({1})}});
    REQUIRE(done.at("closed_tasks") == 1);
    REQUIRE(f.service.admin("get_conversation", lobby, {}).at("context_counts").at("dropped") == 1);
}

TEST_CASE("a rate limited opening message leaves the channel available for retry", "[control_service][proposal]") {
    Fixture f;
    f.service.admin("set_settings", "", {{"message_rate_per_minute", 1}});
    const std::string lobby = f.service.call_tool(f.token, "list_conversations", {}).at("conversations").at(0).at("conversation_id");
    f.service.call_tool(f.token, "send_message", {{"conversation_id", lobby}, {"body", "one"}, {"idempotency_key", "first"}});
    const json proposal = {{"task_code", "MAP-1"}, {"title", "Review"}};
    REQUIRE(acm_test::error_code([&] { f.service.call_tool(f.token, "propose_conversation", proposal); }) == "RATE_LIMITED");
    REQUIRE(f.service.call_tool(f.token, "list_conversations", {}).at("conversations").size() == 1);
    REQUIRE(f.service.admin("bootstrap", "", {}).at("proposals").empty());
    f.time.advance(std::chrono::seconds(61));
    const json opened = f.service.call_tool(f.token, "propose_conversation", proposal);
    REQUIRE(opened.at("opened") == true);
    const std::string id = opened.at("conversation_id");
    REQUIRE(f.service.admin("get_conversation", id, {}).at("message_count") == 1);
}

TEST_CASE("a reply with sixteen answers still goes to the asking window", "[control_service][reply]") {
    Fixture f;
    const std::string peer = "acm_" + acm::random_hex(24);
    f.service.enroll(peer, {{"client", "claude"}, {"project_id", "prj_thunder"}});
    const json context = {{"client", "claude"}, {"client_session", "review-window"}};
    const std::string lobby = f.service.call_tool(f.token, "list_conversations", {}).at("conversations").at(0).at("conversation_id");
    json questions = json::array();
    json first;
    for (int i = 0; i < 17; ++i) {
        const std::string key = "question-" + std::to_string(i);
        const json sent = f.service.call_tool(peer, "send_message",
                                              {{"conversation_id", lobby}, {"body", key}, {"idempotency_key", key}}, context);
        if (i == 0) {
            first = sent;
        } else {
            questions.push_back(sent.at("sequence"));
        }
    }
    const json reply = f.service.call_tool(f.token, "send_message",
                                           {{"conversation_id", lobby}, {"body", "results"}, {"idempotency_key", "answer"},
                                            {"reply_to_message_id", first.at("message_id")}, {"answers", questions}});
    REQUIRE(reply.at("to_windows").size() == 1);
    REQUIRE(reply.at("to_windows").at(0) == first.at("from_window"));
    REQUIRE(reply.at("settled").size() == 16);
}

TEST_CASE("forget cannot remove operator settings through a session", "[control_service][pools]") {
    Fixture f;
    const json forget = {{"app", "codex"}, {"forget", true}};
    for (const auto& setting : {json{{"reserve_percent", 50}}, json{{"reserve_amount", 0}},
                                json{{"priority", "last"}}, json{{"weight", 2}}, json{{"main_account", "abc123"}}}) {
        json args = setting;
        args["app"] = "codex";
        f.service.admin("set_pool", "", args);
        REQUIRE(acm_test::error_code([&] { f.service.call_tool(f.token, "set_account_pool", forget); }) == "INVALID_ARGUMENT");
        const json load = f.service.call_tool(f.token, "running_load", {{"app", "codex"}});
        REQUIRE(load.at("account").at(setting.begin().key()) == setting.begin().value());
        f.service.admin("set_pool", "", forget);
    }
    f.service.call_tool(f.token, "set_account_pool", {{"app", "codex"}, {"note", "test"}});
    f.service.call_tool(f.token, "set_account_pool", forget);
    REQUIRE(f.service.call_tool(f.token, "running_load", {{"app", "codex"}}).at("account").at("on_record") == false);
}

TEST_CASE("a failed quota poll does not lift an active limit", "[control_service][pools]") {
    Fixture f;
    const auto poll = [&](json reading) {
        reading["app"] = "codex";
        reading["pool"] = "cli-a";
        reading["key"] = "abc123";
        f.service.admin("link_accounts", "", {{"source", "cockpit"}, {"accounts", json::array({reading})}});
        return f.service.admin("bootstrap", "", {}).at("client_limits");
    };
    const json empty = poll({{"left", 0}, {"resets_at", "2026-11-20T05:00:00Z"}});
    REQUIRE(empty.contains("codex/cli-a"));
    REQUIRE(poll({{"problem", "failed"}}) == empty);
    REQUIRE(poll({{"problem", "old"}}) == empty);
    REQUIRE(poll({{"left", 0}}) == empty);
    REQUIRE_FALSE(poll({{"left", 80}}).contains("codex/cli-a"));
}

TEST_CASE("zero quota without a reset time offers no dispatch room", "[control_service][pools]") {
    Fixture f;
    f.service.admin("set_settings", "", {{"parallel_limit_total", 0}, {"parallel_limit_per_pool", 0}});
    const auto room = [&](int left) {
        const json pool = {{"app", "codex"}, {"pool", "cli-empty"}, {"key", "abc123"}, {"left", left}};
        f.service.admin("link_accounts", "", {{"source", "cockpit"}, {"accounts", json::array({pool})}});
        const json load = f.service.call_tool(f.token, "running_load", {});
        for (const auto& app : load.at("applications")) {
            if (app.at("app") == "codex") {
                for (const auto& entry : app.at("pools")) {
                    if (entry.at("pool") == "cli-empty") {
                        return entry.at("room");
                    }
                }
            }
        }
        return json("missing");
    };
    REQUIRE(room(0) == 0);
    REQUIRE(room(80).is_null());
}

TEST_CASE("the overview holds the beginning of what is over, and one request has all of it", "[control_service][bootstrap]") {
    Fixture f;
    acm::Database database(f.dir / "acm.db");
    const std::string text(3000, 'x');
    const std::string chinese = text.substr(0, 399) + "\xE4\xB8\xAD" + text;
    for (const auto& [id, status, finished] : {std::tuple{"brq_open", "queued", false}, std::tuple{"brq_over", "done", true}}) {
        database.execute(
            "INSERT INTO bot_requests (request_id, project_id, requester_session_id, host_session_id, action, text, status, idempotency_key, created_at, finished_at, result) "
            "SELECT ?1, project_id, session_id, session_id, 'ask', ?2, ?3, ?1, ?4, CASE WHEN ?5 = 1 THEN ?4 END, CASE WHEN ?5 = 1 THEN ?2 END FROM agent_sessions WHERE agent_id = 'agt_test'",
            id, chinese, status, acm::to_rfc3339(f.time.clock()()), static_cast<std::int64_t>(finished ? 1 : 0));
    }
    const json view = f.service.admin("bootstrap", "", {});
    REQUIRE_NOTHROW(view.dump());
    for (const json& request : view.at("bot_requests")) {
        const bool over = request.at("request_id") == "brq_over";
        REQUIRE(request.contains("cut") == over);
        REQUIRE((request.at("text") == chinese) == !over);
        if (over) {
            REQUIRE(request.at("result").get<std::string>().size() < 420);
        }
    }
    REQUIRE(f.service.admin("bot_request", "brq_over", {}).at("result") == chinese);
}

TEST_CASE("the indexes are there without a schema version of their own, and are used", "[control_service][database]") {
    Fixture f;
    acm::Database database(f.dir / "acm.db");
    for (const char* name : {"messages_by_time", "messages_without_model", "windows_by_client_session", "windows_told"}) {
        database.execute((std::string("DROP INDEX ") + name).c_str());
    }
    const int version = database.schema_version();
    acm::Database again(f.dir / "acm.db");
    REQUIRE(again.schema_version() == version);
    const auto plan = [&](const char* sql) {
        std::string text;
        acm::Statement rows = again.query((std::string("EXPLAIN QUERY PLAN ") + sql).c_str());
        while (rows.step()) {
            text += rows.text(3) + "\n";
        }
        return text;
    };
    REQUIRE(plan("SELECT COUNT(*), MAX(created_at) FROM messages WHERE conversation_id = 'c'").contains("messages_by_time"));
    REQUIRE(plan("SELECT 1 FROM messages WHERE author_window_id = 'w' AND author_model IS NULL").contains("messages_without_model"));
    REQUIRE(plan("SELECT SUM(runs) FROM windows WHERE session_id = 's'").contains("COVERING INDEX windows_told"));
    REQUIRE(plan("SELECT window_id FROM windows WHERE client_session = 'x' ORDER BY seen_at DESC LIMIT 1").contains("windows_by_client_session"));
}
