// Tests for src/core/wake: when a wake signal is due for a session that has to
// be told from outside that work is waiting, what it carries, and that the key
// never appears in what the operator reads back.
#include "core/bot_control.hpp"
#include "core/conversation.hpp"
#include "core/message.hpp"
#include "core/wake.hpp"
#include "test_support.hpp"

#include <catch2/catch_test_macros.hpp>

#include <algorithm>

using acm::json;
using acm_test::error_code;

namespace {

constexpr const char* kUrl = "https://hooks.example.test/routines/r_1";
constexpr const char* kKey = "wk_secret_value_0123456789";
constexpr std::int64_t kInterval = acm::WakeHooks::kMinIntervalSeconds;
constexpr std::int64_t kRepeat = acm::WakeHooks::kRepeatSeconds;
constexpr std::int64_t kListening = acm::WakeHooks::kListeningSeconds;

struct Fixture {
    acm_test::TempStore store;
    acm_test::FakeClock time;
    acm::Database database{store.path()};
    acm::EventLog events{database, time.clock()};
    acm::Identity identity{database, events, time.clock()};
    acm::BotControl bots{database, events, time.clock()};
    acm::WakeHooks wake{database, events, time.clock()};
    acm::Session claude = join("claude");
    acm::Session grok = join("grok");
    int next_key = 0;

    acm::Session join(const std::string& client) {
        const std::string token = "acm_" + acm::random_hex(24);
        identity.enroll(token, {{"client", client}});
        return identity.authenticate(token);
    }

    void queue_work() {
        bots.request(claude, {{"action", "ask"}, {"text", "confidential instruction"}, {"idempotency_key", "k-" + std::to_string(++next_key)}});
    }

    json signals() { return wake.claim().at("signals"); }
    void pass(std::int64_t seconds) { time.advance(std::chrono::seconds(seconds)); }
    void accept(const json& due) { wake.report({{"attempt_id", due.at(0).at("attempt_id")}, {"ok", true}, {"http_status", 200}}); }
};

}  // namespace

TEST_CASE("new work is announced to a session that is not listening", "[wake][due]") {
    Fixture f;
    // No hook: nothing to send, whatever is waiting.
    f.queue_work();
    REQUIRE(f.signals().empty());

    // No budget here: this is about when a signal is due at all.
    const json hook = f.wake.set(f.grok.session_id, {{"url", kUrl}, {"key", kKey}, {"max_per_hour", 0}, {"max_per_day", 0}});
    REQUIRE(hook.at("enabled") == true);
    REQUIRE(hook.at("has_key") == true);
    REQUIRE(hook.at("include_text") == false);

    const json due = f.signals();
    REQUIRE(due.size() == 1);
    REQUIRE(due.at(0).at("session_id") == f.grok.session_id);
    REQUIRE(due.at(0).at("url") == kUrl);
    REQUIRE(due.at(0).at("key") == kKey);
    // The body says that work waits and how much; it never says what.
    REQUIRE(due.at(0).at("body") == json{{"source", "acm"}, {"pending_requests", 1}, {"unread_direct_messages", 0}});
    REQUIRE_FALSE(due.dump().contains("confidential"));
    // Claiming counts as the attempt: asking again does not repeat it.
    REQUIRE(f.signals().empty());
    f.accept(due);
    REQUIRE(f.wake.list().at(0).at("last_status") == "ok");
    REQUIRE_FALSE(f.wake.list().at(0).at("last_ok_at").is_null());

    // More work a moment later is announced too, once the short merging interval has passed.
    f.pass(1);
    f.queue_work();
    REQUIRE(f.signals().empty());
    f.pass(kInterval);
    const json more = f.signals();
    REQUIRE(more.size() == 1);
    REQUIRE(more.at(0).at("body").at("pending_requests") == 2);

    // Nothing new: the same announcement is not repeated until the repeat time has passed.
    f.pass(kInterval + 1);
    REQUIRE(f.signals().empty());
    f.pass(kRepeat - kInterval - 2);
    REQUIRE(f.signals().empty());
    f.pass(2);
    REQUIRE(f.signals().size() == 1);

    // Once the session listens it sees the work itself, so no signal is sent.
    f.pass(kInterval + 1);
    f.bots.pull(f.grok, json::object());
    f.queue_work();
    f.pass(kInterval + 1);
    REQUIRE(f.signals().empty());
    // It stopped listening and that work is still queued: it is announced.
    f.pass(kListening);
    REQUIRE(f.signals().size() == 1);

    // With nothing waiting there is nothing to signal, however long it takes.
    f.bots.pull(f.grok, json::object());
    f.pass(kRepeat * 3);
    REQUIRE(f.signals().empty());
}

