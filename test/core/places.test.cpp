// The register of working places: one live record per location, who may change it, and that
// of two changes made from the same version only one succeeds.
#include "core/control_service.hpp"
#include "core/database.hpp"
#include "core/places.hpp"
#include "test_support.hpp"

#include <catch2/catch_test_macros.hpp>

#include <filesystem>

using acm::json;
using acm_test::error_code;

namespace {

struct Fixture {
    std::filesystem::path dir = std::filesystem::temp_directory_path() / ("acm-places-" + acm::random_hex(8));
    acm_test::FakeClock time;
    acm::ControlService service{(std::filesystem::create_directories(dir), dir), time.clock()};
    std::string token = "acm_" + acm::random_hex(24);

    Fixture() { service.enroll(token, {{"client", "claude"}}); }
    ~Fixture() {
        std::error_code ignored;
        std::filesystem::remove_all(dir, ignored);
    }

    json use(const std::string& window, const std::string& what, const json& args) {
        return service.call_tool(token, "place_use", {{"do", what}, {"args", args}},
                                 window.empty() ? json::object() : json{{"client", "claude"}, {"client_session", window}});
    }
    json open(const std::string& window, const std::string& key, json more = json::object()) {
        json args = {{"location", key}, {"location_key", key}, {"store", "local"}, {"kind", "work"}, {"project", "ACM"}};
        args.update(more);
        return use(window, "add", args);
    }
};

}  // namespace

TEST_CASE("a location has one live record, and can be registered again once it was removed", "[places]") {
    Fixture f;
    const json first = f.open("one", "f:/work/a");
    REQUIRE(first.at("state") == "open");
    REQUIRE(first.at("version") == 1);
    REQUIRE(error_code([&] { f.open("two", "f:/work/a"); }) == "PLACE_TAKEN");
    REQUIRE(error_code([&] { f.open("two", "f:/work/a/"); }) == "PLACE_TAKEN");
    f.use("one", "change", {{"place_id", first.at("place_id")}, {"expected_version", 1}, {"action", "removed"}, {"set", {{"state", "removed"}}}});
    const json second = f.open("two", "f:/work/a");
    REQUIRE(second.at("place_id") != first.at("place_id"));
    // The old record and what happened to it are still there.
    const json old = f.use("one", "get", {{"place_id", first.at("place_id")}, {"log", true}});
    REQUIRE(old.at("state") == "removed");
    REQUIRE(old.at("log").size() == 2);
    REQUIRE(error_code([&] {
        f.use("one", "change", {{"place_id", first.at("place_id")}, {"expected_version", 2}, {"action", "again"}});
    }) == "PLACE_REMOVED");
}

TEST_CASE("only the window that made a place, or one that owns a place above it, changes it", "[places]") {
    Fixture f;
    const json top = f.open("lead", "f:/work/lead");
    const json child = f.use("worker", "add",
                             {{"location", "F:/work/lead/c"}, {"location_key", "f:/work/lead/c"}, {"parent_id", top.at("place_id")}});
    const json touch = {{"place_id", child.at("place_id")}, {"expected_version", 1}, {"action", "note"}, {"set", {{"purpose", "x"}}}};
    REQUIRE(error_code([&] { f.use("stranger", "change", touch); }) == "NOT_YOURS");
    REQUIRE(f.use("lead", "change", touch).at("version") == 2);
    REQUIRE(error_code([&] {
        f.use("worker", "change", {{"place_id", top.at("place_id")}, {"expected_version", 1}, {"action", "note"}});
    }) == "NOT_YOURS");
    // The operator may always.
    REQUIRE(f.service.admin("place", "change", {{"place_id", top.at("place_id")}, {"expected_version", 1}, {"action", "keep"}, {"set", {{"state", "kept"}}}})
                .at("state") == "kept");
}

TEST_CASE("of two changes from the same version one fails", "[places]") {
    Fixture f;
    const json place = f.open("one", "f:/work/a");
    const json clean = {{"place_id", place.at("place_id")}, {"expected_version", 1}, {"action", "cleaning"}, {"set", {{"state", "cleaning"}}}};
    REQUIRE(f.use("one", "change", clean).at("state") == "cleaning");
    REQUIRE(error_code([&] { f.use("one", "change", clean); }) == "VERSION_CONFLICT");
    REQUIRE(error_code([&] { f.use("one", "change", {{"place_id", place.at("place_id")}, {"action", "x"}}); }) == "VERSION_CONFLICT");
}

