// Tests for src/core/tidy: old messages go to the archive file before they leave
// the store, what still matters stays, quiet conversations are put away, and the
// automatic run keeps to its time and to the operator's setting.
#include "core/board.hpp"
#include "core/conversation.hpp"
#include "core/message.hpp"
#include "core/settings.hpp"
#include "core/tidy.hpp"
#include "test_support.hpp"

#include <catch2/catch_test_macros.hpp>

#include <algorithm>
#include <fstream>
#include <set>
#include <sstream>

using acm::json;
using acm_test::error_code;

namespace {

struct Fixture {
    acm_test::TempStore store;
    acm_test::FakeClock time;
    std::filesystem::path archive = store.path().string() + "-archive";
    acm::Database database{store.path()};
    acm::EventLog events{database, time.clock()};
    acm::Identity identity{database, events, time.clock()};
    acm::Conversations conversations{database, events, time.clock()};
    acm::Messages messages{database, events, conversations, time.clock()};
    acm::Board board{database, events, conversations, time.clock()};
    acm::Tidy tidy{database, events, conversations, archive, time.clock()};
    // The same store, two messages a batch.
    acm::Tidy small{database, events, conversations, archive, time.clock(), 2};
    acm::Session claude = join("claude");
    acm::Session codex = join("codex");
    acm::Session antigravity = join("antigravity");
    std::string lobby = lobby_of(claude);
    int next_key = 0;

    Fixture() { acm::set_message_limits(database, {.per_minute = 0, .per_hour = 0, .duplicate_window_seconds = 0}); }
    ~Fixture() {
        std::error_code ignored;
        std::filesystem::remove_all(archive, ignored);
    }

    acm::Session join(const std::string& client) {
        const std::string token = "acm_" + acm::random_hex(24);
        identity.enroll(token, {{"client", client}});
        conversations.join_lobby(identity.authenticate(token));
        return identity.authenticate(token);
    }

    std::string lobby_of(const acm::Session& session) {
        for (const auto& entry : conversations.list_for_session(session)) {
            if (entry.at("kind") == "lobby") {
                return entry.at("conversation_id");
            }
        }
        return {};
    }

    std::string say(const acm::Session& from, const std::string& conversation, const std::string& body,
                    json extra = json::object()) {
        json args = {{"conversation_id", conversation}, {"body", body}, {"idempotency_key", "k-" + std::to_string(++next_key)}};
        args.update(extra);
        return messages.send(from, args).at("message_id");
    }

    std::set<std::string> bodies(const std::string& conversation) {
        std::set<std::string> found;
        acm::Statement rows = database.query("SELECT body FROM messages WHERE conversation_id = ?", conversation);
        while (rows.step()) {
            found.insert(rows.text(0));
        }
        return found;
    }

    // Every file of the conversation, in the order they were written; each line must parse.
    std::vector<std::filesystem::path> files(const std::string& conversation) {
        std::vector<std::filesystem::path> found;
        std::error_code ignored;
        for (const auto& entry : std::filesystem::directory_iterator(archive / conversation, ignored)) {
            found.push_back(entry.path());
        }
        std::ranges::sort(found);
        return found;
    }

    std::vector<json> archived(const std::string& conversation) {
        std::vector<json> lines;
        for (const auto& path : files(conversation)) {
            std::ifstream file(path, std::ios::binary);
            for (std::string line; std::getline(file, line);) {
                lines.push_back(json::parse(line));
            }
        }
        return lines;
    }

    std::int64_t count(const std::string& sql, const std::string& value) {
        acm::Statement row = database.query(sql, value);
        row.step();
        return row.integer(0);
    }

    std::string status_of(const std::string& conversation) {
        acm::Statement row = database.query("SELECT status FROM conversations WHERE conversation_id = ?", conversation);
        row.step();
        return row.text(0);
    }

    void owes(const acm::Session& session) {
        database.execute("UPDATE agent_sessions SET result_required_since = ? WHERE session_id = ?",
                         acm::to_rfc3339(time.clock()()), session.session_id);
    }

