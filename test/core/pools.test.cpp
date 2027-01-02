// Tests for src/core/pools: what is on record about the accounts command-line
// tasks run under, what may be changed about one of them and within which
// bounds, and how everything is put back.
#include "core/pools.hpp"
#include "test_support.hpp"

#include <catch2/catch_test_macros.hpp>

#include <algorithm>
#include <cctype>
#include <chrono>
#include <filesystem>
#include <format>

using acm::json;
using acm_test::error_code;

namespace {

struct Fixture {
    acm_test::TempStore store;
    acm_test::FakeClock time;
    acm::Database database{store.path()};
    acm::EventLog events{database, time.clock()};
    acm::AccountPools pools{database, events, time.clock()};

    acm::AccountPools::Pool change(const json& args, const std::string& by = "lead", std::int64_t ceiling = 12) {
        return database.transaction([&] { return pools.change(args, by, ceiling); });
    }
    std::optional<acm::AccountPools::Pool> find(const std::string& app, const std::string& pool) {
        for (const auto& entry : pools.all()) {
            if (entry.app == app && entry.pool == pool) {
                return entry;
            }
        }
        return std::nullopt;
    }
};

}  // namespace

TEST_CASE("an account that was seen at work is remembered, the usual one is not", "[pools]") {
    Fixture f;
    REQUIRE(f.pools.all().empty());
    const std::string home = "C:\\Users\\someone\\.cockpit_tools\\instances\\codex\\cli-a1b2c3d4e5f6";
    f.pools.seen("codex", "cli-a1b2c3d4e5f6", home);
    // Seen again, from elsewhere: what is on record stays, it may have been corrected by hand.
    f.pools.seen("codex", "cli-a1b2c3d4e5f6", "D:\\elsewhere");
    f.pools.seen("codex", "default", "");
    f.pools.seen("codex", "", "");
    f.pools.seen("someone-else", "x", "");
    f.pools.seen("codex", "bad\nname", "");
    const auto all = f.pools.all();
    REQUIRE(all.size() == 1);
    REQUIRE(all.front().app == "codex");
    REQUIRE(all.front().pool == "cli-a1b2c3d4e5f6");
    // With the folder of its settings: what the next task under it is started with.
    REQUIRE(all.front().home == home);
    REQUIRE_FALSE(all.front().tuned());
    REQUIRE(all.front().changed_by.empty());
    REQUIRE(acm::AccountPools::view_of(all.front()) == json{{"app", "codex"}, {"pool", "cli-a1b2c3d4e5f6"}, {"home", home}});
    // A folder that is too long to keep is left out; the account is remembered all the same.
    f.pools.seen("grok-build", "second", std::string(201, 'a'));
    REQUIRE(f.find("grok-build", "second")->home.empty());
    REQUIRE(f.pools.find("grok-build", "second").has_value());
    REQUIRE_FALSE(f.pools.find("grok-build", "third").has_value());
    // Remembering costs no event: nothing was decided.
    REQUIRE(f.events.watermark() == 0);
    // Only so many are kept.
    for (int index = 0; index < 40; ++index) {
        f.pools.seen("codex", "instance-" + std::to_string(index), "");
    }
    REQUIRE(f.pools.all().size() == acm::AccountPools::kMaxPools);
}

TEST_CASE("one account gets a limit, a label and a note of its own; only what is named changes", "[pools]") {
    Fixture f;
    auto pool = f.change({{"app", "codex"}, {"pool", "cli-a"}, {"limit", 3}, {"label", "Plus A"}});
    REQUIRE(pool.limit == 3);
    REQUIRE(pool.label == "Plus A");
    REQUIRE(pool.changed_by == "lead");
    REQUIRE(pool.changed_at == "2026-11-20T00:00:00.000Z");
    pool = f.change({{"app", "codex"}, {"pool", "cli-a"}, {"note", "weekly quota nearly used"}}, "review");
    REQUIRE(pool.limit == 3);
    REQUIRE(pool.label == "Plus A");
    REQUIRE(pool.note == "weekly quota nearly used");
    REQUIRE(pool.changed_by == "review");
    // null takes a value away; so does an empty text.
    pool = f.change({{"app", "codex"}, {"pool", "cli-a"}, {"limit", nullptr}, {"label", ""}});
    REQUIRE_FALSE(pool.limit.has_value());
    REQUIRE(pool.label.empty());
    REQUIRE(f.find("codex", "cli-a")->note == "weekly quota nearly used");
    // Without a name it is the application's usual account.
    REQUIRE(f.change({{"app", "claude"}, {"limit", 2}}).pool == "default");
    REQUIRE(f.find("claude", "default")->limit == 2);
    REQUIRE(acm_test::event_types(f.events) == std::vector<std::string>(4, "settings.changed"));
}

TEST_CASE("how an account is started is written down, and corrected, by whoever knows", "[pools]") {
    Fixture f;
    f.pools.seen("codex", "cli-a", "C:\\old\\cli-a");
    auto pool = f.change({{"app", "codex"},
                          {"pool", "cli-a"},
                          {"home", "C:\\Users\\someone\\.cockpit_tools\\instances\\codex\\cli-a"},
                          {"launcher", "cockpit tools > Codex > instance A; or set CODEX_HOME and run codex exec"},
                          {"workdir", "F:\\work\\project"}});
    REQUIRE(pool.home == "C:\\Users\\someone\\.cockpit_tools\\instances\\codex\\cli-a");
    REQUIRE(pool.launcher.starts_with("cockpit tools"));
    REQUIRE(pool.workdir == "F:\\work\\project");
    REQUIRE(pool.described());
    REQUIRE_FALSE(pool.tuned());
    // Corrected by another: only that, and it is said who did it last.
    pool = f.change({{"app", "codex"}, {"pool", "cli-a"}, {"workdir", "F:\\work\\other"}}, "review");
    REQUIRE(pool.workdir == "F:\\work\\other");
    REQUIRE(pool.launcher.starts_with("cockpit tools"));
    REQUIRE(pool.changed_by == "review");
    const json view = acm::AccountPools::view_of(*f.pools.find("codex", "cli-a"));
    REQUIRE(view.at("workdir") == "F:\\work\\other");
    REQUIRE(view.at("changed_by") == "review");
    REQUIRE_FALSE(view.contains("limit"));
    REQUIRE_FALSE(view.contains("note"));
    // Taken away again; and kept to one short line each.
    REQUIRE(f.change({{"app", "codex"}, {"pool", "cli-a"}, {"launcher", nullptr}}).launcher.empty());
    for (const char* field : {"home", "launcher", "workdir"}) {
        CAPTURE(field);
        REQUIRE(error_code([&] { f.change({{"app", "codex"}, {"pool", "cli-a"}, {field, std::string(201, 'a')}}); }) == "INVALID_ARGUMENT");
        REQUIRE(error_code([&] { f.change({{"app", "codex"}, {"pool", "cli-a"}, {field, "a\nb"}}); }) == "INVALID_ARGUMENT");
    }
    // The log says what changed, not the folders.
    const std::string logged = f.events.read_after(0, 100).dump();
    REQUIRE(logged.find("workdir") != std::string::npos);
    REQUIRE(logged.find("someone") == std::string::npos);
    REQUIRE(logged.find("other") == std::string::npos);
    REQUIRE(logged.find("cockpit") == std::string::npos);
}