TEST_CASE("a place nobody owns can be claimed once", "[places]") {
    Fixture f;
    const json found = f.service.admin("place", "add", {{"location", "F:/stray"}, {"location_key", "f:/stray"}, {"transition", true}});
    REQUIRE_FALSE(found.contains("session_id"));
    const json place_id = {{"place_id", found.at("place_id")}};
    REQUIRE(f.use("one", "claim", place_id).at("window_id").is_string());
    REQUIRE(f.use("one", "claim", place_id).at("version") == 2);
    REQUIRE(error_code([&] { f.use("two", "claim", place_id); }) == "NOT_YOURS");
}

TEST_CASE("the operator's list gives an owner to what was found before, and to nothing else", "[places]") {
    Fixture f;
    const auto found = [&](const char* key, bool transition, json more = json::object()) {
        json args = {{"location", key}, {"location_key", key}, {"kind", "worktree"}, {"transition", transition}};
        args.update(more);
        return f.service.admin("place", "add", args);
    };
    const json first = found("h:/wt/a", true, {{"data", {{"found", "round"}}}});
    REQUIRE(!first.contains("session_id"));
    const json owner = {{"owner", {{"session_id", f.use("one", "who", json::object()).at("session_id")}, {"name", "one"}}}, {"data", {{"ledger", "x"}}}, {"purpose", "branch a"}};
    const json given = found("h:/wt/a", true, owner);
    REQUIRE(given.at("place_id") == first.at("place_id"));
    REQUIRE(given.at("owner") == "one");
    REQUIRE(given.at("data").at("found") == "round");
    REQUIRE(given.at("data").at("ledger") == "x");
    // It has an owner now, and what was opened under the register never changes hands this way.
    REQUIRE(error_code([&] { found("h:/wt/a", true, owner); }) == "PLACE_TAKEN");
    found("h:/wt/b", false);
    REQUIRE(error_code([&] { found("h:/wt/b", true, owner); }) == "PLACE_TAKEN");
}

TEST_CASE("lists: mine, a project's, under a folder, past their date", "[places]") {
    Fixture f;
    f.open("one", "f:/w_rk/a", {{"expires_at", "2026-11-21T00:00:00.000Z"}});
    f.open("one", "f:/w_rk/a/b", {{"project", "other"}});
    f.open("two", "f:/wxrk/a");
    REQUIRE(f.use("one", "list", {{"mine", true}}).at("places").size() == 2);
    REQUIRE(f.use("one", "list", {{"project", "acm"}}).at("places").size() == 2);
    // The underscore stands for itself.
    REQUIRE(f.use("one", "list", {{"under", "f:/w_rk"}}).at("places").size() == 2);
    REQUIRE(f.use("one", "list", {{"under", "f:/w_rk/a"}}).at("places").size() == 2);
    REQUIRE(f.use("one", "list", {{"due", true}}).at("places").empty());
    f.time.advance(std::chrono::hours(30));
    REQUIRE(f.use("one", "list", {{"due", true}}).at("places").size() == 1);
    const json page = f.use("one", "list", {{"limit", 1}});
    REQUIRE(page.at("places").size() == 1);
    REQUIRE(page.at("more") == true);
}

TEST_CASE("a check-in says what is over only when something is", "[places]") {
    Fixture f;
    const json context = {{"client", "claude"}, {"client_session", "one"}};
    const json place = f.open("one", "f:/work/a", {{"expires_at", "2026-11-21T00:00:00.000Z"}});
    REQUIRE_FALSE(f.service.call_tool(f.token, "check_in", json::object(), context).contains("places_due"));
    f.time.advance(std::chrono::hours(30));
    const json due = f.service.call_tool(f.token, "check_in", json::object(), context).at("places_due");
    REQUIRE(due.at("count") == 1);
    REQUIRE_FALSE(f.service.call_tool(f.token, "check_in", json::object(), {{"client", "claude"}, {"client_session", "two"}}).contains("places_due"));
    f.use("one", "change", {{"place_id", place.at("place_id")}, {"expected_version", 1}, {"action", "keep"}, {"set", {{"state", "kept"}}}});
    REQUIRE_FALSE(f.service.call_tool(f.token, "check_in", json::object(), context).contains("places_due"));
}

