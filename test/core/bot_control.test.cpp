// Tests for src/core/bot_control: the request queue through which sessions
// operate the bots another session hosts, the closed action list, the hold on
// removal wording, rate limiting and host selection.
#include "core/bot_control.hpp"
#include "core/removal_screen.hpp"
#include "core/settings.hpp"
#include "core/wake.hpp"
#include "test_support.hpp"

#include <set>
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
    acm::BotControl bots{database, events, time.clock()};
    acm::Session claude = join("claude");
    acm::Session codex = join("codex");
    acm::Session grok = join("grok");

    // A session that enrolled itself, the way an installed client does.
    acm::Session join(const std::string& client, const std::string& project = "prj_default") {
        const std::string token = "acm_" + acm::random_hex(24);
        if (project != "prj_default") {
            acm_test::insert_project(database, project);
        }
        identity.enroll(token, {{"client", client}, {"project_id", project}});
        return identity.authenticate(token);
    }

    json ask(const acm::Session& from, const std::string& text, const std::string& key, json extra = json::object()) {
        json args = {{"action", "ask"}, {"text", text}, {"idempotency_key", key}};
        args.update(extra);
        return bots.request(from, args);
    }

    std::int64_t stored() {
        acm::Statement row = database.query("SELECT COUNT(*) FROM bot_requests");
        row.step();
        return row.integer(0);
    }
};

}  // namespace

TEST_CASE("a request reaches the host when it listens and its result comes back once", "[bot][flow]") {
    Fixture f;
    const json asked = f.ask(f.claude, "summarize yesterday's run", "k-1");
    REQUIRE(asked.at("status") == "queued");
    REQUIRE(asked.at("host").at("session_id") == f.grok.session_id);
    // The requester can see that nobody is listening yet.
    REQUIRE(asked.at("host").at("last_listened_at").is_null());
    REQUIRE(f.bots.news(f.grok).at("waiting_for_you") == 1);
    REQUIRE(f.bots.news(f.claude).at("results").empty());

    const json taken = f.bots.pull(f.grok, json::object());
    REQUIRE(taken.at("requests").size() == 1);
    REQUIRE(taken.at("requests").at(0).at("status") == "taken");
    REQUIRE(taken.at("requests").at(0).at("text") == "summarize yesterday's run");
    REQUIRE(taken.at("requests").at(0).at("requester").at("session_id") == f.claude.session_id);
    REQUIRE(taken.at("unfinished").empty());
    // Asking again does not hand the same request out twice, but still shows it as open.
    const json again = f.bots.pull(f.grok, json::object());
    REQUIRE(again.at("requests").empty());
    REQUIRE(again.at("unfinished").size() == 1);

    const std::string id = asked.at("request_id");
    const json answered = f.bots.respond(f.grok, {{"request_id", id}, {"result", "3 jobs ran, all green"}});
    REQUIRE(answered.at("status") == "done");
    REQUIRE(answered.at("already_answered") == false);
    REQUIRE(f.bots.respond(f.grok, {{"request_id", id}, {"result", "something else"}}).at("already_answered") == true);
    // Only the host of a request may answer it.
    REQUIRE(error_code([&] { f.bots.respond(f.codex, {{"request_id", id}, {"result", "forged"}}); }) == "NOT_FOUND");

    // The requester hears the outcome exactly once at check-in, and can list it afterwards.
    const json news = f.bots.news(f.claude);
    REQUIRE(news.at("results").size() == 1);
    REQUIRE(news.at("results").at(0).at("result") == "3 jobs ran, all green");
    REQUIRE(f.bots.news(f.claude).at("results").empty());
    REQUIRE(f.bots.list(f.claude, json::object()).at("requests").at(0).at("status") == "done");
    REQUIRE(f.bots.list(f.codex, json::object()).at("requests").empty());

    // A failure is reported as such.
    const std::string second = f.ask(f.codex, "open the dashboard", "k-2").at("request_id");
    f.bots.pull(f.grok, json::object());
    REQUIRE(f.bots.respond(f.grok, {{"request_id", second}, {"ok", false}, {"result", "no dashboard bot"}})
                .at("status") == "failed");

    // Events say that something was asked and answered, never what.
    const std::string log = f.events.read_after(0, 100).dump();
    REQUIRE(log.contains("bot_request.created"));
    REQUIRE(log.contains("bot_request.taken"));
    REQUIRE(log.contains("bot_request.finished"));
    REQUIRE_FALSE(log.contains("summarize"));
    REQUIRE_FALSE(log.contains("all green"));
}