    void pass_days(std::int64_t days) { time.advance(std::chrono::hours(24 * days)); }
};

}  // namespace

TEST_CASE("old messages go to the archive first, and what still matters stays", "[tidy][archive]") {
    Fixture f;
    // Codex owes results here: what it was asked and did not deliver is still waited for.
    f.owes(f.codex);
    f.say(f.claude, f.lobby, "the nightly run is done");
    const std::string kept = f.say(f.claude, f.lobby, "the rule everybody keeps");
    f.database.execute("UPDATE messages SET context = 1 WHERE message_id = ?", kept);
    const std::string open = f.say(f.claude, f.lobby, "codex: the tile list, please", {{"recipient_session_ids", {f.codex.session_id}}});
    const std::string done = f.say(f.claude, f.lobby, "codex: confirm the move", {{"recipient_session_ids", {f.codex.session_id}}});
    f.messages.acknowledge(f.codex, {{"message_id", done}});
    f.say(f.codex, f.lobby, "here is the list", {{"reply_to_message_id", kept}});

    // Older than the setting but covered by no digest: it waits until it is twice as old.
    f.pass_days(acm::Tidy::kDefaultDays + 1);
    REQUIRE(f.tidy.run(true).at("archived_messages") == 0);
    REQUIRE(f.bodies(f.lobby).size() == 5);

    f.pass_days(acm::Tidy::kDefaultDays);
    const json last = f.tidy.run(true);
    REQUIRE(last.at("archived_messages") == 3);
    REQUIRE(f.bodies(f.lobby) == std::set<std::string>{"the rule everybody keeps", "codex: the tile list, please"});
    // Each one is in the archive with all it said, and who said it.
    const auto lines = f.archived(f.lobby);
    REQUIRE(lines.size() == 3);
    REQUIRE(lines.at(0).at("body") == "the nightly run is done");
    REQUIRE(lines.at(0).at("conversation").at("kind") == "lobby");
    REQUIRE(lines.at(0).at("from").at("kind") == "agent");
    REQUIRE(lines.at(2).at("body") == "here is the list");
    REQUIRE(lines.at(2).at("reply_to") == kept);
    // And who it was for, with what became of it.
    REQUIRE(lines.at(1).at("directed") == true);
    REQUIRE(lines.at(1).at("recipients").size() == 1);
    REQUIRE(lines.at(1).at("recipients").at(0).at("session_id") == f.codex.session_id);
    REQUIRE(lines.at(1).at("recipients").at(0).at("status") == "acknowledged");
    REQUIRE(lines.at(1).at("from").at("session_id") == f.claude.session_id);
    // The session that owes the result still has the request in front of it.
    const json unread = f.messages.unread(f.codex, f.lobby, 20).at("messages");
    REQUIRE(std::ranges::any_of(unread, [&](const json& entry) { return entry.at("message_id") == open; }));
    REQUIRE(f.tidy.view().at("last").at("archived_messages") == 3);

    // An open request is kept for kOpenRequestDays, then it goes as well, into a file of its own.
    f.pass_days(acm::Tidy::kOpenRequestDays);
    REQUIRE(f.tidy.run(true).at("archived_messages") == 1);
    REQUIRE(f.bodies(f.lobby) == std::set<std::string>{"the rule everybody keeps"});
    REQUIRE(f.archived(f.lobby).size() == 4);
    REQUIRE(f.files(f.lobby).size() == 2);
    // New messages are numbered on: nothing is given out twice.
    f.say(f.codex, f.lobby, "back again");
    acm::Statement seq = f.database.query("SELECT MAX(seq) FROM messages WHERE conversation_id = ?", f.lobby);
    seq.step();
    REQUIRE(seq.integer(0) == 6);
}