TEST_CASE("a limit stays within the ceiling, and what is asked for is checked", "[pools]") {
    Fixture f;
    REQUIRE(f.change({{"app", "codex"}, {"pool", "cli-a"}, {"limit", 12}}).limit == 12);
    for (const json& bad : {json{{"app", "codex"}, {"pool", "cli-a"}, {"limit", 13}},
                            json{{"app", "codex"}, {"pool", "cli-a"}, {"limit", 0}},
                            json{{"app", "codex"}, {"pool", "cli-a"}, {"limit", "many"}},
                            json{{"app", "notepad"}, {"limit", 1}},
                            json{{"limit", 1}},
                            json{{"app", "codex"}, {"pool", ""}, {"limit", 1}},
                            json{{"app", "codex"}, {"pool", std::string(65, 'a')}, {"limit", 1}},
                            json{{"app", "codex"}, {"pool", "cli-a"}},
                            json{{"app", "codex"}, {"pool", "cli-a"}, {"label", std::string(41, 'a')}},
                            json{{"app", "codex"}, {"pool", "cli-a"}, {"note", std::string(121, 'a')}},
                            json{{"app", "codex"}, {"pool", "cli-a"}, {"forget", false}},
                            json{{"app", "codex"}, {"pool", "cli-a"}, {"note", "two\nlines"}}}) {
        CAPTURE(bad.dump());
        REQUIRE(error_code([&] { f.change(bad); }) == "INVALID_ARGUMENT");
    }
    // Nothing of a refused change is kept.
    REQUIRE(f.find("codex", "cli-a")->limit == 12);
    // The operator is not bound by the total: any number up to the highest there is.
    REQUIRE(f.change({{"app", "codex"}, {"pool", "cli-a"}, {"limit", 400}}, "operator", acm::AccountPools::kMaxLimit).limit == 400);
    REQUIRE(error_code([&] { f.change({{"app", "codex"}, {"limit", 1001}}, "operator", acm::AccountPools::kMaxLimit); }) == "INVALID_ARGUMENT");
}

TEST_CASE("an account rests until a time, and the rest ends by itself", "[pools]") {
    Fixture f;
    auto pool = f.change({{"app", "codex"}, {"pool", "cli-a"}, {"rest_until", "2026-11-20T05:00:00Z"}, {"note", "usage limit reached"}});
    // Kept as the service writes times.
    REQUIRE(pool.rest_until == "2026-11-20T05:00:00.000Z");
    REQUIRE(f.find("codex", "cli-a")->rest_until == "2026-11-20T05:00:00.000Z");
    // Not in the past, not further than a week, and a time in the form the service itself writes.
    for (const char* bad : {"2026-11-19T23:00:00Z", "2026-11-20T00:00:00Z", "2026-11-27T00:00:01Z", "tomorrow", "2026-11-20 05:00:00", "2026-11-20T05:00:00+08:00",
                            "2026-11-20T24:00:00Z", "2026-11-20T00:60:00Z", "2026-11-20T00:00:60Z"}) {
        CAPTURE(bad);
        REQUIRE(error_code([&] { f.change({{"app", "codex"}, {"pool", "cli-a"}, {"rest_until", bad}}); }) == "INVALID_ARGUMENT");
    }
    REQUIRE(f.change({{"app", "codex"}, {"pool", "cli-b"}, {"rest_until", "2026-11-26T23:59:59.5Z"}}).rest_until == "2026-11-26T23:59:59.500Z");
    f.time.advance(std::chrono::hours(5));
    // Over: it is not told any more, the note stays.
    REQUIRE(f.find("codex", "cli-a")->rest_until.empty());
    REQUIRE(f.find("codex", "cli-a")->note == "usage limit reached");
    REQUIRE_FALSE(f.find("codex", "cli-b")->rest_until.empty());
    // Ended by hand.
    REQUIRE(f.change({{"app", "codex"}, {"pool", "cli-b"}, {"rest_until", nullptr}}).rest_until.empty());

    // The next week crosses the end of November.
    f.time.advance(std::chrono::days(10));
    REQUIRE(error_code([&] {
        f.change({{"app", "codex"}, {"quota_left", 0}, {"quota_resets_at", "2026-11-31T05:00:00Z"}});
    }) == "INVALID_ARGUMENT");
    REQUIRE(f.change({{"app", "codex"}, {"rest_until", "2026-12-01T05:00:00Z"}}).rest_until == "2026-12-01T05:00:00.000Z");
}