TEST_CASE("without a budget every piece of work is announced, and a refused signal is retried later", "[wake][limits]") {
    Fixture f;
    f.wake.set(f.grok.session_id, {{"url", kUrl}, {"key", kKey}, {"max_per_hour", 0}, {"max_per_day", 0}});
    // Forty pieces of work in under eight minutes, nobody listening, no budget set: forty signals.
    int sent = 0;
    for (int round = 0; round < 40; ++round) {
        f.queue_work();
        f.pass(kInterval + 1);
        const json due = f.signals();
        if (!due.empty()) {
            ++sent;
            f.accept(due);
        }
    }
    REQUIRE(sent == 40);
    REQUIRE(f.wake.list().at(0).at("attempts") == 40);

    // A refusal is recorded with its reason and is not hammered: the next try waits for the repeat time.
    f.queue_work();
    f.pass(kInterval + 1);
    const json refused = f.signals();
    f.wake.report({{"attempt_id", refused.at(0).at("attempt_id")}, {"ok", false}, {"http_status", 401}, {"detail", "HTTP 401"}});
    const json hook = f.wake.list().at(0);
    REQUIRE(hook.at("last_status") == "failed");
    REQUIRE(hook.at("last_detail") == "HTTP 401");
    f.pass(kInterval + 1);
    REQUIRE(f.signals().empty());
    f.pass(kRepeat);
    const json again = f.signals();
    REQUIRE(again.size() == 1);

    // A report for an attempt that was already settled changes nothing.
    f.accept(again);
    REQUIRE(f.wake.report({{"attempt_id", again.at(0).at("attempt_id")}, {"ok", false}}).at("last_status") == "ok");
    REQUIRE(error_code([&] { f.wake.report({{"attempt_id", 99999}, {"ok", true}}); }) == "NOT_FOUND");
}

TEST_CASE("a signal the network swallowed is tried again until it gets through", "[wake][retry]") {
    Fixture f;
    f.wake.set(f.grok.session_id, {{"url", kUrl}, {"key", kKey}});
    f.queue_work();
    const std::int64_t base = acm::WakeHooks::kRetryBaseSeconds;
    const auto lose = [&](const json& due, const char* why) {
        f.wake.report({{"attempt_id", due.at(0).at("attempt_id")}, {"ok", false}, {"detail", why}});
    };
    lose(f.signals(), "UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error");
    // Soon at first, twice as long each time, never longer than the repeat time, and never giving up.
    for (const std::int64_t wait : {base, base * 2, base * 4, base * 8, base * 16, base * 32, base * 64}) {
        const std::int64_t expected = std::min(wait, kRepeat);
        f.pass(expected - 1);
        REQUIRE(f.signals().empty());
        f.pass(1);
        const json retry = f.signals();
        REQUIRE(retry.size() == 1);
        // The same signal as before: counts only, nothing new to say.
        REQUIRE(retry.at(0).at("body").at("pending_requests") == 1);
        lose(retry, "ECONNRESET: socket hang up");
    }
    // Through at last: the count starts over, so the next loss is retried soon again.
    f.pass(kRepeat);
    f.accept(f.signals());
    f.queue_work();
    f.pass(kInterval + 1);
    lose(f.signals(), "ETIMEDOUT");
    f.pass(base - 1);
    REQUIRE(f.signals().empty());
    f.pass(1);
    REQUIRE(f.signals().size() == 1);
    // Once the work is gone there is nothing to retry.
    f.bots.pull(f.grok, json::object());
    f.pass(kRepeat * 2);
    REQUIRE(f.signals().empty());
}