TEST_CASE("a request stays answered when only the answer goes", "[tidy][archive][answers]") {
    Fixture f;
    f.owes(f.codex);
    const std::string request = f.say(f.claude, f.lobby, "codex: the tile list", {{"recipient_session_ids", {f.codex.session_id}}});
    f.database.execute("UPDATE messages SET context = 1 WHERE message_id = ?", request);
    f.say(f.codex, f.lobby, "the tile list", {{"answers", {request}}});
    f.pass_days(2 * acm::Tidy::kDefaultDays + 1);
    REQUIRE(f.tidy.run(true).at("archived_messages") == 1);
    REQUIRE(f.count("SELECT COUNT(*) FROM message_answers WHERE message_id = ?", request) == 1);
}

TEST_CASE("a message for one reader stays until it is read", "[tidy][archive][unread]") {
    Fixture f;
    const std::string direct = f.conversations.direct(f.claude, f.codex.session_id).at("conversation_id");
    f.say(f.claude, direct, "unread so far");
    f.say(f.claude, f.lobby, "codex, a note", {{"recipient_session_ids", {f.codex.session_id}}});
    f.pass_days(2 * acm::Tidy::kDefaultDays + 1);
    REQUIRE(f.tidy.run(true).at("archived_messages") == 0);
    REQUIRE(f.status_of(direct) == "open");
    f.messages.unread(f.codex, direct, 20);
    f.messages.unread(f.codex, f.lobby, 20);
    const json done = f.tidy.run(true);
    REQUIRE(done.at("archived_messages") == 2);
    // Read, quiet and owing nothing: now it is put away as well.
    REQUIRE(done.at("put_away") == 1);
    REQUIRE(f.status_of(direct) == "archived");
}

TEST_CASE("unread personal progress and artifact messages stay until read", "[tidy][archive][unread]") {
    Fixture f;
    f.owes(f.codex);
    const std::string direct = f.conversations.direct(f.claude, f.codex.session_id).at("conversation_id");
    f.say(f.claude, direct, "still running", {{"kind", "progress"}});
    f.say(f.claude, f.lobby, "map ready", {{"kind", "artifact"}, {"recipient_session_ids", {f.codex.session_id}}});
    f.pass_days(2 * acm::Tidy::kDefaultDays + 1);
    REQUIRE(f.tidy.run(true).at("archived_messages") == 0);
    REQUIRE(f.status_of(direct) == "open");
    f.messages.unread(f.codex, direct, 20);
    f.messages.unread(f.codex, f.lobby, 20);
    REQUIRE(f.tidy.run(true).at("archived_messages") == 2);
}

TEST_CASE("a run goes a batch at a time, and text that is not UTF-8 is kept exactly", "[tidy][archive][batch]") {
    Fixture f;
    for (int i = 0; i < 5; ++i) {
        f.say(f.claude, f.lobby, "line " + std::to_string(i));
    }
    f.database.execute("UPDATE messages SET body = CAST(X'6C696E6520FF' AS TEXT) WHERE body = 'line 4'");
    f.pass_days(2 * acm::Tidy::kDefaultDays + 1);
    json step = f.small.run(true);
    REQUIRE(step.at("archived_messages") == 2);
    REQUIRE(step.at("more") == true);
    step = f.small.run(false, true);
    step = f.small.run(false, true);
    REQUIRE_FALSE(step.contains("more"));
    REQUIRE(step.at("archived_messages") == 5);
    REQUIRE(step.at("batches") == 3);
    REQUIRE(f.files(f.lobby).size() == 3);
    const auto lines = f.archived(f.lobby);
    REQUIRE(lines.size() == 5);
    REQUIRE(lines.at(4).at("body_hex") == "6c696e6520ff");
    // Done: there is nothing to go on with.
    REQUIRE(f.small.run(false, true).is_null());
    REQUIRE(f.bodies(f.lobby).empty());
}

TEST_CASE("two runs in the same second never write the same file", "[tidy][archive][batch]") {
    Fixture f;
    for (int i = 0; i < 4; ++i) {
        f.say(f.claude, f.lobby, "line " + std::to_string(i));
    }
    f.pass_days(2 * acm::Tidy::kDefaultDays + 1);
    REQUIRE(f.small.run(true).at("archived_messages") == 2);
    // The operator asks again at once: a run of its own, with files of its own.
    REQUIRE(f.small.run(true).at("archived_messages") == 2);
    REQUIRE(f.files(f.lobby).size() == 2);
    std::set<std::string> ids;
    for (const auto& line : f.archived(f.lobby)) {
        ids.insert(line.at("message_id").get<std::string>());
    }
    REQUIRE(ids.size() == 4);
}