TEST_CASE("a copy that is relied on is not removed, and one that is being removed is not relied on", "[places][vouch]") {
    Fixture f;
    const auto vouch = [&](const char* gone, const char* copy, const char* state) {
        return f.service.admin("place", "vouch", {{"for_key", gone}, {"by_key", copy}, {"plan_id", "pln_1"}, {"state", state}});
    };
    const auto clean = [&](const json& place) {
        return f.service.admin("place", "change", {{"place_id", place.at("place_id")}, {"expected_version", place.at("version")}, {"action", "cleaning"}, {"set", {{"state", "cleaning"}}}});
    };
    const json copy = f.open("one", "f:/work/b");
    vouch("f:/work/a/out", "f:/work/b/tmp", "planned");
    REQUIRE(error_code([&] { clean(copy); }) == "COPY_RELIED_ON");
    vouch("f:/work/a/out", "f:/work/b/tmp", "dropped");
    REQUIRE(clean(copy).at("state") == "cleaning");
    REQUIRE(error_code([&] { vouch("f:/work/a/out", "f:/work/b/tmp", "planned"); }) == "COPY_GOES");
    REQUIRE(error_code([&] { vouch("f:/work/a/out", "f:/work", "planned"); }) == "COPY_GOES");
    REQUIRE(error_code([&] { vouch("f:/work/a/out", "f:/work/bb", "planned"); }) == "NO_ERROR");
}

TEST_CASE("a place below MyDrive has one name, however often that word stands before it", "[places][vouch]") {
    Fixture f;
    const json place = f.open("one", "b2:lab/content/drive/MyDrive/MyDrive/runs/a");
    REQUIRE(place.at("location_key") == "b2:lab/runs/a");
    f.service.admin("place", "vouch", {{"for_key", "drive:MyDrive/runs/b"}, {"by_key", "b2:lab/MyDrive/runs/a"}, {"plan_id", "pln_1"}, {"state", "done"}});
    const auto leaning = [&](const char* key) { return f.service.admin("place", "relied_on", {{"key", key}}).at("for"); };
    REQUIRE(leaning("b2:lab/runs/a").size() == 1);
    REQUIRE(leaning("b2:lab/content/drive/MyDrive/runs").at(0).at("removed") == "drive:runs/b");
    REQUIRE(leaning("b2:lab/MyDriveX/runs/a").empty());
    REQUIRE(leaning("b2:MyDrive/runs/a").empty());
}

TEST_CASE("a copy something went for stays one, whatever a later try says, and by whichever account it is asked for", "[places][vouch]") {
    Fixture f;
    const auto vouch = [&](const char* gone, const char* copy, const char* state, bool undo = false) {
        return f.service.admin("place", "vouch", {{"for_key", gone}, {"by_key", copy}, {"plan_id", "pln_1"}, {"state", state}, {"undo", undo}});
    };
    const auto leaning = [&](const char* key) { return f.service.admin("place", "relied_on", {{"key", key}}).at("for").size(); };
    const char* there = "hpc:pi@one:/home/agora/work/r/out";
    REQUIRE_FALSE(vouch("b2:b/R/x", there, "planned").at("was_done").get<bool>());
    vouch("b2:b/R/x", there, "done");
    // The same plan once more, and given up: what went by it at the first try is still gone.
    REQUIRE(vouch("b2:b/R/x", there, "planned").at("was_done").get<bool>());
    vouch("b2:b/R/x", there, "dropped");
    f.time.advance(std::chrono::hours(48));
    for (const char* key : {"hpc:pi:/home/agora/work/r/out", "hpc:pi@two:/home/agora/work/r", "hpc:pi@one:/home/agora/work/r/out/a"}) {
        REQUIRE(leaning(key) == 1);
    }
    REQUIRE(leaning("hpc:siyuan:/home/agora/work/r/out") == 0);
    REQUIRE(leaning("hpc:pi:/home/agora/work/r@1") == 0);
    // Registered by one account, named as the copy by another.
    const json run = f.open("one", "hpc:pi@one:/home/agora/work/s");
    f.service.admin("place", "change", {{"place_id", run.at("place_id")}, {"expected_version", run.at("version")}, {"action", "cleaning"}, {"set", {{"state", "cleaning"}}}});
    REQUIRE(error_code([&] { vouch("b2:b/R/y", "hpc:pi@two:/home/agora/work/s/out", "planned"); }) == "COPY_GOES");
    REQUIRE(error_code([&] { vouch("b2:b/R/y", "hpc:pi:/home/agora/work/s", "planned"); }) == "COPY_GOES");
    // One that was written down in the old way, before a place had one name.
    {
        acm::Database database(f.dir / "acm.db");
        database.execute("UPDATE places SET location_key = 'b2:b/content/drive/MyDrive/R/Old' WHERE state = 'cleaning'");
    }
    REQUIRE(error_code([&] { vouch("drive:R/z", "b2:b/r/old/part", "planned"); }) == "COPY_GOES");
    REQUIRE_FALSE(vouch("drive:R/z", "b2:b/R/Older", "planned").at("was_done").get<bool>());
    vouch("drive:R/z", "b2:b/R/Older", "dropped");
    // Whoever wrote it takes it back when nothing went.
    vouch("b2:b/R/x", there, "dropped", true);
    REQUIRE(leaning(there) == 0);
}