TEST_CASE("an account that is gone is forgotten, and everything is put back at once", "[pools]") {
    Fixture f;
    f.pools.seen("codex", "cli-idle", "C:\\somewhere\\cli-idle");
    f.change({{"app", "codex"}, {"pool", "cli-a"}, {"limit", 2}, {"label", "A"}, {"workdir", "F:\\work"}});
    f.change({{"app", "claude"}, {"limit", 1}});
    f.change({{"app", "grok-build"}, {"rest_until", "2026-11-20T02:00:00Z"}, {"note", "monthly quota"}});
    f.change({{"app", "codex"}, {"pool", "cli-gone"}, {"limit", 1}});
    f.change({{"app", "codex"}, {"pool", "cli-gone"}, {"forget", true}});
    REQUIRE_FALSE(f.find("codex", "cli-gone").has_value());
    // Forgetting what is not on record is nothing.
    const auto before = f.events.watermark();
    f.change({{"app", "codex"}, {"pool", "never-there"}, {"forget", true}});
    REQUIRE(f.events.watermark() == before);
    // A rest that is over is still on record: it goes as well.
    f.time.advance(std::chrono::hours(3));
    REQUIRE(f.database.transaction([&] { return f.pools.restore("operator"); }) == 3);
    // Limits and rests are gone; the accounts and what is written down about them stay.
    REQUIRE(f.pools.all().size() == 3);
    REQUIRE_FALSE(f.find("codex", "cli-a")->tuned());
    REQUIRE(f.find("codex", "cli-a")->label == "A");
    REQUIRE(f.find("codex", "cli-a")->workdir == "F:\\work");
    REQUIRE(f.find("codex", "cli-a")->changed_by == "operator");
    REQUIRE(f.find("codex", "cli-idle")->home == "C:\\somewhere\\cli-idle");
    REQUIRE(f.find("grok-build", "default")->note == "monthly quota");
    // Of a usual account that had only a limit nothing is left.
    REQUIRE_FALSE(f.find("claude", "default").has_value());
    REQUIRE(f.database.transaction([&] { return f.pools.restore("operator"); }) == 0);
    // A fresh look at the store finds the same.
    acm::AccountPools again{f.database, f.events, f.time.clock()};
    again.seen("codex", "cli-a", "");
    REQUIRE(again.all().size() == 3);
}

TEST_CASE("what a multi-account tool says about an account is kept beside its record, shortened and only while fresh", "[pools]") {
    Fixture f;
    REQUIRE(f.pools.link_state().is_null());
    REQUIRE(acm::AccountPools::shortened("firstperson@example.com") == "fir...@example.com");
    REQUIRE(acm::AccountPools::shortened("ab@example.com") == "ab...@example.com");
    REQUIRE(acm::AccountPools::shortened("fir...@example.com") == "fir...@example.com");
    REQUIRE(acm::AccountPools::shortened("API key 12ab34") == "API key 12ab34");
    const std::string letter = "\xE4\xB8\xAD";
    std::string prefix = "ab";
    for (int i = 0; i < 15; ++i) {
        prefix += letter;
    }
    REQUIRE(acm::AccountPools::shortened(prefix + letter) == prefix);
    const std::string domain(40, 'x');
    REQUIRE(acm::AccountPools::shortened("person@" + domain + letter) == "per...@" + domain);
    const json told = {{"source", "cockpit"},
                       {"accounts",
                        json::array({{{"app", "codex"},
                                      {"pool", "cli-aaa"},
                                      {"home", "C:\\Users\\someone\\.cockpit_tools\\instances\\codex\\cli-aaa"},
                                      // A full address is never kept, whoever sends it.
                                      {"account", "firstperson@example.com"},
                                      {"plan", "promax"},
                                      {"key", "a1b2c3"},
                                      {"left", 0},
                                      {"resets_at", "2026-01-03T05:00:00Z"}},
                                     {{"app", "codex"}, {"pool", "inst-bbb"}, {"key", "a1b2c3"}, {"left", 250}, {"plan", std::string(60, 'x')}},
                                     {{"app", "codex"}, {"pool", "cli-key"}, {"account", "API key d4e5f6"}, {"balance", "12.50"}},
                                     {{"app", "someone-else"}, {"pool", "x"}},
                                     {{"app", "codex"}, {"pool", "bad\nname"}},
                                     "not an account"})}};
    const json state = f.database.transaction([&] { return f.pools.link(told); });
    REQUIRE(state.at("source") == "cockpit");
    REQUIRE(state.at("accounts") == 3);
    REQUIRE(state.at("fresh") == true);
    REQUIRE(state.at("problem").is_null());
    const auto first = f.pools.linked("codex", "cli-aaa");
    REQUIRE(first);
    REQUIRE(first->account == "fir...@example.com");
    REQUIRE(first->plan == "promax");
    REQUIRE(first->key == "a1b2c3");
    REQUIRE(*first->left == 0);
    REQUIRE(first->resets_at == "2026-01-03T05:00:00.000Z");
    // What does not fit is left out, a number is kept within what a percentage can be.
    const auto second = f.pools.linked("codex", "inst-bbb");
    REQUIRE(second);
    REQUIRE(*second->left == 100);
    REQUIRE(second->plan.empty());
    REQUIRE(f.pools.linked("codex", "cli-key")->balance == "12.50");
    REQUIRE_FALSE(f.pools.linked("codex", "default"));
    REQUIRE(f.pools.linked_all().size() == 3);
    // An account that was not on record is now, with its folder; nothing of the address is in the store.
    const auto record = f.find("codex", "cli-aaa");
    REQUIRE(record);
    REQUIRE(record->home.ends_with("cli-aaa"));
    REQUIRE(f.find("codex", "inst-bbb"));
    acm::Statement stored = f.database.query("SELECT COUNT(*) FROM settings WHERE value LIKE '%firstperson%' OR value LIKE '%example.com%'");
    stored.step();
    REQUIRE(stored.integer(0) == 0);
    // Told again with less: what is not named any more is gone.
    f.database.transaction([&] { return f.pools.link({{"source", "cockpit"}, {"accounts", json::array({{{"app", "codex"}, {"pool", "cli-key"}}})}, {"problem", "the desktop program does not answer"}}); });
    REQUIRE_FALSE(f.pools.linked("codex", "cli-aaa"));
    REQUIRE(f.pools.link_state().at("problem") == "the desktop program does not answer");
    // Not asked again for a while: what was told says nothing about now.
    f.time.advance(std::chrono::seconds(acm::AccountPools::kLinkSeconds + 1));
    REQUIRE_FALSE(f.pools.linked("codex", "cli-key"));
    REQUIRE(f.pools.link_state().at("fresh") == false);
    REQUIRE(error_code([&] { f.pools.link({{"accounts", json::array()}}); }) == "INVALID_ARGUMENT");
}