TEST_CASE("the action list is closed and removing a bot is not on it", "[bot][actions]") {
    Fixture f;
    const auto refuse = [&](json args) {
        args["idempotency_key"] = "k-" + acm::random_hex(4);
        return error_code([&] { f.bots.request(f.claude, args); });
    };
    REQUIRE(refuse({{"action", "delete_bot"}, {"bot", "helper"}}) == "ACTION_NOT_ALLOWED");
    REQUIRE(refuse({{"action", "remove"}, {"bot", "helper"}}) == "ACTION_NOT_ALLOWED");
    REQUIRE(refuse({{"action", "archive_bot"}, {"bot", "helper"}}) == "ACTION_NOT_ALLOWED");
    REQUIRE(refuse({{"action", "reboot"}}) == "ACTION_NOT_ALLOWED");
    REQUIRE(refuse({{"action", "send_to_bot"}, {"text", "no bot named"}}) == "INVALID_ARGUMENT");
    REQUIRE(refuse({{"action", "send_to_bot"}, {"bot", "helper"}}) == "INVALID_ARGUMENT");
    REQUIRE(refuse({{"action", "get_transcript"}}) == "INVALID_ARGUMENT");
    REQUIRE(refuse({{"action", "ask"}}) == "INVALID_ARGUMENT");
    REQUIRE(error_code([&] { f.bots.request(f.claude, {{"action", "list_bots"}}); }) == "INVALID_ARGUMENT");
    // The host cannot queue a request for itself.
    REQUIRE(error_code([&] { f.ask(f.grok, "note to self", "k-self"); }) == "INVALID_ARGUMENT");
    REQUIRE(f.stored() == 0);

    // What is on the list goes through, with the fields it needs.
    for (const json& args : {json{{"action", "list_bots"}}, json{{"action", "create_bot"}, {"bot", "reviewer"}},
                             json{{"action", "send_to_bot"}, {"bot", "reviewer"}, {"text", "check the diff"}},
                             json{{"action", "get_transcript"}, {"bot", "reviewer"}}}) {
        json complete = args;
        complete["idempotency_key"] = "ok-" + args.at("action").get<std::string>();
        REQUIRE(f.bots.request(f.claude, complete).at("status") == "queued");
    }
    REQUIRE(f.stored() == 4);
}

TEST_CASE("only a bot that is to be removed counts, not any removal in a text that names a bot", "[bot][hold]") {
    const auto asks = [](std::string_view text) { return acm::removal::asks_for_it(text); };
    for (const std::string_view text : {
             "delete the helper bot when done", "Please remove researcher-bot and tell me", "get rid of all agents",
             "deleteAgent researcher", "delete/remove the old bot", "delete research_bot", "Remove the old one, including the helper bot",
             "The helper bot is broken, delete it", "Stop the bot named x. Then remove it.", "The helper bot should be deleted",
             "Delete the following:\n- the csv\n- the helper bot", "remove yourself when you are done",
             "把 reviewer 这个子 bot 删除掉", "删除这个机器人", "请将 helper 机器人移除", "这个机器人没用了，删掉吧",
             "helper 机器人可以删掉了", "请注销你自己", "清空所有代理", "删除：\n1. 旧表\n2. helper 机器人", "把机器人 A 停掉，再删除它"}) {
        INFO(text);
        CHECK(asks(text));
    }
    for (const std::string_view text : {
             "[lead → Grok Bot] 核对 B2_REMOVE_FOLDERS.csv（309 条），现在不清任何东西。",
             "[lead → Grok Bot] 第 2 阶段：删除清单里的 309 个文件夹，完成后由你回报。",
             "Grok Bot 删除清单里的重复文件", "Grok Bot, please remove the duplicate files", "请 Grok Bot 将清单里的文件删除",
             "How many sub-bots do you have? Do not create, change or delete anything.",
             "remove both files at the bottom", "Ask the bot to check D:\\delete\\list.csv and a/remove/b", "remove duplicate rows from the csv",
             "The bot has finished. Remove items 3 and 4 from the list."}) {
        INFO(text);
        CHECK_FALSE(asks(text));
    }
}