TEST_CASE("an interrupted archive batch is retried without a second copy", "[tidy][archive][batch]") {
    Fixture f;
    for (int i = 0; i < 3; ++i) {
        f.say(f.claude, f.lobby, "line " + std::to_string(i));
    }
    f.pass_days(2 * acm::Tidy::kDefaultDays + 1);
    std::string stamp;
    SECTION("the first batch stopped before committing") {
        stamp = "20261205T000000Z-abcdef-1";
        std::filesystem::create_directories(f.archive / f.lobby);
    }
    SECTION("the second batch stopped before committing") {
        const json first = f.small.run(true);
        REQUIRE(first.at("more") == true);
        stamp = first.at("run").get<std::string>() + "-2";
    }
    acm::store_text_setting(f.database, "tidy_pending", stamp);
    {
        std::ofstream partial(f.archive / f.lobby / (stamp + ".jsonl"));
        REQUIRE(partial.is_open());
        partial << "{";
    }
    acm::Tidy again{f.database, f.events, f.conversations, f.archive, f.time.clock(), 2};
    json step = again.run(false);
    if (step.value("more", false)) {
        step = again.run(false, true);
    }
    REQUIRE(step.at("archived_messages") == 3);
    REQUIRE(f.bodies(f.lobby).empty());
    const auto archived = f.archived(f.lobby);
    REQUIRE(archived.size() == 3);
    for (std::size_t i = 0; i < archived.size(); ++i) {
        REQUIRE(archived.at(i).at("body") == "line " + std::to_string(i));
    }
    REQUIRE_FALSE(acm::text_setting(f.database, "tidy_pending").has_value());
}

TEST_CASE("a run that has more to do goes on after a restart", "[tidy][archive][batch]") {
    Fixture f;
    for (int i = 0; i < 3; ++i) {
        f.say(f.claude, f.lobby, "line " + std::to_string(i));
    }
    f.pass_days(2 * acm::Tidy::kDefaultDays + 1);
    REQUIRE(f.small.run(true).value("more", false));
    // A new service on the same store, asked by its timer well within the six hours.
    acm::Tidy again{f.database, f.events, f.conversations, f.archive, f.time.clock(), 2};
    const json step = again.run(false);
    REQUIRE(step.at("batches") == 2);
    REQUIRE(step.at("archived_messages") == 3);
    REQUIRE(f.bodies(f.lobby).empty());
    REQUIRE(again.run(false).is_null());
}

TEST_CASE("a reply that stays keeps its link in the archive", "[tidy][archive][links]") {
    Fixture f;
    const std::string question = f.say(f.claude, f.lobby, "which tiles?");
    f.pass_days(1);
    const std::string reply = f.say(f.codex, f.lobby, "the northern ones", {{"reply_to_message_id", question}});
    // Only the question is old enough.
    f.pass_days(2 * acm::Tidy::kDefaultDays);
    REQUIRE(f.tidy.run(true).at("archived_messages") == 1);
    const auto lines = f.archived(f.lobby);
    REQUIRE(lines.at(0).at("message_id") == question);
    REQUIRE(lines.at(0).at("replies") == json::array({reply}));
    REQUIRE(f.bodies(f.lobby) == std::set<std::string>{"the northern ones"});
}

TEST_CASE("a digest lets messages go when they reach the age", "[tidy][archive][digest]") {
    Fixture f;
    for (int i = 0; i < acm::Conversations::kDigestMinMessages; ++i) {
        f.say(i % 2 == 0 ? f.claude : f.codex, f.lobby, "step " + std::to_string(i));
    }
    f.conversations.compact(nullptr, {{"conversation_id", f.lobby}, {"summary", "twenty steps, all done"}}, "operator");
    f.say(f.claude, f.lobby, "after the digest");
    f.pass_days(acm::Tidy::kDefaultDays + 1);
    REQUIRE(f.tidy.run(true).at("archived_messages") == acm::Conversations::kDigestMinMessages);
    REQUIRE(f.bodies(f.lobby) == std::set<std::string>{"after the digest"});
    REQUIRE(f.conversations.digest(f.lobby).at("text") == "twenty steps, all done");
}