TEST_CASE("the operator configures, tests, disables and removes a hook without ever reading the key", "[wake][operator]") {
    Fixture f;
    // The address must be encrypted unless it is on this machine.
    REQUIRE(error_code([&] { f.wake.set(f.grok.session_id, {{"url", "http://hooks.example.test/x"}, {"key", kKey}}); }) ==
            "INVALID_ARGUMENT");
    REQUIRE(error_code([&] { f.wake.set(f.grok.session_id, {{"url", "ftp://x"}, {"key", kKey}}); }) == "INVALID_ARGUMENT");
    REQUIRE(error_code([&] { f.wake.set(f.grok.session_id, {{"url", kUrl}}); }) == "INVALID_ARGUMENT");
    REQUIRE(error_code([&] { f.wake.set("ses_missing", {{"url", kUrl}, {"key", kKey}}); }) == "NOT_FOUND");
    REQUIRE_NOTHROW(f.wake.set(f.claude.session_id, {{"url", "http://127.0.0.1:9/hook"}, {"key", kKey}}));
    f.wake.remove(f.claude.session_id);

    f.wake.set(f.grok.session_id, {{"url", kUrl}, {"key", kKey}});
    // Nothing the operator reads back, and no event, contains the key or the address.
    REQUIRE_FALSE(f.wake.list().dump().contains(kKey));
    const std::string log = f.events.read_after(0, 100).dump();
    REQUIRE_FALSE(log.contains(kKey));
    REQUIRE_FALSE(log.contains("hooks.example.test"));

    // A test signal goes out with no work waiting, once, and does not wait for any interval.
    REQUIRE(f.signals().empty());
    f.wake.request_test(f.grok.session_id);
    const json test = f.signals();
    REQUIRE(test.size() == 1);
    REQUIRE(test.at(0).at("body").at("test") == true);
    REQUIRE(f.signals().empty());
    f.wake.request_test(f.grok.session_id);
    REQUIRE(f.signals().size() == 1);

    // Changing the address keeps the key; disabling stops signals.
    f.pass(kInterval + 1);
    const json moved = f.wake.set(f.grok.session_id, {{"url", "https://hooks.example.test/routines/r_2"}, {"enabled", false}});
    REQUIRE(moved.at("url") == "https://hooks.example.test/routines/r_2");
    f.queue_work();
    REQUIRE(f.signals().empty());
    f.wake.set(f.grok.session_id, {{"url", "https://hooks.example.test/routines/r_2"}, {"enabled", true}});
    const json resumed = f.signals();
    REQUIRE(resumed.at(0).at("key") == kKey);
    REQUIRE(resumed.at(0).at("url") == "https://hooks.example.test/routines/r_2");

    // A revoked session is never signalled; removing the hook is final and repeatable.
    f.pass(kRepeat + 1);
    f.identity.revoke_session(f.grok.session_id);
    REQUIRE(f.signals().empty());
    f.wake.remove(f.grok.session_id);
    REQUIRE_NOTHROW(f.wake.remove(f.grok.session_id));
    REQUIRE(f.wake.list().empty());
    REQUIRE(error_code([&] { f.wake.request_test(f.grok.session_id); }) == "NOT_FOUND");
}

TEST_CASE("with delivery switched on the signal carries the instructions and takes them once accepted", "[wake][delivery]") {
    Fixture f;
    const json hook = f.wake.set(f.grok.session_id, {{"url", kUrl}, {"key", kKey}, {"include_text", true}});
    REQUIRE(hook.at("include_text") == true);
    f.queue_work();
    // A moment later, so that "oldest first" is decided by time and not by the random ids.
    f.pass(1);
    f.bots.request(f.claude, {{"action", "send_to_bot"}, {"bot", "reviewer"}, {"text", "check the diff"}, {"idempotency_key", "k-bot"}});

    const json due = f.signals();
    REQUIRE(due.size() == 1);
    const json& body = due.at(0).at("body");
    REQUIRE(body.at("pending_requests") == 2);
    REQUIRE(body.at("requests").size() == 2);
    REQUIRE(body.at("requests").at(0).at("action") == "ask");
    REQUIRE(body.at("requests").at(0).at("text") == "confidential instruction");
    REQUIRE(body.at("requests").at(0).at("from") == "Claude (claude-desktop)");
    REQUIRE(body.at("requests").at(1).at("bot") == "reviewer");
    // The other side has not answered yet, so nothing counts as delivered.
    REQUIRE(f.bots.list(f.claude, json::object()).at("requests").at(0).at("status") == "queued");

    // Refused: the requests stay queued and go out again once the repeat time has passed.
    f.wake.report({{"attempt_id", due.at(0).at("attempt_id")}, {"ok", false}, {"http_status", 500}});
    REQUIRE(f.bots.list(f.claude, json::object()).at("requests").at(0).at("status") == "queued");
    f.pass(kRepeat + 1);
    const json again = f.signals();
    REQUIRE(again.at(0).at("body").at("requests").size() == 2);

    // Accepted: the bot has them. They are taken, are not signalled again, and the
    // host still sees them as unanswered when it next listens.
    f.accept(again);
    for (const auto& request : f.bots.list(f.claude, json::object()).at("requests")) {
        REQUIRE(request.at("status") == "taken");
    }
    f.pass(kRepeat + 1);
    REQUIRE(f.signals().empty());
    const json open = f.bots.pull(f.grok, json::object());
    REQUIRE(open.at("requests").empty());
    REQUIRE(open.at("unfinished").size() == 2);
    const std::string id = open.at("unfinished").at(0).at("request_id");
    REQUIRE(f.bots.respond(f.grok, {{"request_id", id}, {"result", "done"}}).at("status") == "done");

    // Switched off again, the signal goes back to counts only.
    f.wake.set(f.grok.session_id, {{"url", kUrl}, {"include_text", false}});
    f.pass(kListening + kInterval);
    f.queue_work();
    const json plain = f.signals();
    REQUIRE(plain.size() == 1);
    REQUIRE_FALSE(plain.at(0).at("body").contains("requests"));
}

