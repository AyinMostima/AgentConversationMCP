// Tests for src/core/roles: the reference role of each agent, who stands in
// for it, what the operator may change and how the defaults come back.
#include "core/identity.hpp"
#include "core/roles.hpp"
#include "test_support.hpp"

#include <catch2/catch_test_macros.hpp>

using acm::json;
using acm_test::error_code;

namespace {

struct Fixture {
    acm_test::TempStore store;
    acm_test::FakeClock time;
    acm::Database database{store.path()};
    acm::EventLog events{database, time.clock()};
    acm::Identity identity{database, events, time.clock()};
    acm::Roles roles{database, events, time.clock()};

    Fixture() {
        for (const auto& [id, provider, kind, name] :
             {std::tuple{"agt_claude", "anthropic", "claude-desktop", "Claude"},
              std::tuple{"agt_codex", "openai", "codex-desktop", "Codex"},
              std::tuple{"agt_grok_build", "xai-build", "grok-build", "Grok Build"},
              std::tuple{"agt_helper", "other", "helper", "Helper"}}) {
            identity.create_agent({{"agent_id", id}, {"provider", provider}, {"client_kind", kind}, {"display_name", name}});
        }
    }

    json agent(const json& view, const std::string& id) {
        for (const auto& entry : view.at("agents")) {
            if (entry.at("agent_id") == id) {
                return entry;
            }
        }
        return nullptr;
    }
};

}  // namespace

TEST_CASE("every known agent has a role to start with, and an unknown one has none", "[roles]") {
    Fixture f;
    const json view = f.roles.view();
    REQUIRE(view.at("customized") == false);
    const json claude = f.agent(view, "agt_claude");
    REQUIRE(claude.at("role").get<std::string>().starts_with("Coordinator"));
    // Only agents that are on the register stand in: Antigravity has not connected here yet.
    REQUIRE(claude.at("substitutes") == json::array({"agt_grok_build"}));
    REQUIRE(claude.at("default_substitutes") == json::array({"agt_grok_build"}));
    REQUIRE(claude.at("customized") == false);
    REQUIRE(f.agent(view, "agt_grok_build").at("role").get<std::string>().starts_with("Routine worker and reserve"));
    const json helper = f.agent(view, "agt_helper");
    REQUIRE(helper.at("role") == "");
    REQUIRE(helper.at("substitutes").empty());
    // What is in force is what the sessions are told.
    REQUIRE(f.roles.of("agt_codex").text.starts_with("Executor"));
    REQUIRE(f.roles.of("agt_missing").text.empty());
    // Once it connects, it stands in where the defaults say so, also for an agent whose
    // role the operator changed in the meantime.
    f.roles.update({{"agents", {{"agt_claude", {{"role", "Leads."}}}}}});
    f.identity.create_agent({{"agent_id", "agt_antigravity"}, {"provider", "google"}, {"client_kind", "antigravity"}, {"display_name", "Antigravity"}});
    const acm::Roles::Role later = f.roles.of("agt_claude");
    REQUIRE(later.text == "Leads.");
    REQUIRE(later.substitutes == std::vector<std::string>{"agt_grok_build", "agt_antigravity"});
}

TEST_CASE("the operator changes a role or who stands in, and only that", "[roles]") {
    Fixture f;
    const auto before = f.events.watermark();
    json view = f.roles.update({{"agents", {{"agt_codex", {{"role", "  Reviewer:\nreads every change before it lands.  "}}}}}});
    REQUIRE(view.at("customized") == true);
    json codex = f.agent(view, "agt_codex");
    // One line, without the blanks around it.
    REQUIRE(codex.at("role") == "Reviewer: reads every change before it lands.");
    REQUIRE(codex.at("customized") == true);
    // Who stands in was not named: it stays as it was.
    REQUIRE(codex.at("substitutes") == codex.at("default_substitutes"));
    REQUIRE(f.agent(view, "agt_claude").at("customized") == false);
    REQUIRE(f.events.read_after(before, 10).at(0).at("event_type") == "settings.changed");

    view = f.roles.update({{"agents", {{"agt_helper", {{"role", "Runs the nightly checks."}, {"substitutes", {"agt_codex", "agt_codex", "agt_grok_build"}}}}}}});
    REQUIRE(f.agent(view, "agt_helper").at("substitutes") == json::array({"agt_codex", "agt_grok_build"}));
    REQUIRE(f.roles.of("agt_helper").substitutes.size() == 2);
    // A role may be taken away altogether.
    view = f.roles.update({{"agents", {{"agt_grok_build", {{"role", ""}, {"substitutes", json::array()}}}}}});
    REQUIRE(f.agent(view, "agt_grok_build").at("role") == "");
    REQUIRE(f.agent(view, "agt_grok_build").at("customized") == true);
    // Set back to what the default says: nothing is kept for it.
    view = f.roles.update({{"agents", {{"agt_codex", {{"role", codex.at("default_role")}}}}}});
    REQUIRE(f.agent(view, "agt_codex").at("customized") == false);
}

TEST_CASE("a role stays short and names only agents that exist", "[roles]") {
    Fixture f;
    REQUIRE(error_code([&] { f.roles.update(json::object()); }) == "INVALID_ARGUMENT");
    REQUIRE(error_code([&] { f.roles.update({{"agents", {{"agt_missing", {{"role", "x"}}}}}}); }) == "NOT_FOUND");
    REQUIRE(error_code([&] { f.roles.update({{"agents", {{"agt_codex", {{"role", 7}}}}}}); }) == "INVALID_ARGUMENT");
    const std::string longer(acm::Roles::kMaxRoleBytes + 1, 'a');
    REQUIRE(error_code([&] { f.roles.update({{"agents", {{"agt_codex", {{"role", longer}}}}}}); }) == "INVALID_ARGUMENT");
    REQUIRE(error_code([&] { f.roles.update({{"agents", {{"agt_codex", {{"substitutes", {"agt_codex"}}}}}}}); }) ==
            "INVALID_ARGUMENT");
    REQUIRE(error_code([&] { f.roles.update({{"agents", {{"agt_codex", {{"substitutes", {"agt_nobody"}}}}}}}); }) ==
            "NOT_FOUND");
    REQUIRE(error_code([&] {
                f.roles.update({{"agents", {{"agt_helper", {{"substitutes", {"agt_codex", "agt_grok_build", "agt_claude", "agt_codex", "agt_grok_build"}}}}}}});
            }) == "INVALID_ARGUMENT");
    // Nothing of a refused change is kept.
    REQUIRE(f.roles.view().at("customized") == false);
}

TEST_CASE("the defaults come back at once, for every agent", "[roles]") {
    Fixture f;
    const json defaults = f.roles.view();
    f.roles.update({{"agents", {{"agt_claude", {{"role", "Does everything."}}}, {"agt_helper", {{"role", "Helps."}}}}}});
    REQUIRE(f.roles.view().at("customized") == true);
    const json restored = f.roles.restore();
    REQUIRE(restored.at("customized") == false);
    REQUIRE(restored.at("agents") == defaults.at("agents"));
    REQUIRE(restored.at("updated_at").get<std::string>().empty() == false);
    // Restoring what is already the default records nothing.
    const auto count = f.events.watermark();
    f.roles.restore();
    REQUIRE(f.events.watermark() == count);
}