TEST_CASE("quiet conversations are put away, never the lobby or one that still has work", "[tidy][put-away]") {
    Fixture f;
    f.owes(f.antigravity);
    const std::string quiet = f.conversations.direct(f.claude, f.codex.session_id).at("conversation_id");
    const std::string asked = f.conversations.direct(f.claude, f.antigravity.session_id).at("conversation_id");
    const std::string answered = f.say(f.claude, quiet, "did the build pass?");
    f.say(f.codex, quiet, "it did", {{"reply_to_message_id", answered}});
    f.messages.unread(f.codex, quiet, 20);
    f.messages.unread(f.claude, quiet, 20);
    f.say(f.claude, asked, "please check the map tiles");
    const std::string channel = f.conversations
                                    .create_conversation({{"project_id", f.claude.project_id}, {"task_code", "MAP-1"}, {"title", "map"}})
                                    .at("conversation_id");
    const std::string busy = f.conversations
                                 .create_conversation({{"project_id", f.claude.project_id}, {"task_code", "MAP-2"}, {"title", "tiles"}})
                                 .at("conversation_id");
    f.conversations.set_members(busy, {{"expected_version", 1}, {"members", {{{"session_id", f.claude.session_id}}}}});
    f.board.create_task(f.claude, {{"conversation_id", busy}, {"title", "render the tiles"}});

    f.pass_days(acm::Tidy::kDefaultDays - 1);
    REQUIRE(f.tidy.run(true).at("put_away") == 0);
    f.pass_days(2);
    REQUIRE(f.tidy.run(true).at("put_away") == 2);
    REQUIRE(f.status_of(quiet) == "archived");
    REQUIRE(f.status_of(channel) == "archived");
    REQUIRE(f.status_of(asked) == "open");
    REQUIRE(f.status_of(busy) == "open");
    REQUIRE(f.status_of(f.lobby) == "open");
    // Nothing in them was deleted, and a direct conversation comes back when one of the two writes.
    REQUIRE(f.bodies(quiet).size() == 2);
    f.say(f.codex, f.conversations.direct(f.codex, f.claude.session_id).at("conversation_id"), "one more thing");
    REQUIRE(f.status_of(quiet) == "open");
}

TEST_CASE("the automatic run keeps to its time and to the setting, and old records go", "[tidy][schedule]") {
    Fixture f;
    REQUIRE(f.tidy.view().at("days") == acm::Tidy::kDefaultDays);
    REQUIRE(f.tidy.view().at("last").is_null());
    REQUIRE_FALSE(f.tidy.run(false).is_null());
    REQUIRE(f.tidy.run(false).is_null());
    f.time.advance(std::chrono::seconds(acm::Tidy::kEverySeconds + 1));
    REQUIRE_FALSE(f.tidy.run(false).is_null());

    // Events, hook deliveries and wake attempts are kept for kRecordsDays.
    f.say(f.claude, f.lobby, "something happened");
    acm::Statement before = f.database.query("SELECT COUNT(*) FROM events");
    before.step();
    REQUIRE(before.integer(0) > 0);
    f.pass_days(acm::Tidy::kRecordsDays + 1);
    REQUIRE(f.tidy.run(false).at("pruned_records").get<std::int64_t>() >= before.integer(0));

    // Off: never by itself, and the operator is told why nothing can be done.
    f.tidy.set_days(0);
    f.time.advance(std::chrono::seconds(acm::Tidy::kEverySeconds + 1));
    REQUIRE(f.tidy.run(false).is_null());
    REQUIRE(error_code([&] { f.tidy.run(true); }) == "INVALID_ARGUMENT");
}
