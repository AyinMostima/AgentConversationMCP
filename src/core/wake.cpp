#include "wake.hpp"

#include "bot_control.hpp"

#include <algorithm>
#include <format>

namespace acm {

namespace {

json nullable(const std::optional<std::string>& value) {
    return value ? json(*value) : json(nullptr);
}

// The signal goes to the vendor's public entry point, so it must be encrypted.
// Plain http is for an address on this machine, which is what tests use.
bool acceptable_address(const std::string& url) {
    if (url.starts_with("https://") && url.size() > 8) {
        return true;
    }
    return url.starts_with("http://127.0.0.1:") || url.starts_with("http://127.0.0.1/") ||
           url.starts_with("http://localhost:") || url.starts_with("http://localhost/");
}

// A signal `a` uses up budget when it started a run or may have: it was accepted, it was sent
// and no answer came, or it is still on its way (a claim nobody reported on is given up after
// kLostAfterSeconds). Takes one parameter: the moment before which a claim is given up.
const std::string kCounted = "(a.status = 'ok' OR a.maybe_delivered = 1 OR (a.status = 'sending' AND a.created_at > ?))";

}  // namespace

json WakeHooks::set(std::string_view session_id, const json& args) {
    const auto url = require_string(args, "url", 2048);
    if (!acceptable_address(url) || url.find_first_of(" \t\r\n") != std::string::npos) {
        fail("INVALID_ARGUMENT", "url must be an https address (the POST address of the routine's webhook)");
    }
    const auto key = optional_string(args, "key", 512);
    return database_.transaction([&] {
        std::string project_id;
        std::int64_t per_hour = 0;
        std::int64_t per_day = 0;
        {
            Statement session = database_.query(
                "SELECT project_id, wake_per_hour, wake_per_day FROM agent_sessions WHERE session_id = ?", session_id);
            if (!session.step()) {
                fail("NOT_FOUND", std::format("session {} does not exist", session_id));
            }
            project_id = session.text(0);
            per_hour = optional_integer(args, "max_per_hour", session.integer(1), 0, kMostPerHour);
            per_day = optional_integer(args, "max_per_day", session.integer(2), 0, kMostPerDay);
        }
        bool known = false;
        bool enabled = true;
        bool include_text = false;
        {
            Statement existing = database_.query("SELECT enabled, include_text FROM wake_hooks WHERE session_id = ?", session_id);
            known = existing.step();
            enabled = optional_bool(args, "enabled", known ? existing.integer(0) != 0 : true);
            include_text = optional_bool(args, "include_text", known ? existing.integer(1) != 0 : false);
        }
        if (!known && !key) {
            fail("INVALID_ARGUMENT", "key is required: the secret shown with the webhook address");
        }
        if (known) {
            database_.execute(
                "UPDATE wake_hooks SET url = ?, key = COALESCE(?, key), enabled = ?, include_text = ? WHERE session_id = ?",
                url, key, enabled, include_text, session_id);
        } else {
            database_.execute(
                "INSERT INTO wake_hooks (session_id, url, key, enabled, include_text) VALUES (?, ?, ?, ?, ?)", session_id,
                url, *key, enabled, include_text);
        }
        // The budget belongs to the session, not to the hook: it stays when the hook is removed.
        database_.execute("UPDATE agent_sessions SET wake_per_hour = ?, wake_per_day = ? WHERE session_id = ?", per_hour,
                          per_day, session_id);
        // The event records that a hook exists, not where it points or what its key is.
        events_.append("wake_hook.changed", {.project_id = project_id}, session_id,
                       {{"session_id", session_id}, {"enabled", enabled}});
        return view(session_id);
    });
}

json WakeHooks::remove(std::string_view session_id) {
    return database_.transaction([&] {
        Statement session = database_.query("SELECT project_id FROM agent_sessions WHERE session_id = ?", session_id);
        if (!session.step()) {
            fail("NOT_FOUND", std::format("session {} does not exist", session_id));
        }
        const auto project_id = session.text(0);
        if (database_.execute("DELETE FROM wake_hooks WHERE session_id = ?", session_id) > 0) {
            events_.append("wake_hook.changed", {.project_id = project_id}, session_id,
                           {{"session_id", session_id}, {"removed", true}});
        }
        return json{{"session_id", session_id}, {"removed", true}};
    });
}

json WakeHooks::request_test(std::string_view session_id, bool own) {
    // 1: the operator's test. 2: the session's own, which is paid from its budget like any signal.
    const auto changed =
        own ? database_.execute(
                  "UPDATE wake_hooks SET test_requested = CASE WHEN test_requested = 1 THEN 1 ELSE 2 END WHERE session_id = ?",
                  session_id)
            : database_.execute("UPDATE wake_hooks SET test_requested = 1 WHERE session_id = ?", session_id);
    if (changed == 0) {
        fail("NOT_FOUND", std::format("session {} has no wake hook", session_id));
    }
    return view(session_id);
}

json WakeHooks::list() {
    std::vector<std::string> ids;
    Statement rows = database_.query("SELECT session_id FROM wake_hooks ORDER BY session_id");
    while (rows.step()) {
        ids.push_back(rows.text(0));
    }
    json hooks = json::array();
    for (const auto& id : ids) {
        hooks.push_back(view(id));
    }
    return hooks;
}

json WakeHooks::find(std::string_view session_id) {
    if (!database_.query("SELECT 1 FROM wake_hooks WHERE session_id = ?", session_id).step()) {
        return nullptr;
    }
    return view(session_id);
}

std::optional<std::string> WakeHooks::held_until(std::string_view session_id) {
    std::pair<std::int64_t, std::int64_t> budgets[2];
    {
        Statement hook = database_.query(
            "SELECT s.wake_per_hour, s.wake_per_day FROM wake_hooks h JOIN agent_sessions s ON s.session_id = h.session_id "
            "WHERE h.session_id = ? AND h.enabled = 1",
            session_id);
        if (!hook.step()) {
            return std::nullopt;
        }
        budgets[0] = {hook.integer(0), 3600};
        budgets[1] = {hook.integer(1), 24 * 3600};
    }
    const auto moment = clock_();
    std::optional<std::string> until;
    for (const auto& [limit, span] : budgets) {
        if (limit <= 0) {
            continue;
        }
        // With the budget used up, another signal fits once the oldest of the last `limit`
        // has left the span.
        Statement oldest = database_.query(
            "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', a.created_at, ?) FROM wake_attempts a WHERE a.session_id = ? "
            "AND a.reason = 'work' AND a.created_at > ? AND " +
                kCounted + " ORDER BY a.created_at DESC, a.attempt_id DESC LIMIT 1 OFFSET ?",
            std::format("+{} seconds", span), session_id, to_rfc3339(moment - std::chrono::seconds(span)),
            to_rfc3339(moment - std::chrono::seconds(kLostAfterSeconds)), limit - 1);
        if (oldest.step()) {
            std::string free_at = oldest.text(0);
            if (!until || free_at > *until) {
                until = std::move(free_at);
            }
        }
    }
    return until;
}

json WakeHooks::claim() {
    const auto moment = clock_();
    const auto now = to_rfc3339(moment);
    const auto ago = [&](std::int64_t seconds) { return to_rfc3339(moment - std::chrono::seconds(seconds)); };

    struct Candidate {
        std::string session_id;
        std::string project_id;
        std::string url;
        std::string key;
        // 0: no test asked for. 1: the operator's. 2: the session's own.
        std::int64_t test;
        bool include_text;
        std::int64_t requests;
        std::int64_t direct_messages;
        // Work that arrived after the previous signal, and what became of that signal.
        std::int64_t fresh;
        std::optional<std::string> last_attempt_at;
        std::optional<std::string> last_status;
        std::optional<std::string> last_detail;
        // Signals in a row that did not get through, counting back from the latest.
        std::int64_t failures;
        // Requests to a session that owes results that stayed open for a while, and since
        // when the oldest of them waits.
        std::int64_t owed;
        std::optional<std::string> owed_since;
        std::optional<std::string> host_seen_at;
        // The newest message a signal announced, and, when the previous signal announced
        // urgent ones, the message after which they came.
        std::int64_t seen_message_rowid;
        std::optional<std::int64_t> urgent_from;
        // Of owed: requests it took long ago and neither answered nor reported progress on.
        std::int64_t overdue = 0;
    };
    // Messages that do not wait for the budget: urgent ones and the kinds that have to be acted
    // on at once, unread, not withdrawn, meant for this session (its window, a direct
    // conversation, addressed to it, or the operator's urgent call to every session), and
    // newer than the given message.
    struct Urgent {
        std::int64_t count = 0;
        json kinds = json::object();
    };
    const auto urgent_after = [&](const std::string& session_id, std::int64_t rowid) {
        Urgent found;
        Statement rows = database_.query(
            "SELECT m.instant, COUNT(*) FROM message_recipients mr JOIN messages m ON m.message_id = mr.message_id "
            "JOIN conversations c ON c.conversation_id = m.conversation_id "
            "WHERE mr.session_id = ?1 AND mr.status = 'available' AND mr.acknowledged_at IS NULL AND m.rowid > ?2 "
            "AND (m.urgent = 1 OR m.instant IS NOT NULL) AND c.status = 'open' "
            "AND COALESCE(m.sender_session_id, '') <> ?1 "
            "AND (EXISTS (SELECT 1 FROM message_windows t JOIN windows w ON w.window_id = t.window_id "
            "             WHERE t.message_id = m.message_id AND w.session_id = ?1) "
            "     OR ((c.kind = 'direct' OR m.directed = 1 OR (m.sender_kind = 'operator' AND m.urgent = 1)) "
            "         AND NOT EXISTS (SELECT 1 FROM message_windows t WHERE t.message_id = m.message_id))) "
            "AND NOT EXISTS (SELECT 1 FROM message_answers a WHERE a.message_id = m.message_id AND a.kind = 'withdrawn') "
            "AND m.context >= 0 AND EXISTS (SELECT 1 FROM conversation_members cm WHERE cm.conversation_id = c.conversation_id "
            "                AND cm.session_id = ?1 AND cm.removed_at IS NULL AND cm.can_read = 1) "
            "GROUP BY m.instant",
            session_id, rowid);
        while (rows.step()) {
            found.count += rows.integer(1);
            if (!rows.is_null(0)) {
                found.kinds[rows.text(0)] = rows.integer(1);
            }
        }
        return found;
    };
    return database_.transaction([&] {
        std::vector<Candidate> candidates;
        {
            Statement rows = database_.query(
                "SELECT h.session_id, s.project_id, h.url, h.key, h.test_requested, h.include_text, "
                // Work that only this session can pick up.
                "(SELECT COUNT(*) FROM bot_requests r WHERE r.host_session_id = h.session_id AND r.status = 'queued'), "
                "(SELECT COUNT(*) FROM message_recipients mr JOIN messages m ON m.message_id = mr.message_id "
                " JOIN conversations c ON c.conversation_id = m.conversation_id "
                " JOIN conversation_members cm ON cm.conversation_id = c.conversation_id AND cm.session_id = mr.session_id "
                " WHERE mr.session_id = h.session_id AND mr.status = 'available' AND c.kind = 'direct' "
                " AND c.status = 'open' AND cm.removed_at IS NULL AND cm.can_read = 1 AND m.context >= 0 "
                " AND NOT EXISTS (SELECT 1 FROM message_answers a WHERE a.message_id = m.message_id AND a.kind = 'withdrawn')), "
                // The part of it that the previous signal could not have announced.
                "(SELECT COUNT(*) FROM bot_requests r WHERE r.host_session_id = h.session_id AND r.status = 'queued' "
                " AND r.rowid > h.seen_request_rowid) + "
                "(SELECT COUNT(*) FROM message_recipients mr JOIN messages m ON m.message_id = mr.message_id "
                " JOIN conversations c ON c.conversation_id = m.conversation_id "
                " JOIN conversation_members cm ON cm.conversation_id = c.conversation_id AND cm.session_id = mr.session_id "
                " WHERE mr.session_id = h.session_id AND mr.status = 'available' AND c.kind = 'direct' "
                " AND c.status = 'open' AND cm.removed_at IS NULL AND cm.can_read = 1 AND m.context >= 0 "
                " AND NOT EXISTS (SELECT 1 FROM message_answers a WHERE a.message_id = m.message_id AND a.kind = 'withdrawn') AND m.rowid > h.seen_message_rowid), "
                "h.last_attempt_at, h.last_status, h.last_detail, "
                "(SELECT COUNT(*) FROM wake_attempts a WHERE a.session_id = h.session_id AND a.status = 'failed' "
                " AND a.attempt_id > COALESCE((SELECT MAX(o.attempt_id) FROM wake_attempts o "
                " WHERE o.session_id = h.session_id AND o.status = 'ok'), 0)), "
                // What it was asked, alone, since it owes results, and neither answered nor acknowledged.
                "(SELECT COUNT(*) FROM messages m JOIN conversations c ON c.conversation_id = m.conversation_id "
                " AND c.status = 'open' JOIN message_recipients mr ON mr.message_id = m.message_id AND mr.session_id = h.session_id "
                " JOIN conversation_members cm ON cm.conversation_id = m.conversation_id AND cm.session_id = mr.session_id "
                " AND cm.removed_at IS NULL AND cm.can_read = 1 "
                " WHERE s.result_required_since IS NOT NULL AND m.created_at >= s.result_required_since "
                " AND m.created_at >= ? AND m.created_at <= ? AND COALESCE(m.sender_session_id, '') <> h.session_id "
                " AND m.kind IN ('message', 'handoff', 'decision') AND m.context >= 0 AND mr.acknowledged_at IS NULL "
                " AND (c.kind = 'direct' OR m.directed = 1) "
                " AND NOT EXISTS (SELECT 1 FROM message_windows t WHERE t.message_id = m.message_id) "
                " AND NOT EXISTS (SELECT 1 FROM message_answers a WHERE a.message_id = m.message_id "
                "                 AND (a.session_id = h.session_id OR a.kind = 'withdrawn'))), "
                "(SELECT MIN(m.created_at) FROM messages m JOIN conversations c ON c.conversation_id = m.conversation_id "
                " AND c.status = 'open' JOIN message_recipients mr ON mr.message_id = m.message_id AND mr.session_id = h.session_id "
                " JOIN conversation_members cm ON cm.conversation_id = m.conversation_id AND cm.session_id = mr.session_id "
                " AND cm.removed_at IS NULL AND cm.can_read = 1 "
                " WHERE s.result_required_since IS NOT NULL AND m.created_at >= s.result_required_since "
                " AND m.created_at >= ? AND m.created_at <= ? AND COALESCE(m.sender_session_id, '') <> h.session_id "
                " AND m.kind IN ('message', 'handoff', 'decision') AND m.context >= 0 AND mr.acknowledged_at IS NULL "
                " AND (c.kind = 'direct' OR m.directed = 1) "
                " AND NOT EXISTS (SELECT 1 FROM message_windows t WHERE t.message_id = m.message_id) "
                " AND NOT EXISTS (SELECT 1 FROM message_answers a WHERE a.message_id = m.message_id "
                "                 AND (a.session_id = h.session_id OR a.kind = 'withdrawn'))), "
                "s.host_seen_at, h.seen_message_rowid, "
                "(SELECT a.urgent_from_rowid FROM wake_attempts a WHERE a.session_id = h.session_id "
                " ORDER BY a.created_at DESC, a.attempt_id DESC LIMIT 1), "
                // Requests it took long ago and has not answered: owed like a result, since they were taken.
                "(SELECT COUNT(*) FROM bot_requests r WHERE r.host_session_id = h.session_id AND r.status = 'taken' "
                " AND COALESCE(r.progress_at, r.taken_at) <= ? AND r.taken_at >= ?), "
                "(SELECT MIN(COALESCE(r.progress_at, r.taken_at)) FROM bot_requests r WHERE r.host_session_id = h.session_id "
                " AND r.status = 'taken' AND COALESCE(r.progress_at, r.taken_at) <= ? AND r.taken_at >= ?) "
                "FROM wake_hooks h JOIN agent_sessions s ON s.session_id = h.session_id "
                "WHERE h.enabled = 1 AND s.status = 'active' ORDER BY h.session_id",
                ago(kOwedWindowSeconds), ago(kOwedAfterSeconds), ago(kOwedWindowSeconds), ago(kOwedAfterSeconds),
                ago(BotControl::kOverdueSeconds), ago(kOwedWindowSeconds), ago(BotControl::kOverdueSeconds),
                ago(kOwedWindowSeconds));
            while (rows.step()) {
                candidates.push_back(Candidate{rows.text(0),           rows.text(1),           rows.text(2),
                                               rows.text(3),           rows.integer(4),        rows.integer(5) != 0,
                                               rows.integer(6),        rows.integer(7),        rows.integer(8),
                                               rows.optional_text(9),  rows.optional_text(10), rows.optional_text(11),
                                               rows.integer(12),       rows.integer(13),       rows.optional_text(14),
                                               rows.optional_text(15), rows.integer(16),       rows.optional_integer(17)});
                Candidate& added = candidates.back();
                added.overdue = rows.integer(18);
                if (added.overdue > 0) {
                    added.owed += added.overdue;
                    const auto since = rows.optional_text(19);
                    if (since && (!added.owed_since || *since < *added.owed_since)) {
                        added.owed_since = since;
                    }
                }
            }
        }
        json signals = json::array();
        for (const auto& candidate : candidates) {
            const bool operators_test = candidate.test == 1;
            // Signals a moment apart are merged into one, and a session that is listening sees
            // the work by itself. Only a test waits for neither.
            const bool recent = candidate.last_attempt_at && *candidate.last_attempt_at > ago(kMinIntervalSeconds);
            const bool listening = candidate.host_seen_at && *candidate.host_seen_at >= ago(kListeningSeconds);
            // New work is announced as it comes, within the operator's budget (below). What
            // is not repeated is the same announcement: work the previous signal already
            // covered is announced again only after kRepeatSeconds. A signal that the
            // network swallowed was no announcement at all, so it is tried again much
            // sooner, a little less eagerly each time it fails.
            const bool lost = candidate.last_status == std::optional<std::string>("failed") &&
                              !candidate.last_detail.value_or("").starts_with("HTTP ");
            const std::int64_t doubling = std::min<std::int64_t>(std::max<std::int64_t>(candidate.failures, 1) - 1, 8);
            const std::int64_t wait = lost ? std::min(kRepeatSeconds, kRetryBaseSeconds << doubling) : kRepeatSeconds;
            const bool repeat_due = !candidate.last_attempt_at || *candidate.last_attempt_at <= ago(wait);
            const bool waiting = candidate.requests + candidate.direct_messages > 0;
            // Results that are owed are no news, so they do not count as fresh: they are
            // announced at their own, slower pace for as long as they are owed.
            const std::string owed_since = candidate.owed_since.value_or("9999");
            const std::int64_t owed_every = owed_since <= ago(kOwedRareAfterSeconds)   ? kOwedRareRepeatSeconds
                                            : owed_since <= ago(kOwedSlowAfterSeconds) ? kOwedSlowRepeatSeconds
                                                                                        : kOwedRepeatSeconds;
            const bool owed_due =
                candidate.owed > 0 && (!candidate.last_attempt_at || *candidate.last_attempt_at <= ago(owed_every));
            const bool ordinary_due =
                !recent && !listening && ((waiting && (candidate.fresh > 0 || repeat_due)) || owed_due);

            // What does not wait for the budget. A new one is announced when it comes. While
            // the signal that announced some did not get through, they are announced again:
            // after the usual wait for a failure, and for a signal nobody reported on (the
            // gateway went down with it) once it is given up. Which ones they are is worked
            // out afresh each time, so that one read or withdrawn since is not announced.
            const bool unsettled = candidate.urgent_from && candidate.last_status != std::optional<std::string>("ok");
            const std::int64_t from =
                unsettled ? std::min(*candidate.urgent_from, candidate.seen_message_rowid) : candidate.seen_message_rowid;
            const Urgent urgent = urgent_after(candidate.session_id, from);
            const std::int64_t fresh_urgent =
                unsettled ? urgent_after(candidate.session_id, candidate.seen_message_rowid).count : urgent.count;
            const std::int64_t patience =
                candidate.last_status == std::optional<std::string>("sending") ? kLostAfterSeconds : wait;
            const bool again = unsettled && urgent.count > 0 && candidate.last_attempt_at &&
                               *candidate.last_attempt_at <= ago(patience);
            // A listening session polls every few seconds, so one that was not seen for a few
            // of them is not reading: an urgent message does not wait out the longer span.
            const bool reading = candidate.host_seen_at && *candidate.host_seen_at >= ago(kUrgentListeningSeconds);
            const bool urgent_due = !recent && !reading && (fresh_urgent > 0 || again);

            if (candidate.test == 0 && !urgent_due && !ordinary_due) {
                continue;
            }
            // The operator's budget. Nothing is marked as announced here, so the signal that
            // goes out once one fits covers everything that came in the meantime. A test the
            // session asked for itself is paid from the budget like any other signal.
            if (!operators_test && !urgent_due && held_until(candidate.session_id)) {
                continue;
            }
            database_.execute(
                "INSERT INTO wake_attempts (session_id, created_at, reason, status, urgent_from_rowid) "
                "VALUES (?, ?, ?, 'sending', ?)",
                candidate.session_id, now, urgent_due ? "urgent" : operators_test ? "test" : "work",
                urgent.count > 0 ? std::optional<std::int64_t>(from) : std::nullopt);
            const std::int64_t attempt_id = database_.last_insert_rowid();
            database_.execute(
                "UPDATE wake_hooks SET last_attempt_at = ?, last_status = 'sending', last_detail = NULL, "
                "test_requested = 0, "
                // Everything stored up to this point is covered by this signal.
                "seen_request_rowid = (SELECT COALESCE(MAX(rowid), 0) FROM bot_requests), "
                "seen_message_rowid = (SELECT COALESCE(MAX(rowid), 0) FROM messages) WHERE session_id = ?",
                now, candidate.session_id);
            // All that leaves this machine: that work waits, and how much.
            json body = {{"source", "acm"},
                         {"pending_requests", candidate.requests},
                         {"unread_direct_messages", candidate.direct_messages}};
            if (candidate.owed > candidate.overdue) {
                body["owed_replies"] = candidate.owed - candidate.overdue;
            }
            if (candidate.overdue > 0) {
                body["overdue_requests"] = candidate.overdue;
            }
            if (urgent.count > 0) {
                body["urgent_messages"] = urgent.count;
                if (!urgent.kinds.empty()) {
                    body["instant"] = urgent.kinds;
                }
            }
            if (candidate.test != 0) {
                body["test"] = true;
            }
            // A signal for something urgent says that and no more: the run it starts fetches
            // what waits by itself, and older instructions are not sent along with it.
            if (candidate.include_text && candidate.requests > 0 && !urgent_due) {
                // The instructions themselves, oldest first, so they show up in the
                // bot's own conversation: as many as fit, and always the first. They are
                // marked as carried by this signal.
                json carried = json::array();
                std::size_t bytes = 0;
                Statement queued = database_.query(
                    "SELECT r.request_id, r.action, r.bot, r.text, ra.display_name, rs.label FROM bot_requests r "
                    "JOIN agent_sessions rs ON rs.session_id = r.requester_session_id "
                    "JOIN agents ra ON ra.agent_id = rs.agent_id "
                    "WHERE r.host_session_id = ? AND r.status = 'queued' ORDER BY r.created_at, r.request_id LIMIT 5",
                    candidate.session_id);
                while (queued.step()) {
                    const std::size_t size = queued.optional_text(3).value_or("").size();
                    if (!carried.empty() && bytes + size > kCarriedBytes) {
                        break;
                    }
                    bytes += size;
                    carried.push_back({{"request_id", queued.text(0)},
                                       {"action", queued.text(1)},
                                       {"bot", nullable(queued.optional_text(2))},
                                       {"text", nullable(queued.optional_text(3))},
                                       {"from", std::format("{} ({})", queued.text(4), queued.text(5))}});
                }
                for (const auto& request : carried) {
                    database_.execute("UPDATE bot_requests SET delivery_attempt_id = ? WHERE request_id = ?", attempt_id,
                                      request.at("request_id").get<std::string>());
                }
                body["requests"] = std::move(carried);
            }
            signals.push_back({{"attempt_id", attempt_id},
                               {"session_id", candidate.session_id},
                               {"url", candidate.url},
                               {"key", candidate.key},
                               {"body", body}});
        }
        return json{{"signals", signals}};
    });
}

json WakeHooks::report(const json& args) {
    const auto attempt_id = optional_integer(args, "attempt_id", 1, INT64_MAX);
    if (!attempt_id) {
        fail("INVALID_ARGUMENT", "attempt_id is required");
    }
    const bool ok = optional_bool(args, "ok", false);
    const auto http_status = optional_integer(args, "http_status", 0, 999);
    const auto detail = optional_string(args, "detail", 500);
    // Sent, and no answer came: the other side may have started a run all the same.
    const bool maybe_delivered = !ok && optional_bool(args, "maybe_delivered", false);
    const auto now = to_rfc3339(clock_());
    return database_.transaction([&] {
        Statement found = database_.query(
            "SELECT a.session_id, a.status, s.project_id FROM wake_attempts a "
            "JOIN agent_sessions s ON s.session_id = a.session_id WHERE a.attempt_id = ?",
            *attempt_id);
        if (!found.step()) {
            fail("NOT_FOUND", std::format("wake attempt {} does not exist", *attempt_id));
        }
        const auto session_id = found.text(0);
        const auto project_id = found.text(2);
        if (found.text(1) == "sending") {
            const std::string status = ok ? "ok" : "failed";
            database_.execute(
                "UPDATE wake_attempts SET status = ?, http_status = ?, detail = ?, maybe_delivered = ? WHERE attempt_id = ?",
                status, http_status, detail, maybe_delivered, *attempt_id);
            database_.execute(
                "UPDATE wake_hooks SET last_status = ?, last_detail = ?, last_ok_at = CASE WHEN ? THEN ? ELSE "
                "last_ok_at END WHERE session_id = ?",
                status, detail, ok, now, session_id);
            // What the signal carried: accepted means the bot has it, refused means it is still waiting.
            if (ok) {
                std::vector<std::string> delivered;
                Statement carried = database_.query(
                    "SELECT request_id FROM bot_requests WHERE delivery_attempt_id = ? AND status = 'queued'",
                    *attempt_id);
                while (carried.step()) {
                    delivered.push_back(carried.text(0));
                }
                for (const auto& request_id : delivered) {
                    database_.execute("UPDATE bot_requests SET status = 'taken', taken_at = ? WHERE request_id = ?", now,
                                      request_id);
                    events_.append("bot_request.taken", {.project_id = project_id, .actor_id = session_id}, request_id,
                                   {{"request_id", request_id}, {"delivered_by", "wake_hook"}});
                }
            } else {
                database_.execute("UPDATE bot_requests SET delivery_attempt_id = NULL WHERE delivery_attempt_id = ?",
                                  *attempt_id);
            }
            events_.append("wake.sent", {.project_id = project_id}, session_id,
                           {{"session_id", session_id},
                            {"ok", ok},
                            {"http_status", http_status ? json(*http_status) : json(nullptr)}});
        }
        // The hook may have been removed while the gateway was sending.
        return find(session_id);
    });
}

json WakeHooks::view(std::string_view session_id) {
    const auto moment = clock_();
    const auto held = held_until(session_id);
    const auto hour_ago = to_rfc3339(moment - std::chrono::hours(1));
    const auto day_ago = to_rfc3339(moment - std::chrono::hours(24));
    const auto given_up = to_rfc3339(moment - std::chrono::seconds(kLostAfterSeconds));
    const std::string used = "(SELECT COUNT(*) FROM wake_attempts a WHERE a.session_id = h.session_id AND a.reason = ";
    Statement row = database_.query(
        "SELECT h.session_id, h.url, h.enabled, h.last_attempt_at, h.last_status, h.last_detail, h.last_ok_at, "
        "h.test_requested, (SELECT COUNT(*) FROM wake_attempts a WHERE a.session_id = h.session_id), h.include_text, "
        "s.wake_per_hour, s.wake_per_day, " +
            used + "'work' AND a.created_at > ? AND " + kCounted + "), " + used + "'work' AND a.created_at > ? AND " +
            kCounted + "), " + used + "'urgent' AND a.created_at > ? AND " + kCounted +
            ") FROM wake_hooks h JOIN agent_sessions s ON s.session_id = h.session_id WHERE h.session_id = ?",
        hour_ago, given_up, day_ago, given_up, day_ago, given_up, session_id);
    if (!row.step()) {
        fail("NOT_FOUND", std::format("session {} has no wake hook", session_id));
    }
    return {{"session_id", row.text(0)},
            {"url", row.text(1)},
            {"enabled", row.integer(2) != 0},
            {"has_key", true},
            {"last_attempt_at", nullable(row.optional_text(3))},
            {"last_status", nullable(row.optional_text(4))},
            {"last_detail", nullable(row.optional_text(5))},
            {"last_ok_at", nullable(row.optional_text(6))},
            {"test_requested", row.integer(7) != 0},
            {"attempts", row.integer(8)},
            {"include_text", row.integer(9) != 0},
            // The session's budget, what was used of it, and when the next signal fits while it is used up.
            {"max_per_hour", row.integer(10)},
            {"max_per_day", row.integer(11)},
            {"sent_last_hour", row.integer(12)},
            {"sent_last_day", row.integer(13)},
            // Signals for urgent messages: outside the budget, so counted by themselves.
            {"urgent_last_day", row.integer(14)},
            {"held_until", nullable(held)}};
}

}  // namespace acm