TEST_CASE("the usual account is one of the tool's when the operator says which; folders the tool does not manage are not kept", "[pools]") {
    Fixture f;
    // Seen at work before anything was told: two folders, one of them written about.
    f.pools.seen("codex", "tmp-run", "C:\\Temp\\tmp-run");
    f.pools.seen("codex", "own-folder", "D:\\own");
    f.change({{"app", "codex"}, {"pool", "own-folder"}, {"note", "started by hand, not through the tool"}});
    REQUIRE_FALSE(f.pools.spoken_for("codex"));
    const json told = {{"source", "cockpit"},
                       {"known",
                        json::array({{{"app", "codex"}, {"key", "aaa111"}, {"account", "firstperson@example.com"}, {"plan", "promax"}, {"left", 0}, {"resets_at", "2026-12-01T00:00:00Z"}, {"window_minutes", 10080}, {"reset_credits", 2}, {"current", true}},
                                     {{"app", "codex"}, {"key", "bbb222"}, {"account", "sec...@example.org"}, {"plan", "plus"}, {"left", 95}, {"window_minutes", -5}, {"reset_credits", "many"}},
                                     {{"app", "codex"}, {"account", "no key, no account"}},
                                     {{"app", "someone-else"}, {"key", "ccc333"}}})},
                       {"accounts", json::array({{{"app", "codex"}, {"pool", "cli-bbb"}, {"home", "C:\\tool\\cli-bbb"}, {"key", "bbb222"}}})}};
    const json state = f.database.transaction([&] { return f.pools.link(told); });
    // Accounts as the tool manages them, and the folders that run under them.
    REQUIRE(state.at("accounts") == 2);
    REQUIRE(state.at("folders") == 1);
    REQUIRE(f.pools.spoken_for("codex"));
    REQUIRE_FALSE(f.pools.spoken_for("claude"));
    // A folder gets what the tool says about its account.
    REQUIRE(f.pools.linked("codex", "cli-bbb")->account == "sec...@example.org");
    REQUIRE(*f.pools.linked("codex", "cli-bbb")->left == 95);
    // The folder nobody wrote about is gone, and is not taken down again; the one written about stays.
    REQUIRE_FALSE(f.find("codex", "tmp-run"));
    f.pools.seen("codex", "tmp-run", "C:\\Temp\\tmp-run");
    f.pools.seen("codex", "another-run", "");
    REQUIRE_FALSE(f.find("codex", "tmp-run"));
    REQUIRE_FALSE(f.find("codex", "another-run"));
    REQUIRE(f.find("codex", "own-folder"));
    REQUIRE(f.find("codex", "cli-bbb")->home == "C:\\tool\\cli-bbb");
    // An application the tool says nothing about keeps what is seen.
    f.pools.seen("claude", "second", "");
    REQUIRE(f.find("claude", "second"));
    // What the operator can choose from: shortened, and which one the tool itself has selected.
    const json known = f.pools.known_accounts("codex");
    REQUIRE(known.size() == 2);
    REQUIRE(known.at(0) == json{{"key", "aaa111"}, {"account", "fir...@example.com"}, {"plan", "promax"}, {"quota", {{"left_percent", 0}, {"resets_at", "2026-12-01T00:00:00.000Z"}, {"window_minutes", 10080}, {"reset_credits", 2}}}, {"current", true}});
    REQUIRE(known.at(1).at("key") == "bbb222");
    REQUIRE(known.at(1).at("quota") == json{{"left_percent", 95}, {"resets_at", nullptr}});
    REQUIRE(f.pools.known_accounts("claude").empty());
    // The usual account is nobody's until it is said; the tool's own selection decides nothing.
    REQUIRE_FALSE(f.pools.linked("codex", "default"));
    REQUIRE(f.pools.linked_all().size() == 1);
    auto usual = f.change({{"app", "codex"}, {"main_account", "aaa111"}}, "operator");
    REQUIRE(usual.pool == "default");
    REQUIRE(usual.main == "aaa111");
    REQUIRE(usual.described());
    REQUIRE(acm::AccountPools::view_of(usual).at("main_account") == "aaa111");
    REQUIRE(f.pools.linked("codex", "default")->account == "fir...@example.com");
    REQUIRE(*f.pools.linked("codex", "default")->left == 0);
    REQUIRE(f.pools.linked_all().size() == 2);
    // Only of the usual account; another of its values stays when it is changed.
    REQUIRE(error_code([&] { f.change({{"app", "codex"}, {"pool", "cli-bbb"}, {"main_account", "aaa111"}}); }) == "INVALID_ARGUMENT");
    REQUIRE(f.change({{"app", "codex"}, {"limit", 2}}).main == "aaa111");
    // An account the tool no longer lists: the usual account is nobody's again, though the choice is kept.
    f.database.transaction([&] { return f.pools.link({{"source", "cockpit"}, {"known", json::array({{{"app", "codex"}, {"key", "bbb222"}, {"account", "sec...@example.org"}}})}}); });
    REQUIRE_FALSE(f.pools.linked("codex", "default"));
    REQUIRE(f.find("codex", "default")->main == "aaa111");
    // Its folder is no longer the tool's and nobody wrote about it: not kept either.
    REQUIRE_FALSE(f.find("codex", "cli-bbb"));
    f.database.transaction([&] { return f.pools.link(told); });
    REQUIRE(f.pools.linked("codex", "default")->key == "aaa111");
    // Taken away with null; what is said goes stale like everything the tool tells.
    REQUIRE(f.change({{"app", "codex"}, {"main_account", nullptr}}).main.empty());
    REQUIRE_FALSE(f.pools.linked("codex", "default"));
    f.change({{"app", "codex"}, {"main_account", "bbb222"}});
    f.time.advance(std::chrono::seconds(acm::AccountPools::kLinkSeconds + 1));
    REQUIRE_FALSE(f.pools.linked("codex", "default"));
    REQUIRE_FALSE(f.pools.spoken_for("codex"));
    REQUIRE(f.pools.known_accounts("codex").empty());
    // Nothing is told any more: folders are taken down as before.
    f.pools.seen("codex", "tmp-run", "");
    REQUIRE(f.find("codex", "tmp-run"));
}