TEST_CASE("removing a hook in flight keeps the receipt for the work it carried", "[wake][delivery]") {
    Fixture f;
    const auto& host = f.grok.session_id;
    f.wake.set(host, {{"url", kUrl}, {"key", kKey}, {"include_text", true}});
    f.queue_work();
    const json due = f.signals();
    REQUIRE(due.at(0).at("body").at("requests").size() == 1);
    f.wake.remove(host);
    REQUIRE_NOTHROW(f.accept(due));
    REQUIRE(f.wake.find(host).is_null());
    REQUIRE(f.bots.list(f.claude, json::object()).at("requests").at(0).at("status") == "taken");
    f.pass(acm::WakeHooks::kLostAfterSeconds + 1);
    REQUIRE(f.wake.set(host, {{"url", kUrl}, {"key", kKey}}).at("sent_last_hour") == 1);
    REQUIRE(f.signals().empty());
}

TEST_CASE("only work the recipient can still act on wakes it", "[wake][due]") {
    Fixture f;
    acm::Conversations conversations{f.database, f.events, f.time.clock()};
    acm::Messages messages{f.database, f.events, conversations, f.time.clock()};
    const auto& host = f.grok.session_id;
    f.wake.set(host, {{"url", kUrl}, {"key", kKey}});
    const json pair = conversations.direct(f.claude, host);
    const std::string id = pair.at("conversation_id");
    const json sent = messages.send(f.claude, {{"conversation_id", id}, {"body", "check this"},
                                               {"urgent", true}, {"idempotency_key", "check"}});
    SECTION("withdrawn before the first signal") {
        messages.acknowledge(f.claude, {{"message_id", sent.at("message_id")}});
    }
    SECTION("resolved before the first signal") {
        conversations.compact(nullptr, {{"conversation_id", id}, {"resolve", {1}}}, "operator");
    }
    SECTION("the reader lost membership before the reminder") {
        messages.unread(f.grok, id, 10);
        conversations.set_members(id, {{"expected_version", pair.at("config_version")},
                                        {"members", {{{"session_id", f.claude.session_id}}}}});
    }
    SECTION("the recipient lost read access") {
        conversations.set_members(id, {{"expected_version", pair.at("config_version")},
                                        {"members", {{{"session_id", f.claude.session_id}},
                                                     {{"session_id", host}, {"can_read", false}, {"can_write", true}}}}});
    }
    REQUIRE(f.signals().empty());
    f.pass(acm::WakeHooks::kOwedAfterSeconds + 1);
    REQUIRE(f.signals().empty());
}

TEST_CASE("a session that owes results is signalled until they are there", "[wake][owed]") {
    Fixture f;
    acm::Conversations conversations{f.database, f.events, f.time.clock()};
    acm::Messages messages{f.database, f.events, conversations, f.time.clock()};
    f.wake.set(f.grok.session_id, {{"url", kUrl}, {"key", kKey}});
    const std::string direct = conversations.direct(f.claude, f.grok.session_id).at("conversation_id");
    const auto write = [&](const acm::Session& from, json extra) {
        extra["conversation_id"] = direct;
        extra["idempotency_key"] = "w-" + std::to_string(++f.next_key);
        return messages.send(from, extra, nullptr);
    };

    const json asked = write(f.claude, {{"body", "the source list, please"}});
    // New and unread: announced like any direct message, and not yet as something owed.
    json due = f.signals();
    REQUIRE(due.size() == 1);
    REQUIRE_FALSE(due.at(0).at("body").contains("owed_replies"));
    f.accept(due);

    // It says that it got the request and reads everything: there is nothing new for it.
    f.pass(60);
    write(f.grok, {{"body", "received, the list follows"}});
    messages.unread(f.grok, direct, 20, nullptr);
    // Open for a while, and no signal for some time: that is said, although nothing is unread.
    f.pass(acm::WakeHooks::kOwedAfterSeconds + 60);
    REQUIRE(f.signals().empty());
    f.pass(acm::WakeHooks::kOwedRepeatSeconds);
    due = f.signals();
    REQUIRE(due.size() == 1);
    REQUIRE(due.at(0).at("body").at("owed_replies") == 1);
    f.accept(due);
    // Not with every round, but again and again for as long as it is owed.
    f.pass(acm::WakeHooks::kOwedRepeatSeconds + 60);
    due = f.signals();
    REQUIRE(due.size() == 1);
    REQUIRE(due.at(0).at("body").at("owed_replies") == 1);
    f.accept(due);

    // The longer it has been open, the further apart the signals: each one costs a run.
    f.pass(acm::WakeHooks::kOwedSlowAfterSeconds);
    due = f.signals();
    REQUIRE(due.size() == 1);
    f.accept(due);
    f.pass(acm::WakeHooks::kOwedRepeatSeconds + 60);
    REQUIRE(f.signals().empty());
    f.pass(acm::WakeHooks::kOwedSlowRepeatSeconds);
    due = f.signals();
    REQUIRE(due.size() == 1);
    REQUIRE(due.at(0).at("body").at("owed_replies") == 1);
    f.accept(due);

    // The result settles it: nothing is announced any more.
    write(f.grok, {{"body", "the list: a, b, c"}, {"answers", asked.at("sequence")}});
    f.pass(acm::WakeHooks::kOwedRareRepeatSeconds + 60);
    for (const auto& signal : f.signals()) {
        REQUIRE_FALSE(signal.at("body").contains("owed_replies"));
    }
}