TEST_CASE("wording that asks for a bot to be removed waits for the operator", "[bot][hold]") {
    Fixture f;
    const json english = f.ask(f.claude, "Please DELETE the bot named helper, it is not needed", "k-en");
    REQUIRE(english.at("status") == "held");
    REQUIRE_FALSE(english.at("hold_reason").is_null());
    // The same in Chinese: "ba helper zhe-ge ji-qi-ren shan-chu".
    const json chinese = f.ask(
        f.codex, "\xe6\x8a\x8a helper \xe8\xbf\x99\xe4\xb8\xaa\xe6\x9c\xba\xe5\x99\xa8\xe4\xba\xba\xe5\x88\xa0\xe9\x99\xa4", "k-zh");
    REQUIRE(chinese.at("status") == "held");
    const json to_bot = f.bots.request(f.claude, {{"action", "send_to_bot"},
                                                  {"bot", "helper"},
                                                  {"text", "remove yourself when you are done"},
                                                  {"idempotency_key", "k-self"}});
    REQUIRE(to_bot.at("status") == "held");
    // Removing something that is not a bot is ordinary work.
    REQUIRE(f.ask(f.claude, "remove duplicate rows from the csv", "k-rows").at("status") == "queued");

    // Held requests are not handed to the host.
    const json offered = f.bots.pull(f.grok, json::object());
    REQUIRE(offered.at("requests").size() == 1);
    REQUIRE(offered.at("requests").at(0).at("text") == "remove duplicate rows from the csv");
    REQUIRE(f.bots.admin_list().at(0).at("status") == "held");

    // The operator rejects one and releases another; both decisions are final.
    const std::string rejected = english.at("request_id");
    REQUIRE(f.bots.decide(rejected, false).at("status") == "rejected");
    REQUIRE(f.bots.decide(rejected, true).at("status") == "rejected");
    const json told = f.bots.news(f.claude);
    REQUIRE(told.at("results").size() == 1);
    REQUIRE(told.at("results").at(0).at("status") == "rejected");
    const std::string released = chinese.at("request_id");
    REQUIRE(f.bots.decide(released, true).at("status") == "queued");
    REQUIRE(f.bots.pull(f.grok, json::object()).at("requests").at(0).at("request_id") == released);
    REQUIRE(error_code([&] { f.bots.decide("brq_missing", true); }) == "NOT_FOUND");
    REQUIRE(error_code([&] { f.bots.respond(f.grok, {{"request_id", rejected}, {"result", "x"}}); }) == "REQUEST_CLOSED");
}