TEST_CASE("an account is taken out of use and back; that stays through everything else", "[pools]") {
    Fixture f;
    f.pools.seen("codex", "cli-a", "");
    REQUIRE_FALSE(f.pools.is_off("codex", "cli-a"));
    auto pool = f.change({{"app", "codex"}, {"pool", "cli-a"}, {"off", true}}, "operator");
    REQUIRE(pool.off);
    REQUIRE(acm::AccountPools::view_of(pool).at("off") == true);
    REQUIRE(f.pools.is_off("codex", "cli-a"));
    REQUIRE_FALSE(f.pools.is_off("codex", "cli-b"));
    REQUIRE_FALSE(f.pools.is_off("codex", ""));
    // Another change leaves it as it is.
    REQUIRE(f.change({{"app", "codex"}, {"pool", "cli-a"}, {"note", "the owner's own"}}).off);
    // The usual account as well, named or not; it stays on record for that alone.
    REQUIRE(f.change({{"app", "claude"}, {"off", true}, {"limit", 2}}).off);
    REQUIRE(f.pools.is_off("claude", ""));
    REQUIRE(f.pools.is_off("claude", "default"));
    // Putting limits and rests back is not taking accounts back into use.
    REQUIRE(f.database.transaction([&] { return f.pools.restore("operator"); }) == 1);
    REQUIRE(f.pools.is_off("claude", "default"));
    REQUIRE_FALSE(f.find("claude", "default")->limit.has_value());
    REQUIRE(f.pools.is_off("codex", "cli-a"));
    // A multi-account tool that does not manage the folder does not take the record away.
    f.database.transaction([&] { return f.pools.link({{"source", "cockpit"}, {"known", json::array({{{"app", "codex"}, {"key", "aaa111"}, {"account", "one"}}})}}); });
    REQUIRE(f.pools.is_off("codex", "cli-a"));
    // Back into use with false or null; the view says nothing then.
    pool = f.change({{"app", "codex"}, {"pool", "cli-a"}, {"off", false}});
    REQUIRE_FALSE(pool.off);
    REQUIRE_FALSE(acm::AccountPools::view_of(pool).contains("off"));
    REQUIRE_FALSE(f.change({{"app", "claude"}, {"off", nullptr}}).off);
    REQUIRE(error_code([&] { f.change({{"app", "codex"}, {"pool", "cli-a"}, {"off", "yes"}}); }) == "INVALID_ARGUMENT");
}

TEST_CASE("an account of a multi-account tool is taken out of use as a whole, with every folder it has or gets", "[pools]") {
    Fixture f;
    const auto told = [&](json folders) {
        return json{{"source", "cockpit"},
                    {"known",
                     json::array({{{"app", "codex"}, {"key", "aaa111"}, {"account", "one"}},
                                  {{"app", "codex"}, {"key", "bbb222"}, {"account", "two"}},
                                  {{"app", "codex"}, {"key", "ccc333"}, {"account", "three"}}})},
                    {"accounts", std::move(folders)}};
    };
    const json first = json::array({{{"app", "codex"}, {"pool", "cli-b1"}, {"key", "bbb222"}}, {{"app", "codex"}, {"pool", "cli-a1"}, {"key", "aaa111"}}});
    f.database.transaction([&] { return f.pools.link(told(first)); });
    REQUIRE_FALSE(f.pools.key_off("codex", "bbb222"));
    // Out of use: its folder, not another account's; and the list of accounts says so.
    REQUIRE(f.database.transaction([&] { return f.pools.switch_account("codex", "bbb222", true, "operator"); }) == 1);
    REQUIRE(f.pools.key_off("codex", "bbb222"));
    REQUIRE(f.pools.is_off("codex", "cli-b1"));
    REQUIRE_FALSE(f.pools.is_off("codex", "cli-a1"));
    const json known = f.pools.known_accounts("codex");
    REQUIRE(known.at(0).contains("off") == false);
    REQUIRE(known.at(1).at("off") == true);
    // Nothing was written down about the folder: who changed it last stays empty.
    REQUIRE(f.find("codex", "cli-b1")->changed_by.empty());
    REQUIRE(acm_test::event_types(f.events) == std::vector<std::string>{"settings.changed"});
    // A folder the tool makes for it later is out of use from the start.
    json second = first;
    second.push_back({{"app", "codex"}, {"pool", "cli-b2"}, {"key", "bbb222"}});
    f.database.transaction([&] { return f.pools.link(told(second)); });
    REQUIRE(f.pools.is_off("codex", "cli-b2"));
    // An account without any folder can be out of use as well: nothing to change but the list.
    REQUIRE(f.database.transaction([&] { return f.pools.switch_account("codex", "ccc333", true, "operator"); }) == 0);
    REQUIRE(f.pools.known_accounts("codex").at(2).at("off") == true);
    // The usual account, once it is said to be an account that is out of use, is too.
    f.change({{"app", "codex"}, {"main_account", "ccc333"}}, "operator");
    REQUIRE_FALSE(f.pools.is_off("codex", "default"));
    f.database.transaction([&] { return f.pools.link(told(second)); });
    REQUIRE(f.pools.is_off("codex", "default"));
    // Back into use as a whole: every folder, and the usual account.
    REQUIRE(f.database.transaction([&] { return f.pools.switch_account("codex", "ccc333", false, "operator"); }) == 1);
    REQUIRE_FALSE(f.pools.is_off("codex", "default"));
    REQUIRE(f.database.transaction([&] { return f.pools.switch_account("codex", "bbb222", false, "operator"); }) == 2);
    REQUIRE_FALSE(f.pools.is_off("codex", "cli-b1"));
    REQUIRE_FALSE(f.pools.is_off("codex", "cli-b2"));
    f.database.transaction([&] { return f.pools.link(told(second)); });
    REQUIRE_FALSE(f.pools.is_off("codex", "cli-b2"));
    // One folder taken back by itself: the account is no longer out of use as a whole, the other folder still is.
    f.database.transaction([&] { return f.pools.switch_account("codex", "bbb222", true, "operator"); });
    REQUIRE_FALSE(f.change({{"app", "codex"}, {"pool", "cli-b1"}, {"off", false}}, "operator").off);
    REQUIRE_FALSE(f.pools.key_off("codex", "bbb222"));
    f.database.transaction([&] { return f.pools.link(told(second)); });
    REQUIRE_FALSE(f.pools.is_off("codex", "cli-b1"));
    REQUIRE(f.pools.is_off("codex", "cli-b2"));
    // A folder of an account out of use that the tool no longer has is not kept.
    f.database.transaction([&] { return f.pools.switch_account("codex", "aaa111", true, "operator"); });
    REQUIRE(f.pools.is_off("codex", "cli-a1"));
    f.database.transaction([&] { return f.pools.link(told(json::array({{{"app", "codex"}, {"pool", "cli-b1"}, {"key", "bbb222"}}}))); });
    REQUIRE_FALSE(f.find("codex", "cli-a1"));
    REQUIRE(f.pools.key_off("codex", "aaa111"));
    // What is asked for is checked.
    REQUIRE(error_code([&] { f.pools.switch_account("notepad", "aaa111", true, "operator"); }) == "INVALID_ARGUMENT");
    REQUIRE(error_code([&] { f.pools.switch_account("codex", "", true, "operator"); }) == "INVALID_ARGUMENT");
    REQUIRE(error_code([&] { f.pools.switch_account("codex", "not a key", true, "operator"); }) == "INVALID_ARGUMENT");
}