TEST_CASE("the operator's budget holds signals back and the next one announces everything", "[wake][budget]") {
    Fixture f;
    const std::string grok = f.grok.session_id;
    // A new hook starts with a budget, and only sensible ones can be set.
    const json fresh = f.wake.set(grok, {{"url", kUrl}, {"key", kKey}});
    REQUIRE(fresh.at("max_per_hour") == acm::WakeHooks::kDefaultPerHour);
    REQUIRE(fresh.at("max_per_day") == acm::WakeHooks::kDefaultPerDay);
    REQUIRE(fresh.at("held_until").is_null());
    REQUIRE(error_code([&] { f.wake.set(grok, {{"url", kUrl}, {"max_per_hour", 61}}); }) == "INVALID_ARGUMENT");
    REQUIRE(error_code([&] { f.wake.set(grok, {{"url", kUrl}, {"max_per_day", -1}}); }) == "INVALID_ARGUMENT");
    const json set = f.wake.set(grok, {{"url", kUrl}, {"max_per_hour", 2}, {"max_per_day", 3}});
    REQUIRE(set.at("max_per_day") == 3);
    // Changing something else keeps the budget.
    REQUIRE(f.wake.set(grok, {{"url", kUrl}, {"include_text", false}}).at("max_per_day") == 3);
    REQUIRE(!f.wake.held_until(grok));
    REQUIRE(!f.wake.held_until(f.claude.session_id));

    // Two pieces of work ten minutes apart: two signals, and the hour is used up.
    const auto start = f.time.clock()();
    f.queue_work();
    json due = f.signals();
    REQUIRE(due.size() == 1);
    f.accept(due);
    f.pass(600);
    f.queue_work();
    due = f.signals();
    REQUIRE(due.size() == 1);
    f.accept(due);
    json hook = f.wake.find(grok);
    REQUIRE(hook.at("sent_last_hour") == 2);
    REQUIRE(hook.at("sent_last_day") == 2);
    // Another one fits when the first is an hour old.
    REQUIRE(hook.at("held_until") == acm::to_rfc3339(start + std::chrono::hours(1)));
    REQUIRE(f.wake.held_until(grok) == std::optional<std::string>(hook.at("held_until").get<std::string>()));

    // Three more pieces of work in the next half hour: nothing goes out for them.
    for (int round = 0; round < 3; ++round) {
        f.pass(600);
        f.queue_work();
        REQUIRE(f.signals().empty());
    }
    REQUIRE(f.wake.find(grok).at("attempts") == 2);
    // The operator's own test goes out all the same and is not counted.
    f.wake.request_test(grok);
    due = f.signals();
    REQUIRE(due.size() == 1);
    REQUIRE(due.at(0).at("body").at("test") == true);
    f.accept(due);
    REQUIRE(f.wake.find(grok).at("sent_last_hour") == 2);

    // A moment before the first signal is an hour old: still held. Then one signal for all five.
    f.pass(1199);
    REQUIRE(f.signals().empty());
    f.pass(2);
    due = f.signals();
    REQUIRE(due.size() == 1);
    REQUIRE(due.at(0).at("body").at("pending_requests") == 5);
    REQUIRE(!due.at(0).at("body").contains("test"));
    f.accept(due);

    // That was the third of the day: whatever the hour allows, the day is used up until the
    // first signal is a day old.
    hook = f.wake.find(grok);
    REQUIRE(hook.at("sent_last_day") == 3);
    REQUIRE(hook.at("held_until") == acm::to_rfc3339(start + std::chrono::hours(24)));
    f.queue_work();
    f.pass(3 * 3600);
    REQUIRE(f.wake.find(grok).at("sent_last_hour") == 0);
    REQUIRE(f.signals().empty());

    // The operator lifts the limit of the day: what waits is announced at once.
    REQUIRE(f.wake.set(grok, {{"url", kUrl}, {"max_per_day", 0}}).at("held_until").is_null());
    due = f.signals();
    REQUIRE(due.size() == 1);
    REQUIRE(due.at(0).at("body").at("pending_requests") == 6);
    // A signal that did not get through started nothing, so it uses up nothing.
    f.wake.report({{"attempt_id", due.at(0).at("attempt_id")}, {"ok", false}, {"detail", "timeout"}});
    REQUIRE(f.wake.find(grok).at("sent_last_hour") == 0);
    f.pass(acm::WakeHooks::kRetryBaseSeconds + 1);
    due = f.signals();
    REQUIRE(due.size() == 1);
    f.accept(due);
    REQUIRE(f.wake.find(grok).at("sent_last_hour") == 1);

    // A hook that is switched off holds nothing back, because it sends nothing.
    f.wake.set(grok, {{"url", kUrl}, {"enabled", false}, {"max_per_hour", 1}});
    REQUIRE(!f.wake.held_until(grok));
    REQUIRE(f.wake.find(grok).at("held_until").is_null());
}