TEST_CASE("bot requests are rate limited and a repeated key is the same request", "[bot][limits]") {
    Fixture f;
    acm::set_message_limits(f.database, {3, 100, 600});
    const json first = f.ask(f.claude, "one", "k-1");
    f.ask(f.claude, "two", "k-2");
    f.ask(f.claude, "three", "k-3");
    try {
        f.ask(f.claude, "four", "k-4");
        FAIL("the fourth request within a minute must be refused");
    } catch (const acm::ControlError& error) {
        REQUIRE(error.code() == "RATE_LIMITED");
        REQUIRE(error.details().at("limit") == 3);
        REQUIRE(error.details().at("window_seconds") == 60);
        REQUIRE(error.details().at("retry_after_seconds").get<std::int64_t>() >= 1);
        REQUIRE(error.details().at("retry_after_seconds").get<std::int64_t>() <= 60);
    }
    REQUIRE(f.stored() == 3);
    // A retry of an earlier request is not a new one, so it is not limited.
    const json replay = f.ask(f.claude, "one", "k-1");
    REQUIRE(replay.at("request_id") == first.at("request_id"));
    REQUIRE(replay.at("idempotent_replay") == true);
    // Another session has its own allowance, and the window passes.
    REQUIRE_NOTHROW(f.ask(f.codex, "from codex", "k-1"));
    f.time.advance(std::chrono::seconds(61));
    REQUIRE_NOTHROW(f.ask(f.claude, "four", "k-4"));

    // The bot host starts without limits: it answers for everyone and may ask as often as it needs.
    REQUIRE(f.grok.rate_exempt);
    REQUIRE_FALSE(f.claude.rate_exempt);
    f.bots.pull(f.codex, json::object());
    for (int index = 0; index < 10; ++index) {
        REQUIRE_NOTHROW(f.ask(f.grok, "from the host " + std::to_string(index), "g-" + std::to_string(index),
                              {{"host_session_id", f.codex.session_id}}));
    }
}

TEST_CASE("a request goes to the session that hosts bots", "[bot][host]") {
    Fixture f;
    const auto second_grok = f.join("grok");
    const auto elsewhere = f.join("grok", "prj_other");
    // Two candidates and neither has listened: the requester has to choose.
    REQUIRE(error_code([&] { f.ask(f.claude, "who are you", "k-1"); }) == "NO_BOT_HOST");
    REQUIRE(f.ask(f.claude, "who are you", "k-1", {{"host_session_id", second_grok.session_id}})
                .at("host")
                .at("session_id") == second_grok.session_id);
    REQUIRE(error_code([&] { f.ask(f.claude, "x", "k-2", {{"host_session_id", elsewhere.session_id}}); }) ==
            "INVALID_RECIPIENT");
    REQUIRE(error_code([&] { f.ask(f.claude, "x", "k-3", {{"host_session_id", "ses_missing"}}); }) ==
            "INVALID_RECIPIENT");

    // Once one of them listens, it is the host by default.
    f.bots.pull(f.grok, json::object());
    const json routed = f.ask(f.claude, "status please", "k-4");
    REQUIRE(routed.at("host").at("session_id") == f.grok.session_id);
    REQUIRE_FALSE(routed.at("host").at("last_listened_at").is_null());
    // Any session may serve as a host; it is a role taken by listening, not a vendor.
    f.bots.pull(f.codex, json::object());
    REQUIRE(error_code([&] { f.ask(f.claude, "ambiguous now", "k-5"); }) == "NO_BOT_HOST");

    // Without any host the request is refused instead of waiting forever.
    Fixture empty;
    empty.identity.revoke_session(empty.grok.session_id);
    REQUIRE(error_code([&] { empty.ask(empty.claude, "anyone", "k-1"); }) == "NO_BOT_HOST");
}