TEST_CASE("the operator says which accounts are used before the others, and the next task follows that", "[pools]") {
    Fixture f;
    f.pools.seen("codex", "cli-a", "");
    f.pools.seen("codex", "cli-b", "");
    // Said by name; "normal" or null puts it back, and the view says nothing then.
    auto pool = f.change({{"app", "codex"}, {"pool", "cli-b"}, {"priority", "first"}}, "operator");
    REQUIRE(pool.priority == "first");
    REQUIRE(acm::AccountPools::view_of(pool).at("priority") == "first");
    REQUIRE(f.change({{"app", "codex"}, {"pool", "cli-a"}, {"priority", "last"}}, "operator").priority == "last");
    REQUIRE(f.find("codex", "cli-a")->priority == "last");
    REQUIRE(error_code([&] { f.change({{"app", "codex"}, {"pool", "cli-a"}, {"priority", "highest"}}); }) == "INVALID_ARGUMENT");
    REQUIRE(error_code([&] { f.change({{"app", "codex"}, {"pool", "cli-a"}, {"priority", 1}}); }) == "INVALID_ARGUMENT");
    // Another change leaves it, and so does putting limits and rests back.
    REQUIRE(f.change({{"app", "codex"}, {"pool", "cli-b"}, {"limit", 2}}).priority == "first");
    REQUIRE(f.change({{"app", "claude"}, {"priority", "last"}, {"limit", 3}}, "operator").priority == "last");
    REQUIRE(f.database.transaction([&] { return f.pools.restore("operator"); }) == 2);
    REQUIRE(f.find("codex", "cli-b")->priority == "first");
    // The usual account stays on record for its place in the order alone.
    REQUIRE(f.find("claude", "default")->priority == "last");
    pool = f.change({{"app", "codex"}, {"pool", "cli-b"}, {"priority", "normal"}}, "operator");
    REQUIRE(pool.priority.empty());
    REQUIRE_FALSE(acm::AccountPools::view_of(pool).contains("priority"));
    REQUIRE(f.change({{"app", "codex"}, {"pool", "cli-a"}, {"priority", nullptr}}, "operator").priority.empty());

    using Candidate = acm::AccountPools::Candidate;
    const auto next = [](const std::vector<Candidate>& candidates) { return acm::AccountPools::next_of(candidates); };
    REQUIRE(acm::AccountPools::rank_of("first") == 0);
    REQUIRE(acm::AccountPools::rank_of("") == 1);
    REQUIRE(acm::AccountPools::rank_of("last") == 2);
    // Nothing to start under when there is no account, or none has room.
    REQUIRE_FALSE(next({}).has_value());
    REQUIRE_FALSE(next({{0, false, 90, 0}, {1, false, std::nullopt, 0}}).has_value());
    // The place in the order decides before anything else; "last" only when no other has room.
    REQUIRE(next({{1, true, 95, 0}, {0, true, 5, 4}, {2, true, 100, 0}}) == 1);
    REQUIRE(next({{1, true, 10, 3}, {0, false, 90, 0}, {2, true, 100, 0}}) == 0);
    REQUIRE(next({{1, false, 10, 3}, {0, false, 90, 0}, {2, true, 100, 0}}) == 2);
    // Within one place: the fewest tasks for the quota it has left, an account nobody reads
    // counted as half full ...
    REQUIRE(next({{1, true, 20, 0}, {1, true, 70, 5}}) == 0);
    REQUIRE(next({{1, true, 20, 0}, {1, true, 70, 2}}) == 1);
    REQUIRE(next({{1, true, 20, 1}, {1, true, std::nullopt, 1}}) == 1);
    REQUIRE(next({{1, true, 80, 1}, {1, true, std::nullopt, 0}}) == 1);
    REQUIRE(next({{1, true, 80, 0}, {1, true, std::nullopt, 1}}) == 0);
    // ... then the fewest tasks, then the one that is listed first.
    REQUIRE(next({{1, true, 60, 2}, {1, true, 60, 1}}) == 1);
    REQUIRE(next({{1, true, 30, 0}, {1, true, 60, 1}}) == 0);
    REQUIRE(next({{1, true, std::nullopt, 1}, {1, true, std::nullopt, 1}}) == 0);
    // A bigger share takes more; what is kept of an account does not count as left.
    REQUIRE(next({{1, true, 50, 1, 3}, {1, true, 50, 0, 1}}) == 0);
    REQUIRE(next({{1, true, 50, 0, 1, 40}, {1, true, 30, 0}}) == 1);
}

