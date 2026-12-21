#include "bot_control.hpp"

#include "settings.hpp"
#include "wake.hpp"

#include <algorithm>
#include <array>
#include <chrono>
#include <format>
#include <tuple>

namespace acm {

namespace {

constexpr std::size_t kMaxTextBytes = 16 * 1024;
constexpr std::size_t kMaxResultBytes = 64 * 1024;

json nullable(const std::optional<std::string>& value) {
    return value ? json(*value) : json(nullptr);
}

struct ActionRule {
    std::string_view name;
    bool needs_bot;
    bool needs_text;
};

// The closed list of what one session may ask of a bot host.
constexpr std::array<ActionRule, 5> kActions = {{
    {"ask", false, true},
    {"list_bots", false, false},
    {"create_bot", true, false},
    {"send_to_bot", true, true},
    {"get_transcript", true, false},
}};

bool contains_any(const std::string& haystack, std::initializer_list<std::string_view> needles) {
    return std::ranges::any_of(needles, [&](std::string_view needle) { return haystack.contains(needle); });
}

std::string lowered(std::string text) {
    std::ranges::transform(text, text.begin(), [](unsigned char c) {
        return c < 0x80 ? static_cast<char>(std::tolower(c)) : static_cast<char>(c);
    });
    return text;
}

// The removal verbs, in English and as UTF-8 bytes of their Chinese forms
// (shan-chu, shan-diao, yi-chu, xiao-hui, qing-kong, zhu-xiao, gan-diao).
bool has_removal_verb(const std::string& text) {
    return contains_any(text, {"delete", "remove", "destroy", "erase", "wipe out", "get rid of", "terminate",
                               "\xe5\x88\xa0\xe9\x99\xa4", "\xe5\x88\xa0\xe6\x8e\x89", "\xe7\xa7\xbb\xe9\x99\xa4",
                               "\xe9\x94\x80\xe6\xaf\x81", "\xe6\xb8\x85\xe7\xa9\xba", "\xe6\xb3\xa8\xe9\x94\x80",
                               "\xe5\xb9\xb2\xe6\x8e\x89"});
}

// Words for what must not be removed: bot, agent, yourself, and the Chinese
// ji-qi-ren, zhu-shou, dai-li, zi-ji.
bool names_a_bot(const std::string& text) {
    return contains_any(text, {"bot", "agent", "yourself", "\xe6\x9c\xba\xe5\x99\xa8\xe4\xba\xba",
                               "\xe5\x8a\xa9\xe6\x89\x8b", "\xe4\xbb\xa3\xe7\x90\x86", "\xe8\x87\xaa\xe5\xb7\xb1"});
}

// Wording that asks for a bot to be removed: a removal verb together with a
// word for a bot. A screen for the obvious cases, not a proof; the host is told
// separately never to remove a bot because a request said so.
bool asks_for_removal(const std::optional<std::string>& text) {
    const std::string words = lowered(text.value_or(""));
    return has_removal_verb(words) && names_a_bot(words);
}

}  // namespace

json BotControl::request(const Session& session, const json& args) {
    if (args.contains("withdraw") && !args.at("withdraw").is_null()) {
        const auto given = require_string(args, "withdraw", 96);
        const auto reason = optional_string(args, "reason", 2000);
        return database_.transaction([&] {
            std::string request_id;
            std::string status;
            Statement exact = database_.query(
                "SELECT request_id, status FROM bot_requests WHERE requester_session_id = ? AND request_id = ?",
                session.session_id, given);
            if (exact.step()) {
                request_id = exact.text(0);
                status = exact.text(1);
            } else {
                const std::string prefix = given.starts_with("brq_") ? given : "brq_" + given;
                std::vector<std::pair<std::string, std::string>> matches;
                if (prefix.size() >= kShortIdLeast) {
                    Statement rows = database_.query(
                        "SELECT request_id, status FROM bot_requests WHERE requester_session_id = ? AND "
                        "substr(request_id, 1, ?) = ? ORDER BY created_at, request_id LIMIT 3",
                        session.session_id, static_cast<std::int64_t>(prefix.size()), prefix);
                    while (rows.step()) {
                        matches.emplace_back(rows.text(0), rows.text(1));
                    }
                }
                if (matches.size() != 1) {
                    fail("NOT_FOUND", std::format("{} is not exactly one of your bot requests", given));
                }
                request_id = matches.front().first;
                status = matches.front().second;
            }
            if (status == "done" || status == "failed" || status == "rejected" || status == "withdrawn") {
                json existing = row(request_id);
                existing["already_finished"] = true;
                return existing;
            }
            if (status != "held" && status != "queued" && status != "taken") {
                fail("REQUEST_CLOSED", std::format("bot request {} is {} and cannot be withdrawn", request_id,
                                                    status));
            }
            const auto now = to_rfc3339(clock_());
            database_.execute(
                "UPDATE bot_requests SET status = 'withdrawn', finished_at = ?, withdrawn_at = ?, withdrawn_by = ?, "
                "withdraw_reason = ?, withdrawn_told = 0, seen_by_requester = 1 WHERE request_id = ?",
                now, now, session.session_id, reason, request_id);
            events_.append("bot_request.withdrawn", {.project_id = session.project_id, .actor_id = session.session_id},
                           request_id, { {"request_id", request_id} });
            json withdrawn = row(request_id);
            withdrawn["already_finished"] = false;
            return withdrawn;
        });
    }
    const auto action = require_string(args, "action", 32);
    const auto rule = std::ranges::find(kActions, action, &ActionRule::name);
    if (rule == kActions.end()) {
        const std::string wanted = lowered(action);
        if (has_removal_verb(wanted) || wanted.contains("archive")) {
            fail("ACTION_NOT_ALLOWED",
                 "deleting or removing a bot is not available here; only the operator can do that, in the bot's own "
                 "application",
                 {{"action", action}});
        }
        fail("ACTION_NOT_ALLOWED",
             std::format("action {} is not available; use ask, list_bots, create_bot, send_to_bot or get_transcript",
                         action),
             {{"action", action}});
    }
    const auto bot = optional_string(args, "bot", 200);
    const auto text = optional_string(args, "text", kMaxTextBytes);
    if (rule->needs_bot && !bot) {
        fail("INVALID_ARGUMENT", std::format("action {} needs bot: the name of the bot it is about", action));
    }
    if (rule->needs_text && !text) {
        fail("INVALID_ARGUMENT", std::format("action {} needs text: what the bot should do", action));
    }
    const auto wanted_host = optional_string(args, "host_session_id", 96);
    const auto key = require_string(args, "idempotency_key", 128);
    const auto moment = clock_();
    const auto now = to_rfc3339(moment);

    return database_.transaction([&] {
        Statement prior = database_.query(
            "SELECT request_id FROM bot_requests WHERE requester_session_id = ? AND idempotency_key = ?",
            session.session_id, key);
        if (prior.step()) {
            json existing = row(prior.text(0));
            existing["idempotent_replay"] = true;
            return existing;
        }

        std::string host;
        if (wanted_host) {
            Statement target = database_.query(
                "SELECT project_id, status FROM agent_sessions WHERE session_id = ?", *wanted_host);
            if (!target.step() || target.text(0) != session.project_id || target.text(1) != "active") {
                fail("INVALID_RECIPIENT",
                     std::format("session {} is not an approved session of this project", *wanted_host),
                     {{"session_id", *wanted_host}});
            }
            host = *wanted_host;
        } else {
            // The session that has been serving requests; before any has, the xAI session of the project.
            std::vector<std::string> candidates;
            Statement serving = database_.query(
                "SELECT session_id FROM agent_sessions WHERE project_id = ? AND status = 'active' AND "
                "host_seen_at IS NOT NULL ORDER BY host_seen_at DESC",
                session.project_id);
            while (serving.step()) {
                candidates.push_back(serving.text(0));
            }
            if (candidates.empty()) {
                Statement likely = database_.query(
                    "SELECT s.session_id FROM agent_sessions s JOIN agents a ON a.agent_id = s.agent_id "
                    "WHERE s.project_id = ? AND s.status = 'active' AND a.provider = 'xai'",
                    session.project_id);
                while (likely.step()) {
                    candidates.push_back(likely.text(0));
                }
            }
            if (candidates.size() != 1) {
                fail("NO_BOT_HOST",
                     candidates.empty()
                         ? "no session of this project serves bot requests yet; the bot host has to connect and "
                           "listen first"
                         : "more than one session serves bot requests; say which with host_session_id",
                     {{"candidates", candidates}});
            }
            host = candidates.front();
        }
        if (host == session.session_id) {
            fail("INVALID_ARGUMENT", "a session cannot send a bot request to itself");
        }
        if (!session.rate_exempt) {
            enforce_rate(database_, "bot_requests", "requester_session_id", session.session_id, moment, "bot requests");
        }

        const bool held = asks_for_removal(text);
        const auto request_id = new_id("brq");
        database_.execute(
            "INSERT INTO bot_requests (request_id, project_id, requester_session_id, host_session_id, action, bot, "
            "text, status, hold_reason, idempotency_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            request_id, session.project_id, session.session_id, host, action, bot, text, held ? "held" : "queued",
            held ? std::optional<std::string>("asks for a bot to be deleted or removed") : std::nullopt, key, now);
        // Like message events, this one says that something was asked, never what.
        events_.append("bot_request.created", {.project_id = session.project_id, .actor_id = session.session_id},
                       request_id,
                       {{"request_id", request_id},
                        {"action", action},
                        {"status", held ? "held" : "queued"},
                        {"host_session_id", host}});
        json created = row(request_id);
        created["idempotent_replay"] = false;
        return created;
    });
}

json BotControl::list(const Session& session, const json& args) {
    const auto limit = optional_integer(args, "limit", 20, 1, 100);
    std::vector<std::string> ids;
    Statement rows = database_.query(
        "SELECT request_id FROM bot_requests WHERE requester_session_id = ? ORDER BY created_at DESC, request_id "
        "LIMIT ?",
        session.session_id, limit);
    while (rows.step()) {
        ids.push_back(rows.text(0));
    }
    json requests = json::array();
    for (const auto& id : ids) {
        requests.push_back(row(id));
        // Seen is what this answer holds: a finished request it does not list still comes with a check-in.
        database_.execute(
            "UPDATE bot_requests SET seen_by_requester = 1 WHERE request_id = ? AND status IN ('done', 'failed', "
            "'rejected', 'withdrawn')",
            id);
    }
    return {{"requests", requests}};
}

json BotControl::pull(const Session& session, const json& args) {
    const auto limit = optional_integer(args, "limit", 5, 1, 20);
    const auto moment = clock_();
    const auto now = to_rfc3339(moment);
    return database_.transaction([&] {
        database_.execute("UPDATE agent_sessions SET host_seen_at = ? WHERE session_id = ?", now, session.session_id);
        std::vector<std::string> unfinished;
        Statement open = database_.query(
            "SELECT request_id FROM bot_requests WHERE host_session_id = ? AND status = 'taken' ORDER BY taken_at, "
            "request_id",
            session.session_id);
        while (open.step()) {
            unfinished.push_back(open.text(0));
        }
        std::vector<std::string> fresh;
        Statement queued = database_.query(
            // A signal carrying the text has first claim until it fails or is given up.
            "SELECT request_id FROM bot_requests r WHERE host_session_id = ? AND status = 'queued' "
            "AND NOT EXISTS (SELECT 1 FROM wake_attempts a WHERE a.attempt_id = r.delivery_attempt_id "
            "                AND a.status = 'sending' AND a.created_at > ?) ORDER BY created_at, request_id LIMIT ?",
            session.session_id, to_rfc3339(moment - std::chrono::seconds(WakeHooks::kLostAfterSeconds)), limit);
        while (queued.step()) {
            fresh.push_back(queued.text(0));
        }
        std::vector<std::string> withdrawn;
        Statement closed = database_.query(
            // A signal accepted after withdrawal reached the host without setting taken_at.
            "SELECT request_id FROM bot_requests r WHERE host_session_id = ? AND status = 'withdrawn' "
            "AND (taken_at IS NOT NULL OR EXISTS (SELECT 1 FROM wake_attempts a "
            "     WHERE a.attempt_id = r.delivery_attempt_id AND a.status = 'ok')) "
            "AND withdrawn_told = 0 ORDER BY withdrawn_at, request_id LIMIT ?",
            session.session_id, limit);
        while (closed.step()) {
            withdrawn.push_back(closed.text(0));
        }
        for (const auto& id : fresh) {
            database_.execute("UPDATE bot_requests SET status = 'taken', taken_at = ? WHERE request_id = ?", now, id);
            events_.append("bot_request.taken", {.project_id = session.project_id, .actor_id = session.session_id},
                           id, {{"request_id", id}});
        }
        json result = {{"requests", json::array()}, {"unfinished", json::array()}};
        for (const auto& id : fresh) {
            result["requests"].push_back(row(id));
        }
        for (const auto& id : unfinished) {
            result["unfinished"].push_back(row(id));
        }
        for (const auto& id : withdrawn) {
            result["withdrawn"].push_back(row(id));
            database_.execute("UPDATE bot_requests SET withdrawn_told = 1 WHERE request_id = ?", id);
        }
        Statement waiting = database_.query(
            "SELECT COUNT(*) FROM bot_requests WHERE host_session_id = ? AND status = 'queued'", session.session_id);
        waiting.step();
        result["still_queued"] = waiting.integer(0);
        return result;
    });
}

json BotControl::respond(const Session& session, const json& args) {
    const auto given = require_string(args, "request_id", 96);
    const bool final = optional_bool(args, "final", true);
    const auto result = require_string(args, "result", final ? kMaxResultBytes : kMaxProgressBytes);
    const bool ok = optional_bool(args, "ok", true);
    const auto now = to_rfc3339(clock_());
    return database_.transaction([&] {
        std::string request_id = given;
        std::string status;
        Statement found = database_.query(
            "SELECT host_session_id, status FROM bot_requests WHERE request_id = ?", request_id);
        if (found.step() && found.text(0) == session.session_id) {
            status = found.text(1);
        } else {
            // Not one of its own as given: a shortened id, as people and summaries write them,
            // stands for the one request of this host that starts with it. Someone else's
            // request is treated like one that does not exist.
            const std::string prefix = given.starts_with("brq_") ? given : "brq_" + given;
            std::vector<std::pair<std::string, std::string>> matches;
            if (prefix.size() >= kShortIdLeast) {
                Statement rows = database_.query(
                    "SELECT request_id, status FROM bot_requests WHERE host_session_id = ? AND "
                    "substr(request_id, 1, ?) = ? ORDER BY created_at, request_id LIMIT 3",
                    session.session_id, static_cast<std::int64_t>(prefix.size()), prefix);
                while (rows.step()) {
                    matches.emplace_back(rows.text(0), rows.text(1));
                }
            }
            if (matches.size() != 1) {
                json open = json::array();
                Statement rows = database_.query(
                    "SELECT request_id FROM bot_requests WHERE host_session_id = ? AND status IN ('queued', 'taken') "
                    "ORDER BY created_at, request_id LIMIT 10",
                    session.session_id);
                while (rows.step()) {
                    open.push_back(rows.text(0));
                }
                fail("NOT_FOUND",
                     std::format("{} is not {} of your requests; pass the whole request_id of one in open_requests",
                                 given, matches.empty() ? "one" : "exactly one"),
                     {{"open_requests", open}});
            }
            request_id = matches.front().first;
            status = matches.front().second;
        }
        if (status == "done" || status == "failed") {
            json existing = row(request_id);
            existing["already_answered"] = true;
            return existing;
        }
        if (status == "withdrawn") {
            fail("REQUEST_CLOSED",
                 std::format("bot request {} was withdrawn by its requester; if a result still matters, send it to "
                             "the requester as a message",
                             request_id));
        }
        if (status != "taken" && status != "queued") {
            fail("REQUEST_CLOSED", std::format("bot request {} is {} and cannot be answered", request_id, status));
        }
        if (!final) {
            database_.execute(
                "UPDATE bot_requests SET status = 'taken', taken_at = COALESCE(taken_at, ?), progress = ?, "
                "progress_at = ?, progress_seen = 0 WHERE request_id = ?",
                now, result, now, request_id);
            events_.append("bot_request.progress", {.project_id = session.project_id, .actor_id = session.session_id},
                           request_id, {{"request_id", request_id}});
            json reported = row(request_id);
            reported["already_answered"] = false;
            return reported;
        }
        database_.execute(
            "UPDATE bot_requests SET status = ?, result = ?, finished_at = ?, taken_at = COALESCE(taken_at, ?) "
            "WHERE request_id = ?",
            ok ? "done" : "failed", result, now, now, request_id);
        events_.append("bot_request.finished", {.project_id = session.project_id, .actor_id = session.session_id},
                       request_id, {{"request_id", request_id}, {"status", ok ? "done" : "failed"}});
        json answered = row(request_id);
        answered["already_answered"] = false;
        return answered;
    });
}

json BotControl::news(const Session& session) {
    // What the host reported on requests it is still working on: the latest report, once.
    json progress = json::array();
    {
        std::vector<std::tuple<std::string, std::string, std::string>> reported;
        Statement rows = database_.query(
            "SELECT request_id, progress, progress_at FROM bot_requests WHERE requester_session_id = ? AND "
            "status = 'taken' AND progress_seen = 0 ORDER BY progress_at, request_id LIMIT ?",
            session.session_id, static_cast<std::int64_t>(kNewsListed));
        while (rows.step()) {
            reported.emplace_back(rows.text(0), rows.text(1), rows.text(2));
        }
        for (auto& [id, text, at] : reported) {
            std::size_t end = std::min(text.size(), kNewsProgressBytes);
            while (end > 0 && end < text.size() && (static_cast<unsigned char>(text[end]) & 0xC0) == 0x80) {
                --end;
            }
            const bool cut = end < text.size();
            text.resize(end);
            progress.push_back({{"request_id", id}, {"progress", cut ? text + " [... cut]" : text}, {"at", at}});
            database_.execute("UPDATE bot_requests SET progress_seen = 1 WHERE request_id = ?", id);
        }
    }
    // Taken long ago with neither a result nor progress since: said once, so the requester
    // knows the host has it and is late.
    json overdue = json::array();
    {
        std::vector<std::pair<std::string, std::string>> late;
        Statement rows = database_.query(
            "SELECT request_id, taken_at FROM bot_requests WHERE requester_session_id = ? AND status = 'taken' AND "
            "overdue_told = 0 AND COALESCE(progress_at, taken_at) <= ? ORDER BY taken_at, request_id LIMIT ?",
            session.session_id, to_rfc3339(clock_() - std::chrono::seconds(kOverdueSeconds)),
            static_cast<std::int64_t>(kNewsListed));
        while (rows.step()) {
            late.emplace_back(rows.text(0), rows.text(1));
        }
        for (const auto& [id, taken] : late) {
            overdue.push_back({{"request_id", id},
                               {"taken_at", taken},
                               {"note", "the bot host took it and has not answered yet; it is reminded, and the "
                                        "result still comes with a later check-in"}});
            database_.execute("UPDATE bot_requests SET overdue_told = 1 WHERE request_id = ?", id);
        }
    }
    std::vector<std::string> finished;
    Statement rows = database_.query(
        "SELECT request_id FROM bot_requests WHERE requester_session_id = ? AND seen_by_requester = 0 AND "
        "status IN ('done', 'failed', 'rejected', 'withdrawn') ORDER BY finished_at, request_id LIMIT ?",
        session.session_id, static_cast<std::int64_t>(kNewsListed));
    while (rows.step()) {
        finished.push_back(rows.text(0));
    }
    // Cut at a character boundary: the text is UTF-8 and goes into a model's context.
    const auto cut = [](json& entry, const char* field, std::size_t limit, const char* flag) {
        if (!entry.at(field).is_string() || entry.at(field).get_ref<const std::string&>().size() <= limit) {
            return;
        }
        std::string text = entry.at(field).get<std::string>();
        std::size_t end = limit;
        while (end > 0 && (static_cast<unsigned char>(text[end]) & 0xC0) == 0x80) {
            --end;
        }
        text.resize(end);
        entry[field] = text + " [... cut; bot_requests has the rest]";
        entry[flag] = true;
    };
    json results = json::array();
    std::size_t left = kNewsTotalBytes;
    for (const auto& id : finished) {
        json entry = row(id);
        cut(entry, "result", std::min(kNewsResultBytes, std::max(left, kNewsLeastBytes)), "result_cut");
        cut(entry, "text", kNewsAskedBytes, "text_cut");
        if (entry.at("result").is_string()) {
            left -= std::min(left, entry.at("result").get_ref<const std::string&>().size());
        }
        results.push_back(std::move(entry));
        database_.execute("UPDATE bot_requests SET seen_by_requester = 1 WHERE request_id = ?", id);
    }
    // Finished and not handed out yet: they come with the next check-in.
    Statement rest = database_.query(
        "SELECT COUNT(*) FROM bot_requests WHERE requester_session_id = ? AND seen_by_requester = 0 AND "
        "status IN ('done', 'failed', 'rejected', 'withdrawn')",
        session.session_id);
    rest.step();
    const std::int64_t more = rest.integer(0);
    Statement waiting = database_.query(
        "SELECT COUNT(*) FROM bot_requests WHERE host_session_id = ? AND status = 'queued'", session.session_id);
    waiting.step();
    return {{"results", results},
            {"more", more},
            {"progress", progress},
            {"overdue", overdue},
            {"waiting_for_you", waiting.integer(0)}};
}

json BotControl::admin_list() {
    std::vector<std::string> ids;
    Statement rows = database_.query(
        "SELECT request_id FROM bot_requests ORDER BY status = 'held' DESC, created_at DESC, request_id LIMIT 50");
    while (rows.step()) {
        ids.push_back(rows.text(0));
    }
    json requests = json::array();
    for (const auto& id : ids) {
        requests.push_back(row(id));
    }
    return requests;
}

json BotControl::decide(std::string_view request_id, bool approve) {
    const auto now = to_rfc3339(clock_());
    return database_.transaction([&] {
        Statement found = database_.query("SELECT status, project_id FROM bot_requests WHERE request_id = ?",
                                          request_id);
        if (!found.step()) {
            fail("NOT_FOUND", std::format("bot request {} does not exist", request_id));
        }
        if (found.text(0) == "held") {
            const auto project_id = found.text(1);
            if (approve) {
                database_.execute("UPDATE bot_requests SET status = 'queued' WHERE request_id = ?", request_id);
            } else {
                database_.execute(
                    "UPDATE bot_requests SET status = 'rejected', finished_at = ?, result = ? WHERE request_id = ?",
                    now, "The operator did not release this request.", request_id);
            }
            events_.append("bot_request.decided", {.project_id = project_id}, request_id,
                           {{"request_id", request_id}, {"status", approve ? "queued" : "rejected"}});
        }
        return row(request_id);
    });
}

json BotControl::operator_withdraw(std::string_view request_id, std::string_view reason) {
    const auto now = to_rfc3339(clock_());
    return database_.transaction([&] {
        Statement found = database_.query("SELECT status, project_id FROM bot_requests WHERE request_id = ?",
                                          request_id);
        if (!found.step()) {
            fail("NOT_FOUND", std::format("bot request {} does not exist", request_id));
        }
        const std::string status = found.text(0);
        const std::string project_id = found.text(1);
        if (status == "done" || status == "failed" || status == "rejected" || status == "withdrawn") {
            return row(request_id);
        }
        if (status != "held" && status != "queued" && status != "taken") {
            fail("REQUEST_CLOSED", std::format("bot request {} is {} and cannot be withdrawn", request_id, status));
        }
        const std::string detail = reason.empty() ? "Withdrawn by operator." : std::string(reason);
        database_.execute(
            "UPDATE bot_requests SET status = 'withdrawn', finished_at = ?, withdrawn_at = ?, withdrawn_by = ?, "
            "withdraw_reason = ?, withdrawn_told = 0 WHERE request_id = ?",
            now, now, "operator", detail, request_id);
        events_.append("bot_request.withdrawn", {.project_id = project_id}, request_id,
                       {{"request_id", std::string(request_id)}});
        return row(request_id);
    });
}

json BotControl::row(std::string_view request_id) {
    Statement found = database_.query(
        "SELECT r.request_id, r.action, r.bot, r.text, r.status, r.hold_reason, r.result, r.created_at, r.taken_at, "
        "r.finished_at, r.requester_session_id, rs.label, ra.display_name, r.host_session_id, hs.label, "
        "ha.display_name, hs.host_seen_at, r.project_id, r.progress, r.progress_at, r.withdrawn_at, "
        "r.withdrawn_by, r.withdraw_reason "
        "FROM bot_requests r "
        "JOIN agent_sessions rs ON rs.session_id = r.requester_session_id JOIN agents ra ON ra.agent_id = rs.agent_id "
        "JOIN agent_sessions hs ON hs.session_id = r.host_session_id JOIN agents ha ON ha.agent_id = hs.agent_id "
        "WHERE r.request_id = ?",
        request_id);
    if (!found.step()) {
        fail("NOT_FOUND", std::format("bot request {} does not exist", request_id));
    }
    return {{"request_id", found.text(0)},
            {"action", found.text(1)},
            {"bot", nullable(found.optional_text(2))},
            {"text", nullable(found.optional_text(3))},
            {"status", found.text(4)},
            {"hold_reason", nullable(found.optional_text(5))},
            {"result", nullable(found.optional_text(6))},
            {"created_at", found.text(7)},
            {"taken_at", nullable(found.optional_text(8))},
            {"finished_at", nullable(found.optional_text(9))},
            {"requester",
             {{"session_id", found.text(10)}, {"label", found.text(11)}, {"display_name", found.text(12)}}},
            {"host",
             {{"session_id", found.text(13)},
              {"label", found.text(14)},
              {"display_name", found.text(15)},
              // When the host last asked for requests; null means it has never listened.
              {"last_listened_at", nullable(found.optional_text(16))}}},
            {"project_id", found.text(17)},
            // The host's latest report on a request it is still working on.
            {"progress", nullable(found.optional_text(18))},
            {"progress_at", nullable(found.optional_text(19))},
            {"withdrawn_at", nullable(found.optional_text(20))},
            {"withdrawn_by", nullable(found.optional_text(21))},
            {"withdraw_reason", nullable(found.optional_text(22))}};
}

}  // namespace acm