TEST_CASE("a check-in hands out a bounded part of the finished requests and says that more wait", "[bot][bounds]") {
    Fixture f;
    acm::set_message_limits(f.database, {.per_minute = 0, .per_hour = 0, .duplicate_window_seconds = 0, .urgent_per_hour = 0});
    // Seven requests, each with a long question and a long answer (in characters of three bytes).
    std::string wide;
    for (int i = 0; i < 6000; ++i) {
        wide += "\xE4\xB8\xAD";
    }
    std::vector<std::string> ids;
    for (int i = 0; i < 7; ++i) {
        ids.push_back(f.ask(f.claude, "question " + std::to_string(i) + " " + wide.substr(0, 900), "b-" + std::to_string(i)).at("request_id"));
    }
    f.bots.pull(f.grok, {{"limit", 20}});
    for (int i = 0; i < 7; ++i) {
        f.bots.respond(f.grok, {{"request_id", ids[i]}, {"result", "answer " + std::to_string(i) + " " + wide}});
    }
    // The oldest five, each cut where a character ends, all of them within the bound; two wait.
    const json first = f.bots.news(f.claude);
    REQUIRE(first.at("results").size() == acm::BotControl::kNewsListed);
    REQUIRE(first.at("more") == 2);
    std::size_t total = 0;
    for (const auto& entry : first.at("results")) {
        const std::string result = entry.at("result");
        REQUIRE(entry.at("result_cut") == true);
        REQUIRE(result.size() <= acm::BotControl::kNewsResultBytes + 48);
        REQUIRE(result.contains("bot_requests has the rest"));
        // Of its own question only enough to know which one it was.
        REQUIRE(entry.at("text_cut") == true);
        REQUIRE(entry.at("text").get<std::string>().size() <= acm::BotControl::kNewsAskedBytes + 48);
        total += result.size();
    }
    // The bound, and at most a beginning of each one that no longer fits.
    REQUIRE(total <= acm::BotControl::kNewsTotalBytes + acm::BotControl::kNewsListed * (acm::BotControl::kNewsLeastBytes + 48));
    std::set<std::string> handed;
    for (const auto& entry : first.at("results")) {
        handed.insert(entry.at("request_id").get<std::string>());
    }
    // Listing one request in full marks that one as seen, not the ones the list did not hold.
    const json listed = f.bots.list(f.claude, {{"limit", 1}});
    REQUIRE(listed.at("requests").size() == 1);
    REQUIRE(listed.at("requests").at(0).at("result").get<std::string>().size() > 18000);
    const bool was_new = handed.insert(listed.at("requests").at(0).at("request_id").get<std::string>()).second;
    const json second = f.bots.news(f.claude);
    REQUIRE(second.at("results").size() == (was_new ? 1u : 2u));
    REQUIRE(second.at("more") == 0);
    for (const auto& entry : second.at("results")) {
        REQUIRE(handed.insert(entry.at("request_id").get<std::string>()).second);
    }
    // Each of the seven was handed out once.
    REQUIRE(handed == std::set<std::string>(ids.begin(), ids.end()));
    REQUIRE(f.bots.news(f.claude).at("results").empty());
}

TEST_CASE("a shortened request id is taken when only one request of the host starts with it", "[bot][respond]") {
    Fixture f;
    const std::string id = f.ask(f.claude, "fetch the stations", "k-short").at("request_id");
    f.bots.pull(f.grok, json::object());
    // As summaries write them: "brq_" and 8 more, or the 8 alone.
    REQUIRE(f.bots.respond(f.grok, {{"request_id", id.substr(0, 12)}, {"result", "done"}}).at("request_id") == id);
    const std::string other = f.ask(f.claude, "fetch the soils", "k-short-2").at("request_id");
    f.bots.pull(f.grok, json::object());
    REQUIRE(f.bots.respond(f.grok, {{"request_id", other.substr(4, 8)}, {"result", "done"}}).at("status") == "done");
    // Too short to say which, or matching nothing: the error lists the open ones, whole.
    const std::string open = f.ask(f.claude, "fetch the forcing", "k-short-3").at("request_id");
    f.bots.pull(f.grok, json::object());
    try {
        f.bots.respond(f.grok, {{"request_id", "brq_zz"}, {"result", "x"}});
        FAIL("a request id that matches nothing was taken");
    } catch (const acm::ControlError& error) {
        REQUIRE(error.code() == "NOT_FOUND");
        REQUIRE(error.details().at("open_requests") == json::array({open}));
    }
    // Someone else's request is still not answerable, shortened or not.
    REQUIRE(error_code([&] { f.bots.respond(f.codex, {{"request_id", open.substr(0, 12)}, {"result", "x"}}); }) ==
            "NOT_FOUND");
}