TEST_CASE("tasks started one after the other are spread over the accounts by the quota each has left", "[pools]") {
    using Candidate = acm::AccountPools::Candidate;
    const auto order = [](std::vector<Candidate> candidates, std::size_t count) { return acm::AccountPools::order_of(std::move(candidates), count); };
    // Two accounts that are alike take turns, not one until it is used up.
    REQUIRE(order({{1, true, 100, 0}, {1, true, 100, 0}}, 4) == std::vector<std::size_t>{0, 1, 0, 1});
    // One with three times the quota left takes three times the tasks.
    REQUIRE(order({{1, true, 90, 0}, {1, true, 30, 0}}, 4) == std::vector<std::size_t>{0, 0, 1, 0});
    // Tasks already running count: the account that runs eight gets none until the other catches up.
    REQUIRE(order({{1, true, 100, 0}, {1, true, 76, 8}}, 3) == std::vector<std::size_t>{0, 0, 0});
    // A limit stops an account; the next in the operator's order follows, and nothing when none is left.
    REQUIRE(order({{0, true, 50, 0, 1, 0, 2}, {1, true, 100, 0}}, 4) == std::vector<std::size_t>{0, 0, 1, 1});
    REQUIRE(order({{1, true, 50, 0, 1, 0, 1}}, 3) == std::vector<std::size_t>{0});
    REQUIRE(order({{1, false, 50, 0}}, 3).empty());
    // Folders that run under one account share its tasks.
    REQUIRE(order({{1, true, 100, 0, 1, 0, 0, "k"}, {1, true, 100, 0, 1, 0, 0, "k"}, {1, true, 100, 0}}, 4) == std::vector<std::size_t>{0, 2, 0, 2});
}

TEST_CASE("an account's share and what is left of its quota are written down", "[pools]") {
    Fixture f;
    auto pool = f.change({{"app", "antigravity"}, {"weight", 4}}, "operator");
    REQUIRE(pool.weight == 4);
    REQUIRE(acm::AccountPools::view_of(pool).at("weight") == 4);
    pool = f.change({{"app", "antigravity"}, {"quota_left", 35}, {"quota_resets_at", "2026-11-20T15:00:00Z"}});
    REQUIRE(pool.quota_left == 35);
    REQUIRE(pool.quota_resets_at == "2026-11-20T15:00:00.000Z");
    REQUIRE_FALSE(pool.quota_at.empty());
    REQUIRE(f.find("antigravity", "default")->quota_left == 35);
    REQUIRE(acm::AccountPools::told_left(pool, "2026-11-20T14:00:00.000Z") == 35);
    // Once its window started anew, all of it is left.
    REQUIRE(acm::AccountPools::told_left(pool, "2026-11-20T15:00:00.000Z") == 100);
    for (const json& wrong : {json{{"weight", 0}}, json{{"weight", 101}}, json{{"weight", "2"}}, json{{"quota_left", 101}}, json{{"quota_left", -1}},
                              json{{"quota_resets_at", "tomorrow"}}, json{{"quota_resets_at", "2020-01-01T00:00:00Z"}}}) {
        json args = {{"app", "antigravity"}};
        args.update(wrong);
        REQUIRE(error_code([&] { f.change(args); }) == "INVALID_ARGUMENT");
    }
    // A time without what is left says nothing.
    REQUIRE(error_code([&] { f.change({{"app", "claude"}, {"quota_resets_at", "2026-11-20T15:00:00Z"}}); }) == "INVALID_ARGUMENT");
    // Putting limits back leaves them; null takes them away.
    REQUIRE(f.database.transaction([&] { return f.pools.restore("operator"); }) == 0);
    REQUIRE(f.find("antigravity", "default")->weight == 4);
    pool = f.change({{"app", "antigravity"}, {"weight", nullptr}, {"quota_left", nullptr}}, "operator");
    REQUIRE_FALSE(pool.weight.has_value());
    REQUIRE_FALSE(pool.quota_left.has_value());
    REQUIRE(pool.quota_resets_at.empty());
    REQUIRE_FALSE(acm::AccountPools::view_of(pool).contains("quota_left"));
}

TEST_CASE("the operator keeps a part of an account's quota from being used up", "[pools]") {
    Fixture f;
    f.pools.seen("codex", "cli-a", "");
    // A percentage of the quota window, an amount of a prepaid balance; null follows the number for every account again.
    auto pool = f.change({{"app", "codex"}, {"pool", "cli-a"}, {"reserve_percent", 15}}, "operator");
    REQUIRE(pool.reserve_percent == 15);
    REQUIRE_FALSE(pool.reserve_amount.has_value());
    REQUIRE(acm::AccountPools::view_of(pool).at("reserve_percent") == 15);
    pool = f.change({{"app", "codex"}, {"pool", "cli-a"}, {"reserve_amount", 20.129}}, "operator");
    REQUIRE(pool.reserve_percent == 15);
    REQUIRE(pool.reserve_amount == 20.13);
    REQUIRE(f.find("codex", "cli-a")->reserve_amount == 20.13);
    // 0 is said too: this account keeps nothing, whatever the number for every account.
    REQUIRE(f.change({{"app", "codex"}, {"pool", "cli-a"}, {"reserve_percent", 0}}, "operator").reserve_percent == 0);
    REQUIRE(acm::AccountPools::view_of(*f.find("codex", "cli-a")).at("reserve_percent") == 0);
    for (const json& wrong : {json{{"reserve_percent", 100}}, json{{"reserve_percent", -1}}, json{{"reserve_percent", "10"}}, json{{"reserve_percent", 2.5}},
                              json{{"reserve_amount", -0.01}}, json{{"reserve_amount", "5"}}, json{{"reserve_amount", 2000000000.0}}}) {
        json args = {{"app", "codex"}, {"pool", "cli-a"}};
        args.update(wrong);
        REQUIRE(error_code([&] { f.change(args); }) == "INVALID_ARGUMENT");
    }
    // Another change leaves it, and so does putting limits and rests back; the usual account stays on record for it alone.
    REQUIRE(f.change({{"app", "codex"}, {"pool", "cli-a"}, {"limit", 2}}).reserve_amount == 20.13);
    REQUIRE(f.change({{"app", "claude"}, {"reserve_percent", 30}, {"limit", 3}}, "operator").reserve_percent == 30);
    REQUIRE(f.database.transaction([&] { return f.pools.restore("operator"); }) == 2);
    REQUIRE(f.find("codex", "cli-a")->reserve_amount == 20.13);
    REQUIRE(f.find("claude", "default")->reserve_percent == 30);
    pool = f.change({{"app", "codex"}, {"pool", "cli-a"}, {"reserve_percent", nullptr}, {"reserve_amount", nullptr}}, "operator");
    REQUIRE_FALSE(pool.reserve_percent.has_value());
    REQUIRE_FALSE(pool.reserve_amount.has_value());
    REQUIRE_FALSE(acm::AccountPools::view_of(pool).contains("reserve_amount"));

    const auto at = [](std::optional<std::int64_t> left, const char* balance, std::int64_t percent, double amount) {
        return acm::AccountPools::at_reserve(left, balance, percent, amount);
    };
    // Down to what is kept, or below it.
    REQUIRE(at(15, "", 15, 0));
    REQUIRE(at(3, "", 15, 0));
    REQUIRE_FALSE(at(16, "", 15, 0));
    REQUIRE(at(std::nullopt, "20.00", 0, 20));
    REQUIRE(at(std::nullopt, "0.00", 0, 20));
    REQUIRE_FALSE(at(std::nullopt, "20.01", 0, 20));
    // Either of the two is enough.
    REQUIRE(at(90, "5.00", 10, 20));
    REQUIRE(at(5, "500.00", 10, 20));
    // Nothing is kept by 0, and what is not known holds nothing back: an empty balance is not "used up".
    REQUIRE_FALSE(at(0, "0.00", 0, 0));
    REQUIRE_FALSE(at(std::nullopt, "", 50, 50));
    REQUIRE_FALSE(at(std::nullopt, "plenty", 0, 50));
    REQUIRE_FALSE(at(std::nullopt, "12.5 USD", 0, 50));

    // A prepaid balance that is known to be used up; what is not told, or not a number, is not.
    REQUIRE(acm::AccountPools::balance_empty("0.00"));
    REQUIRE(acm::AccountPools::balance_empty("0"));
    REQUIRE(acm::AccountPools::balance_empty("-3.10"));
    REQUIRE_FALSE(acm::AccountPools::balance_empty("0.01"));
    REQUIRE_FALSE(acm::AccountPools::balance_empty(""));
    REQUIRE_FALSE(acm::AccountPools::balance_empty("none"));
    REQUIRE_FALSE(acm::AccountPools::balance_empty("0.00 USD"));
}