TEST_CASE("two copies cannot be each other's reason to go", "[places][vouch]") {
    Fixture f;
    const auto vouch = [&](const char* gone, const char* copy, const char* plan, const char* state) {
        return f.service.admin("place", "vouch", {{"for_key", gone}, {"by_key", copy}, {"plan_id", plan}, {"state", state}});
    };
    vouch("b2:runs/x", "drive:runs/x", "pln_1", "planned");
    // While the first is only planned already, and for a folder above or below the copy.
    REQUIRE(error_code([&] { vouch("drive:runs/x", "b2:runs/x", "pln_2", "planned"); }) == "COPY_RELIED_ON");
    REQUIRE(error_code([&] { vouch("drive:runs", "b2:runs", "pln_2", "planned"); }) == "COPY_RELIED_ON");
    REQUIRE(error_code([&] { vouch("drive:runs/x/part", "b2:runs/x/part", "pln_2", "planned"); }) == "COPY_RELIED_ON");
    REQUIRE(error_code([&] { vouch("drive:runs/xy", "b2:runs/xy", "pln_2", "planned"); }) == "NO_ERROR");
    // A plan that is given up, or was never carried out, holds nothing back.
    vouch("b2:runs/x", "drive:runs/x", "pln_1", "dropped");
    REQUIRE(f.service.admin("place", "relied_on", {{"key", "drive:runs/x"}}).at("for").empty());
    vouch("b2:runs/x", "drive:runs/x", "pln_3", "planned");
    f.time.advance(std::chrono::hours(25));
    REQUIRE(f.service.admin("place", "relied_on", {{"key", "drive:runs/x"}}).at("for").empty());
    // What was removed counts for good.
    vouch("b2:runs/x", "drive:runs/x", "pln_3", "done");
    f.time.advance(std::chrono::hours(24 * 400));
    REQUIRE(f.service.admin("place", "relied_on", {{"key", "drive:runs/x"}}).at("for").size() == 1);
}

TEST_CASE("a board task shows the folder registered for it", "[places][board]") {
    Fixture f;
    const json context = {{"client", "claude"}, {"client_session", "one"}};
    const std::string lobby = f.service.call_tool(f.token, "list_conversations", json::object(), context).at("conversations").at(0).at("conversation_id");
    const json task = f.service.call_tool(f.token, "create_task", {{"conversation_id", lobby}, {"title", "card"}}, context);
    REQUIRE_FALSE(task.contains("place"));
    const json place = f.open("one", "f:/work/card", {{"task", task.at("task_id")}});
    const json tasks = f.service.call_tool(f.token, "list_tasks", {{"conversation_id", lobby}}, context).at("tasks");
    REQUIRE(tasks.at(0).at("place").at("place_id") == place.at("place_id"));
}

TEST_CASE("the operator's policy is kept as given and can be taken back", "[places]") {
    Fixture f;
    REQUIRE(f.service.admin("place", "policy", json::object()).at("policy").is_null());
    f.service.admin("place", "policy", {{"policy", {{"record_only", true}}}});
    REQUIRE(f.service.admin("place", "policy", json::object()).at("policy").at("record_only") == true);
    f.service.admin("place", "policy", {{"policy", json::object()}});
    REQUIRE(f.service.admin("place", "policy", json::object()).at("policy").is_null());
    // A session has no way to it.
    REQUIRE(error_code([&] { f.use("one", "policy", {{"policy", json::object()}}); }) == "INVALID_ARGUMENT");
}