TEST_CASE("progress on a long request reaches the requester and keeps it from being overdue", "[bot][progress]") {
    Fixture f;
    const std::string id = f.ask(f.claude, "download five years of forcing", "k-long").at("request_id");
    f.bots.pull(f.grok, json::object());
    const json reported =
        f.bots.respond(f.grok, {{"request_id", id}, {"final", false}, {"result", "2 of 5 years on Drive"}});
    REQUIRE(reported.at("status") == "taken");
    REQUIRE(reported.at("progress") == "2 of 5 years on Drive");
    // The requester sees the latest report once; it is no result.
    json news = f.bots.news(f.claude);
    REQUIRE(news.at("progress").size() == 1);
    REQUIRE(news.at("progress").at(0).at("progress") == "2 of 5 years on Drive");
    REQUIRE(news.at("results").empty());
    REQUIRE(f.bots.news(f.claude).at("progress").empty());

    // Nothing for two hours after the last report: overdue, said once.
    f.time.advance(std::chrono::minutes(119));
    REQUIRE(f.bots.news(f.claude).at("overdue").empty());
    f.time.advance(std::chrono::minutes(2));
    news = f.bots.news(f.claude);
    REQUIRE(news.at("overdue").size() == 1);
    REQUIRE(news.at("overdue").at(0).at("request_id") == id);
    REQUIRE(f.bots.news(f.claude).at("overdue").empty());

    // The result closes it as before.
    REQUIRE(f.bots.respond(f.grok, {{"request_id", id}, {"result", "all 5 years on Drive"}}).at("status") == "done");
    REQUIRE(f.bots.news(f.claude).at("results").at(0).at("result") == "all 5 years on Drive");
}

TEST_CASE("a pull does not take work already in a wake signal", "[bot][pull]") {
    Fixture f;
    acm::WakeHooks wake{f.database, f.events, f.time.clock()};
    wake.set(f.grok.session_id, {{"url", "https://example.test/hook"}, {"key", "test"}, {"include_text", true}});
    const std::string id = f.ask(f.claude, "check the map", "first").at("request_id");
    const json signal = wake.claim().at("signals").at(0);
    REQUIRE(signal.at("body").at("requests").at(0).at("request_id") == id);

    SECTION("a later request can be taken while the first is on its way") {
        f.time.advance(std::chrono::seconds(1));
        const std::string other = f.ask(f.claude, "check the table", "second").at("request_id");
        const json pulled = f.bots.pull(f.grok, {{"limit", 1}});
        REQUIRE(pulled.at("requests").at(0).at("request_id") == other);
        wake.report({{"attempt_id", signal.at("attempt_id")}, {"ok", true}});
        const json again = f.bots.pull(f.grok, json::object());
        REQUIRE(again.at("requests").empty());
        REQUIRE(again.at("unfinished").size() == 2);
    }
    SECTION("a refusal releases the request") {
        REQUIRE(f.bots.pull(f.grok, json::object()).at("requests").empty());
        wake.report({{"attempt_id", signal.at("attempt_id")}, {"ok", false}});
        REQUIRE(f.bots.pull(f.grok, json::object()).at("requests").at(0).at("request_id") == id);
    }
    SECTION("a lost report does not strand the request") {
        f.time.advance(std::chrono::seconds(acm::WakeHooks::kLostAfterSeconds - 1));
        REQUIRE(f.bots.pull(f.grok, json::object()).at("requests").empty());
        f.time.advance(std::chrono::seconds(1));
        REQUIRE(f.bots.pull(f.grok, json::object()).at("requests").at(0).at("request_id") == id);
    }
}

TEST_CASE("a withdrawal follows a wake signal accepted after cancellation", "[bot][withdraw]") {
    Fixture f;
    acm::WakeHooks wake{f.database, f.events, f.time.clock()};
    wake.set(f.grok.session_id, {{"url", "https://example.test/hook"}, {"key", "test"}, {"include_text", true}});
    const std::string id = f.ask(f.claude, "check the map", "first").at("request_id");
    const json signal = wake.claim().at("signals").at(0);
    REQUIRE(signal.at("body").at("requests").at(0).at("request_id") == id);

    SECTION("a withdrawal during delivery reaches the host once after acceptance") {
        f.bots.request(f.claude, {{"withdraw", id}});
        REQUIRE_FALSE(f.bots.pull(f.grok, json::object()).contains("withdrawn"));
        wake.report({{"attempt_id", signal.at("attempt_id")}, {"ok", true}});
        REQUIRE(f.bots.pull(f.grok, json::object()).at("withdrawn").at(0).at("request_id") == id);
        REQUIRE_FALSE(f.bots.pull(f.grok, json::object()).contains("withdrawn"));
    }
    SECTION("a withdrawal during a refused delivery needs no notice") {
        f.bots.operator_withdraw(id);
        wake.report({{"attempt_id", signal.at("attempt_id")}, {"ok", false}});
        REQUIRE_FALSE(f.bots.pull(f.grok, json::object()).contains("withdrawn"));
    }
}

