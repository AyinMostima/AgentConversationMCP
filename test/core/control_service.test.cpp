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