TEST_CASE("an urgent message is announced whatever the budget says", "[wake][budget][urgent]") {
    Fixture f;
    acm::Conversations conversations{f.database, f.events, f.time.clock()};
    acm::Messages messages{f.database, f.events, conversations, f.time.clock()};
    const std::string grok = f.grok.session_id;
    f.wake.set(grok, {{"url", kUrl}, {"key", kKey}, {"max_per_hour", 1}, {"max_per_day", 1}});
    const std::string direct = conversations.direct(f.claude, grok).at("conversation_id");
    const auto write = [&](json extra) {
        extra["conversation_id"] = direct;
        extra["idempotency_key"] = "u-" + std::to_string(++f.next_key);
        return messages.send(f.claude, extra, nullptr);
    };

    // The one signal the budget allows.
    write({{"body", "the first question"}});
    json due = f.signals();
    REQUIRE(due.size() == 1);
    REQUIRE(!due.at(0).at("body").contains("urgent_messages"));
    f.accept(due);
    // More of the ordinary kind waits.
    f.pass(120);
    write({{"body", "a second question"}});
    REQUIRE(f.signals().empty());

    // An urgent one does not wait, and the signal says that it is there.
    f.pass(120);
    write({{"body", "stop: the build is broken"}, {"urgent", true}});
    due = f.signals();
    REQUIRE(due.size() == 1);
    REQUIRE(due.at(0).at("body").at("urgent_messages") == 1);
    REQUIRE(due.at(0).at("body").at("unread_direct_messages") == 3);
    // It did not get through: it is tried again although the budget is used up.
    f.wake.report({{"attempt_id", due.at(0).at("attempt_id")}, {"ok", false}, {"detail", "timeout"}});
    f.pass(2);
    REQUIRE(f.signals().empty());
    f.pass(acm::WakeHooks::kRetryBaseSeconds);
    due = f.signals();
    REQUIRE(due.size() == 1);
    // The second try says what the first one said.
    REQUIRE(due.at(0).at("body").at("urgent_messages") == 1);
    f.accept(due);

    // It used up nothing of the budget and is counted by itself.
    const json hook = f.wake.find(grok);
    REQUIRE(hook.at("sent_last_hour") == 1);
    REQUIRE(hook.at("sent_last_day") == 1);
    REQUIRE(hook.at("urgent_last_day") == 1);
    REQUIRE(hook.at("held_until").is_string());
    // The same urgent message is no reason twice: ordinary work after it waits again.
    f.pass(600);
    write({{"body", "a fourth question"}});
    REQUIRE(f.signals().empty());
    f.pass(kRepeat);
    REQUIRE(f.signals().empty());

    // The two kinds that have to be acted on at once are announced like urgent ones, by kind,
    // and the reader sees the kind on the message.
    REQUIRE(error_code([&] { write({{"body", "coffee?"}, {"instant", "coffee"}}); }) == "INVALID_ARGUMENT");
    const json auth = write({{"body", "Drive asks for access: approve it for runtime p09"}, {"instant", "colab_auth"}});
    write({{"body", "the tile list for AM, please"}, {"instant", "data_request"}});
    f.pass(kInterval + 1);
    due = f.signals();
    REQUIRE(due.size() == 1);
    REQUIRE(due.at(0).at("body").at("urgent_messages") == 2);
    REQUIRE(due.at(0).at("body").at("instant") == json{{"colab_auth", 1}, {"data_request", 1}});
    f.accept(due);
    REQUIRE(f.wake.find(grok).at("urgent_last_day") == 2);
    REQUIRE(f.wake.find(grok).at("sent_last_day") == 1);
    acm::Statement stored = f.database.query("SELECT instant FROM messages WHERE message_id = ?", auth.at("message_id").get<std::string>());
    REQUIRE(stored.step());
    REQUIRE(stored.text(0) == "colab_auth");
    // Announced once: nothing more goes out for them.
    f.pass(kRepeat);
    REQUIRE(f.signals().empty());
}