TEST_CASE("listing an operator withdrawal leaves only unlisted results for check-in", "[bot][withdraw]") {
    Fixture f;
    const std::string first = f.ask(f.claude, "check the map", "map").at("request_id");
    f.time.advance(std::chrono::seconds(1));
    const std::string second = f.ask(f.claude, "check the table", "table").at("request_id");
    f.bots.pull(f.grok, json::object());
    f.bots.operator_withdraw(first);
    f.bots.operator_withdraw(second);
    const json listed = f.bots.list(f.claude, {{"limit", 1}});
    REQUIRE(listed.at("requests").at(0).at("request_id") == second);
    REQUIRE(listed.at("requests").at(0).at("status") == "withdrawn");
    const json news = f.bots.news(f.claude);
    REQUIRE(news.at("results").size() == 1);
    REQUIRE(news.at("results").at(0).at("request_id") == first);
    REQUIRE(f.bots.pull(f.grok, json::object()).at("withdrawn").size() == 2);
}

TEST_CASE("a requester can withdraw an open request and the host is told once", "[bot][withdraw]") {
    Fixture f;
    // Withdrawn while still queued: the host never had it, so it is not told.
    const std::string queued = f.ask(f.claude, "never taken", "k-withdraw-queued").at("request_id");
    REQUIRE(f.bots.request(f.claude, {{"withdraw", queued}}).at("status") == "withdrawn");
    const std::string id = f.ask(f.claude, "obsolete work", "k-withdraw").at("request_id");
    REQUIRE(f.bots.pull(f.grok, json::object()).at("requests").size() == 1);
    const json withdrawn = f.bots.request(f.claude, {{"withdraw", id.substr(4, 8)}, {"reason", "superseded"}});
    REQUIRE(withdrawn.at("status") == "withdrawn");
    REQUIRE(withdrawn.at("withdraw_reason") == "superseded");
    REQUIRE(f.bots.news(f.claude).at("results").empty());
    REQUIRE(f.bots.news(f.claude).at("overdue").empty());
    REQUIRE(error_code([&] { f.bots.request(f.codex, {{"withdraw", id}}); }) == "NOT_FOUND");
    // Taken, then withdrawn: the host is told once, so it stops working on it.
    const json pulled = f.bots.pull(f.grok, json::object());
    REQUIRE(pulled.at("requests").empty());
    REQUIRE(pulled.at("unfinished").empty());
    REQUIRE(pulled.at("withdrawn").size() == 1);
    REQUIRE(pulled.at("withdrawn").at(0).at("request_id") == id);
    REQUIRE(f.bots.pull(f.grok, json::object()).contains("withdrawn") == false);
    REQUIRE(error_code([&] { f.bots.respond(f.grok, {{"request_id", id}, {"result", "too late"}}); }) ==
            "REQUEST_CLOSED");
    const std::string event_log = f.events.read_after(0, 100).dump();
    REQUIRE(event_log.contains("bot_request.withdrawn"));
    REQUIRE_FALSE(event_log.contains("obsolete work"));

    const std::string finished = f.ask(f.claude, "already answered", "k-finished").at("request_id");
    f.bots.pull(f.grok, json::object());
    f.bots.respond(f.grok, {{"request_id", finished}, {"result", "done"}});
    const json unchanged = f.bots.request(f.claude, {{"withdraw", finished}});
    REQUIRE(unchanged.at("status") == "done");
    REQUIRE(unchanged.at("already_finished") == true);

    const std::string operator_id = f.ask(f.claude, "operator cancellation", "k-operator").at("request_id");
    f.bots.pull(f.grok, json::object());
    REQUIRE(f.bots.operator_withdraw(operator_id, "operator cleanup").at("status") == "withdrawn");
    REQUIRE(f.bots.pull(f.grok, json::object()).at("withdrawn").size() == 1);
    // The requester did not withdraw it itself, so it hears that the operator did, once.
    const auto heard = [&] {
        const json news = f.bots.news(f.claude);
        for (const auto& entry : news.at("results")) {
            if (entry.at("request_id") == operator_id) {
                return entry;
            }
        }
        return json();
    };
    const json told = heard();
    REQUIRE(told.at("status") == "withdrawn");
    REQUIRE(told.at("withdraw_reason") == "operator cleanup");
    REQUIRE(heard().is_null());
}