TEST_CASE("a folder deleted in the tool takes no new task, and its record goes once the folder is gone too", "[pools]") {
    Fixture f;
    namespace fs = std::filesystem;
    const fs::path root = fs::temp_directory_path() / std::format("acm-pools-root-{}", std::chrono::steady_clock::now().time_since_epoch().count());
    fs::create_directories(root / "codex" / "kept-on-disk");
    fs::create_directories(root / "codex" / "still-there");
    const auto home = [&](const char* name) { return (root / "codex" / name).string(); };
    for (const char* name : {"kept-on-disk", "gone-from-disk", "still-there"}) {
        f.pools.seen("codex", name, home(name));
        // Written about by the operator: kept so far even when the tool no longer had it.
        f.change({{"app", "codex"}, {"pool", name}, {"limit", 8}}, "operator");
    }
    f.pools.seen("codex", "own-folder", "D:\\own");
    f.change({{"app", "codex"}, {"pool", "own-folder"}, {"note", "started by hand"}}, "operator");
    const auto named = root / "codex" / u8"\u4e2d\u6587";
    fs::create_directories(named);
    const auto utf8 = named.u8string();
    f.pools.seen("codex", "named", std::string(utf8.begin(), utf8.end()));
    f.change({{"app", "codex"}, {"pool", "named"}, {"limit", 8}}, "operator");
    const auto told = [&](bool with_root) {
        json args = {{"source", "cockpit"},
                     {"known", json::array({{{"app", "codex"}, {"key", "aaa111"}, {"account", "one"}}})},
                     {"accounts", json::array({{{"app", "codex"}, {"pool", "still-there"}, {"home", home("still-there")}, {"key", "aaa111"}}})}};
        if (with_root) {
            // As the gateway says it: another case and backslashes, a slash at the end.
            std::string said = root.string();
            std::ranges::transform(said, said.begin(), [](unsigned char letter) { return static_cast<char>(std::toupper(letter)); });
            args["root"] = said + "\\";
        }
        return f.database.transaction([&] { return f.pools.link(args); });
    };
    // Without the tool's folder of instances nothing is taken for deleted.
    told(false);
    REQUIRE(f.find("codex", "gone-from-disk"));
    REQUIRE_FALSE(f.pools.dropped(*f.find("codex", "kept-on-disk")));
    told(true);
    // Gone from the tool and from the disk: forgotten, whatever was written about it.
    REQUIRE_FALSE(f.find("codex", "gone-from-disk"));
    // Gone from the tool, still on the disk: kept, and known as deleted there.
    REQUIRE(f.pools.dropped(*f.find("codex", "kept-on-disk")));
    REQUIRE(f.find("codex", "named"));
    REQUIRE(f.find("codex", "named")->limit == 8);
    // Still the tool's, and a folder outside its folder of instances: as before.
    REQUIRE_FALSE(f.pools.dropped(*f.find("codex", "still-there")));
    REQUIRE_FALSE(f.pools.dropped(*f.find("codex", "own-folder")));
    // Once its folder is removed as well, the next word of the tool forgets it.
    fs::remove_all(root / "codex" / "kept-on-disk");
    told(true);
    REQUIRE_FALSE(f.find("codex", "kept-on-disk"));
    REQUIRE(f.find("codex", "still-there"));
    fs::remove_all(root);
}

TEST_CASE("why the tool has no reading of an account's quota is kept with what it says", "[pools]") {
    Fixture f;
    const json told = {{"source", "cockpit"},
                       {"known", json::array({{{"app", "codex"}, {"key", "aaa111"}, {"account", "API key aaa111"}, {"problem", "failed"}, {"read_at", "2026-12-15T05:00:00Z"}},
                                              {{"app", "codex"}, {"key", "bbb222"}, {"account", "two"}, {"problem", "whatever"}, {"left", 40}}})},
                       {"accounts", json::array({{{"app", "codex"}, {"pool", "cli-a"}, {"key", "aaa111"}}, {{"app", "codex"}, {"pool", "cli-b"}, {"key", "bbb222"}}})}};
    f.database.transaction([&] { return f.pools.link(told); });
    REQUIRE(f.pools.linked("codex", "cli-a")->problem == "failed");
    REQUIRE(f.pools.linked("codex", "cli-a")->read_at == "2026-12-15T05:00:00.000Z");
    // Only the reasons that are known are taken.
    REQUIRE(f.pools.linked("codex", "cli-b")->problem.empty());
}