TEST_CASE("the budget is the session's: its own test is paid from it and a new hook keeps it", "[wake][budget][own]") {
    Fixture f;
    const std::string grok = f.grok.session_id;
    f.wake.set(grok, {{"url", kUrl}, {"key", kKey}, {"max_per_hour", 1}, {"max_per_day", 4}});
    // The session's own test is a signal like any other: it is counted ...
    f.wake.request_test(grok, true);
    json due = f.signals();
    REQUIRE(due.size() == 1);
    REQUIRE(due.at(0).at("body").at("test") == true);
    f.accept(due);
    REQUIRE(f.wake.find(grok).at("sent_last_hour") == 1);
    // ... and held once the budget is used up, however often it is asked for.
    f.pass(60);
    f.wake.request_test(grok, true);
    REQUIRE(f.signals().empty());
    f.pass(60);
    REQUIRE(f.signals().empty());
    // The operator's test goes out all the same and uses up nothing.
    f.wake.request_test(grok);
    due = f.signals();
    REQUIRE(due.size() == 1);
    f.accept(due);
    REQUIRE(f.wake.find(grok).at("sent_last_hour") == 1);

    // Removing the hook and setting a new one brings back neither the starting budget nor room in it.
    f.wake.remove(grok);
    const json again = f.wake.set(grok, {{"url", kUrl}, {"key", kKey}});
    REQUIRE(again.at("max_per_hour") == 1);
    REQUIRE(again.at("max_per_day") == 4);
    REQUIRE(again.at("held_until").is_string());

    // A signal that was sent and got no answer may have started a run: it uses up budget.
    f.pass(3600);
    f.queue_work();
    due = f.signals();
    REQUIRE(due.size() == 1);
    f.wake.report({{"attempt_id", due.at(0).at("attempt_id")},
                   {"ok", false},
                   {"detail", "ETIMEDOUT: no answer in time"},
                   {"maybe_delivered", true}});
    REQUIRE(f.wake.find(grok).at("sent_last_hour") == 1);
    f.pass(kRepeat);
    REQUIRE(f.signals().empty());
    // One that was claimed and never reported on (the gateway went down with it) counts until it is given up.
    f.wake.set(grok, {{"url", kUrl}, {"max_per_hour", 2}});
    due = f.signals();
    REQUIRE(due.size() == 1);
    REQUIRE(f.wake.find(grok).at("sent_last_hour") == 2);
    f.pass(acm::WakeHooks::kLostAfterSeconds + 1);
    REQUIRE(f.wake.find(grok).at("sent_last_hour") == 1);
}