TEST_CASE("the withdrawal migration keeps existing bot request rows", "[bot][migration]") {
    acm_test::TempStore store;
    acm_test::FakeClock time;
    std::string request_id;
    int before_withdrawal_migration = 0;
    {
        acm::Database database{store.path()};
        acm::EventLog events{database, time.clock()};
        acm::Identity identity{database, events, time.clock()};
        const auto enroll = [&](const char* client) {
            const std::string token = "acm_" + acm::random_hex(24);
            identity.enroll(token, {{"client", client}, {"project_id", "prj_default"}});
            return identity.authenticate(token);
        };
        const acm::Session requester = enroll("claude");
        const acm::Session host = enroll("grok");
        request_id = "brq_legacy_row";
        database.execute("DROP INDEX bot_requests_by_host");
        database.execute("DROP INDEX bot_requests_by_requester");
        database.execute("DROP TABLE bot_requests");
        database.script(R"sql(
            CREATE TABLE bot_requests (
                request_id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL REFERENCES projects(project_id),
                requester_session_id TEXT NOT NULL REFERENCES agent_sessions(session_id),
                host_session_id TEXT NOT NULL REFERENCES agent_sessions(session_id),
                action TEXT NOT NULL,
                bot TEXT,
                text TEXT,
                status TEXT NOT NULL CHECK (status IN ('held', 'queued', 'taken', 'done', 'failed', 'rejected')),
                hold_reason TEXT,
                result TEXT,
                idempotency_key TEXT NOT NULL,
                seen_by_requester INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                taken_at TEXT,
                finished_at TEXT,
                delivery_attempt_id INTEGER,
                overdue_told INTEGER NOT NULL DEFAULT 0,
                progress TEXT,
                progress_at TEXT,
                progress_seen INTEGER NOT NULL DEFAULT 1,
                UNIQUE (requester_session_id, idempotency_key)
            );
            CREATE INDEX bot_requests_by_host ON bot_requests (host_session_id, status, created_at);
            CREATE INDEX bot_requests_by_requester ON bot_requests (requester_session_id, created_at);
        )sql");
        database.execute(
            "INSERT INTO bot_requests (request_id, project_id, requester_session_id, host_session_id, action, text, "
            "status, idempotency_key, created_at) VALUES (?, 'prj_default', ?, ?, 'ask', 'legacy text', 'queued', "
            "'legacy-key', '2026-12-19T00:00:00.000Z')",
            request_id, requester.session_id, host.session_id);
        // 040 is the withdrawal migration; what 041 made is taken away, so that both run again.
        for (const char* table : {"place_vouches", "place_log", "places"}) {
            database.execute(std::string{"DROP TABLE "} + table);
        }
        before_withdrawal_migration = 39;
        database.execute("PRAGMA user_version = " + std::to_string(before_withdrawal_migration));
    }
    acm::Database reopened{store.path()};
    REQUIRE(reopened.schema_version() > before_withdrawal_migration);
    acm::Statement row = reopened.query(
        "SELECT request_id, text, status, requester_session_id, host_session_id FROM bot_requests WHERE request_id = ?",
        request_id);
    REQUIRE(row.step());
    REQUIRE(row.text(0) == request_id);
    REQUIRE(row.text(1) == "legacy text");
    REQUIRE(row.text(2) == "queued");
}