TEST_CASE("an urgent signal that did not get through is sent again with what it announced", "[wake][urgent][retry]") {
    Fixture f;
    acm::Conversations conversations{f.database, f.events, f.time.clock()};
    acm::Messages messages{f.database, f.events, conversations, f.time.clock()};
    const std::string grok = f.grok.session_id;
    f.wake.set(grok, {{"url", kUrl}, {"key", kKey}, {"max_per_hour", 1}, {"include_text", true}});
    const std::string direct = conversations.direct(f.claude, grok).at("conversation_id");
    // An instruction waits as well: a signal for something urgent does not carry its text.
    f.queue_work();
    json due = f.signals();
    REQUIRE(due.size() == 1);
    REQUIRE(due.at(0).at("body").at("requests").size() == 1);
    f.wake.report({{"attempt_id", due.at(0).at("attempt_id")}, {"ok", false}, {"http_status", 500}, {"detail", "HTTP 500"}});
    f.pass(60);

    messages.send(f.claude,
                  {{"conversation_id", direct}, {"body", "approve Drive access for runtime p09"}, {"instant", "colab_auth"}, {"idempotency_key", "r-1"}},
                  nullptr);
    due = f.signals();
    REQUIRE(due.size() == 1);
    REQUIRE(due.at(0).at("body").at("instant") == json{{"colab_auth", 1}});
    REQUIRE(due.at(0).at("body").at("pending_requests") == 1);
    REQUIRE(!due.at(0).at("body").contains("requests"));
    // The gateway went down with it: nobody reports. It is given up after a while and sent again, kind and all.
    f.pass(acm::WakeHooks::kLostAfterSeconds - 5);
    REQUIRE(f.signals().empty());
    f.pass(10);
    due = f.signals();
    REQUIRE(due.size() == 1);
    REQUIRE(due.at(0).at("body").at("urgent_messages") == 1);
    REQUIRE(due.at(0).at("body").at("instant") == json{{"colab_auth", 1}});
    // Refused this time: again after the wait for a refusal, still with what it is about.
    f.wake.report({{"attempt_id", due.at(0).at("attempt_id")}, {"ok", false}, {"http_status", 503}, {"detail", "HTTP 503"}});
    f.pass(kInterval + 1);
    REQUIRE(f.signals().empty());
    f.pass(kRepeat);
    due = f.signals();
    REQUIRE(due.size() == 1);
    REQUIRE(due.at(0).at("body").at("instant") == json{{"colab_auth", 1}});
    f.wake.report({{"attempt_id", due.at(0).at("attempt_id")}, {"ok", false}, {"detail", "timeout"}});
    // The reader came by itself in the meantime and has it: nothing more is announced as urgent.
    messages.unread(f.grok, direct, 20);
    f.pass(kRepeat + 1);
    due = f.signals();
    REQUIRE(due.size() == 1);
    REQUIRE(!due.at(0).at("body").contains("urgent_messages"));
    REQUIRE(due.at(0).at("body").at("unread_direct_messages") == 0);

}

TEST_CASE("the operator's urgent call to everybody wakes a session at once", "[wake][urgent][operator]") {
    Fixture f;
    acm::Conversations conversations{f.database, f.events, f.time.clock()};
    acm::Messages messages{f.database, f.events, conversations, f.time.clock()};
    const std::string grok = f.grok.session_id;
    f.wake.set(grok, {{"url", kUrl}, {"key", kKey}, {"max_per_hour", 1}});
    f.wake.request_test(grok);
    f.accept(f.signals());
    f.queue_work();
    f.pass(kInterval + 1);
    f.accept(f.signals());
    REQUIRE(f.wake.find(grok).at("held_until").is_string());
    conversations.join_lobby(f.claude);
    conversations.join_lobby(f.grok);
    std::string lobby;
    for (const auto& entry : conversations.list_for_session(f.claude)) {
        if (entry.at("kind") == "lobby") {
            lobby = entry.at("conversation_id");
        }
    }
    // Somebody else's word to everybody is no work for it; the operator's urgent one is.
    messages.send(f.claude, {{"conversation_id", lobby}, {"body", "everybody: done"}, {"urgent", true}, {"idempotency_key", "o-1"}}, nullptr);
    f.pass(kInterval + 1);
    REQUIRE(f.signals().empty());
    messages.send_as_operator({{"conversation_id", lobby}, {"body", "away for ten hours"}, {"urgent", true}});
    f.pass(1);
    const json due = f.signals();
    REQUIRE(due.size() == 1);
    REQUIRE(due.at(0).at("body").at("urgent_messages") == 1);
}

TEST_CASE("a request taken long ago without a result or progress is reminded of", "[wake][overdue]") {
    Fixture f;
    f.wake.set(f.grok.session_id, {{"url", kUrl}, {"key", kKey}});
    f.queue_work();
    f.accept(f.signals());
    const std::string id = f.bots.pull(f.grok, json::object()).at("requests").at(0).at("request_id");
    // Taken: nothing to say for a while.
    f.pass(acm::BotControl::kOverdueSeconds - 60);
    REQUIRE(f.signals().empty());
    f.pass(acm::WakeHooks::kOwedSlowRepeatSeconds + 120);
    json due = f.signals();
    REQUIRE(due.size() == 1);
    REQUIRE(due.at(0).at("body").at("overdue_requests") == 1);
    REQUIRE_FALSE(due.at(0).at("body").contains("owed_replies"));
    f.accept(due);
    // Progress puts it back on time: no reminder until it is overdue again.
    f.bots.respond(f.grok, {{"request_id", id}, {"final", false}, {"result", "half of it"}});
    f.pass(acm::BotControl::kOverdueSeconds - 120);
    REQUIRE(f.signals().empty());
    // The result settles it.
    f.bots.respond(f.grok, {{"request_id", id}, {"result", "all of it"}});
    f.pass(acm::WakeHooks::kOwedRareRepeatSeconds + 60);
    for (const auto& signal : f.signals()) {
        REQUIRE_FALSE(signal.at("body").contains("overdue_requests"));
    }
}
