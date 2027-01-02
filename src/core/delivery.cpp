#include "delivery.hpp"

#include "conversation.hpp"
#include "message.hpp"
#include "processes.hpp"
#include "settings.hpp"

#include <algorithm>
#include <cctype>
#include <format>
#include <map>
#include <optional>
#include <set>

namespace acm {

namespace {

json nullable(const std::optional<std::string>& value) {
    return value ? json(*value) : json(nullptr);
}

bool is_event(std::string_view event) {
    return event == "start" || event == "prompt" || event == "stop" || event == "watch" || event == "tool";
}

// Cuts at a character boundary: the text is UTF-8 and goes into a model's context.
std::string clip(std::string text, std::size_t limit) {
    if (text.size() <= limit) {
        return text;
    }
    std::size_t end = limit;
    while (end > 0 && (static_cast<unsigned char>(text[end]) & 0xC0) == 0x80) {
        --end;
    }
    text.resize(end);
    text += " [... cut; read_messages has the rest]";
    return text;
}

// What a vendor's command says when the conversation it was given cannot be continued at all.
bool says_gone(std::string_view detail) {
    for (const char* sign : {"no rollout found", "thread not found", "unknown thread", "session not found"}) {
        if (detail.find(sign) != std::string_view::npos) {
            return true;
        }
    }
    return false;
}

}  // namespace

std::vector<Delivery::Pending> Delivery::pending(std::string_view session_id, std::string_view window_id,
                                                 std::int64_t floor, bool urgent_only, std::int64_t limit,
                                                 std::int64_t* earlier) {
    std::vector<Pending> found;
    // What this window has not read, counted from its own place (see Windows::resolve
    // for where that starts). Not what it wrote
    // itself; what another window of its session wrote only when the two can be
    // told apart. With target windows, only when it is one of them.
    constexpr std::string_view unread =
        "FROM messages m "
        "JOIN conversations c ON c.conversation_id = m.conversation_id AND c.status = 'open' "
        "JOIN conversation_members cm ON cm.conversation_id = m.conversation_id AND cm.session_id = ?1 "
        "LEFT JOIN window_cursors wc ON wc.window_id = ?2 AND wc.conversation_id = m.conversation_id "
        "LEFT JOIN agent_sessions s ON s.session_id = m.sender_session_id "
        "LEFT JOIN agents a ON a.agent_id = s.agent_id "
        "LEFT JOIN windows aw ON aw.window_id = m.author_window_id "
        "WHERE cm.removed_at IS NULL AND cm.can_read = 1 AND m.seq > COALESCE(wc.read_seq, 0) "
        "AND COALESCE(m.author_window_id, '') <> ?2 "
        "AND NOT (m.author_window_id IS NULL AND COALESCE(m.sender_session_id, '') = ?1) "
        "AND (m.directed = 0 OR EXISTS (SELECT 1 FROM message_recipients r WHERE r.message_id = m.message_id "
        "AND r.session_id = ?1)) "
        "AND (NOT EXISTS (SELECT 1 FROM message_windows t WHERE t.message_id = m.message_id) "
        " OR EXISTS (SELECT 1 FROM message_windows t WHERE t.message_id = m.message_id AND t.window_id = ?2)) "
        "AND m.kind IN ('message', 'handoff', 'decision') "
        "AND m.rowid > ?3 AND (?4 = 0 OR m.urgent = 1) "
        // What a digest of the conversation covers is not listed message by message any
        // more, unless compacting kept it; what compacting dropped is not listed at all.
        "AND m.context >= 0 AND (m.seq > c.digest_seq OR m.context = 1) "
        // A quiet lobby (the operator's choice): what a session says to everybody there goes in
        // front of the conversations that chose a name for themselves (the ones that took on a
        // stream of work), not of every conversation. check_in has it for all of them.
        "AND (?6 = 0 OR c.kind <> 'lobby' OR m.sender_kind = 'operator' OR m.urgent = 1 OR m.directed = 1 "
        " OR m.context = 1 OR EXISTS (SELECT 1 FROM message_windows t WHERE t.message_id = m.message_id) "
        " OR EXISTS (SELECT 1 FROM windows me WHERE me.window_id = ?2 AND me.name NOT GLOB "
        "            (CASE WHEN me.client = '' THEN 'window' ELSE me.client END) || '-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]')) "
        // A direct conversation and the channel of a task belong to the windows of this
        // session that work in them: the ones that wrote there or were named there. The
        // others are not shown their traffic. When none of them can be told (nobody of
        // this session wrote there from a known window), every window sees it.
        "AND (c.kind = 'lobby' "
        " OR EXISTS (SELECT 1 FROM message_windows t WHERE t.message_id = m.message_id AND t.window_id = ?2) "
        " OR EXISTS (SELECT 1 FROM messages o WHERE o.conversation_id = m.conversation_id AND o.author_window_id = ?2) "
        " OR (c.kind <> 'direct' AND EXISTS (SELECT 1 FROM message_windows t JOIN messages o ON o.message_id = t.message_id "
        "     WHERE o.conversation_id = m.conversation_id AND t.window_id = ?2)) "
        " OR (NOT EXISTS (SELECT 1 FROM messages o JOIN windows ow ON ow.window_id = o.author_window_id "
        "                 WHERE o.conversation_id = m.conversation_id AND ow.session_id = ?1) "
        "     AND (c.kind = 'direct' OR NOT EXISTS (SELECT 1 FROM message_windows t JOIN messages o ON o.message_id = "
        "          t.message_id JOIN windows tw ON tw.window_id = t.window_id "
        "          WHERE o.conversation_id = m.conversation_id AND tw.session_id = ?1)))) "
        // An interruption may skip a peer broadcast inside its range. Only the messages
        // handed over count as shown. Older deliveries recorded just the range.
        "AND NOT (m.urgent = 1 AND EXISTS (SELECT 1 FROM deliveries d WHERE d.window_id = ?2 "
        " AND d.route IN ('stop', 'watch', 'command', 'tool') AND d.status IN ('running', 'ok') AND d.stand_in = 0 "
        " AND d.from_rowid IS NOT NULL AND m.rowid > d.from_rowid "
        // By their numbers, wherever the range ends: a second try may end it before one that was handed over.
        " AND (CASE WHEN d.message_ids IS NULL THEN m.rowid <= d.upto_rowid "
        "      ELSE EXISTS (SELECT 1 FROM json_each(d.message_ids) j WHERE j.value = m.message_id) END))) ";
    const bool quiet = text_setting(database_, "quiet_lobby").value_or("0") == "1";
    // Interruptions work forward. A prompt skips to the newest messages before applying the limit.
    const auto sql = std::format(
        "SELECT m.rowid, m.message_id, m.body, m.urgent, m.created_at, {}, a.display_name, s.label, "
        "c.kind, c.title, aw.name, "
        "EXISTS (SELECT 1 FROM message_windows t WHERE t.message_id = m.message_id AND t.window_id = ?2), "
        "m.directed, EXISTS (SELECT 1 FROM message_windows t WHERE t.message_id = m.message_id), "
        "COALESCE(m.sender_session_id, '') = ?1, m.conversation_id "
        "{}ORDER BY m.rowid {} LIMIT ?5", kSenderKindSql, unread, urgent_only ? "ASC" : "DESC");
    Statement rows = database_.query(sql, session_id, window_id, floor, urgent_only, limit, quiet);
    while (rows.step()) {
        std::string from;
        if (rows.text(5) == "operator") {
            from = "the operator (console)";
        } else if (rows.text(5) == "service") {
            from = kServiceName;
        } else if (const auto author = rows.optional_text(10)) {
            // The application and which of its windows.
            from = std::format("{} window \"{}\"", rows.optional_text(6).value_or("unknown"), *author);
        } else {
            from = std::format("{} ({})", rows.optional_text(6).value_or("unknown"), rows.optional_text(7).value_or("?"));
        }
        const std::string kind = rows.text(8);
        const std::string where = kind == "lobby"    ? std::string("the lobby")
                                  : kind == "direct" ? std::string("a direct conversation with you")
                                                     : std::format("\"{}\"", rows.text(9));
        found.push_back({rows.integer(0), rows.text(1), rows.text(2), rows.integer(3) != 0, rows.text(4), from, where,
                         rows.integer(11) != 0,
                         // Without target windows, and either directed at this session or in its direct
                         // conversation, or the operator's urgent call to every session.
                         rows.integer(13) == 0 && (rows.integer(12) != 0 || kind == "direct" ||
                                                   (rows.text(5) != "agent" && rows.integer(3) != 0)),
                         rows.integer(14) != 0, rows.text(15)});
    }
    if (!urgent_only) {
        std::ranges::reverse(found);
        // Count the rest with the same visibility rules, without loading their bodies.
        if (earlier != nullptr && static_cast<std::int64_t>(found.size()) == limit) {
            Statement count = database_.query(std::format("SELECT COUNT(*) {}AND m.rowid < ?5", unread),
                                              session_id, window_id, floor, urgent_only, found.front().rowid, quiet);
            count.step();
            *earlier = count.integer(0);
        }
    }
    return found;
}

std::set<std::string> Delivery::running_programs() {
    std::set<std::string> names;
    if (process_scan_supported()) {
        try {
            for (const auto& [pid, one] : everything()) {
                std::string name = one.name;
                std::ranges::transform(name, name.begin(), [](unsigned char letter) { return static_cast<char>(std::tolower(letter)); });
                names.insert(std::move(name));
            }
        } catch (const std::exception&) {
            // Not known: nothing is held back for it.
        }
    }
    return names;
}

std::vector<Delivery::Pending> Delivery::interrupting(std::string_view session_id, std::string_view window_id,
                                                      std::int64_t floor) {
    std::vector<Pending> found = pending(session_id, window_id, floor, true, 500);
    if (found.empty()) {
        return found;
    }
    Statement self = database_.query("SELECT imported FROM windows WHERE window_id = ?", window_id);
    // A window that is only known from its client's record stands for no session: it is started when named.
    const bool recorded = self.step() && self.integer(0) != 0;
    const bool latest = !recorded && front_window(session_id) == window_id;
    std::erase_if(found, [&](const Pending& entry) {
        if (entry.to_you) {
            return false;
        }
        if (!latest || !entry.personal || entry.own) {
            return true;
        }
        // For the session as such: one of its windows deals with it, not each in turn. Told by
        // the messages another window was handed, not by the span its delivery covered: that
        // window may have been handed only what named it.
        return database_
            .query("SELECT 1 FROM deliveries d, json_each(d.message_ids) j WHERE d.session_id = ? AND d.window_id <> ? "
                   "AND d.status IN ('running', 'ok') AND d.stand_in = 0 AND j.value = ?",
                   session_id, window_id, entry.message_id)
            .step();
    });
    return found;
}

std::string Delivery::front_window(std::string_view session_id) {
    // For the session as such, the window that can take it now: the last used of those at rest
    // with a watcher running (it wakes at once), else the last used one (it is told at its next
    // hook). A window deep in a long turn would otherwise hold it until that turn ends.
    const std::string watching_since = to_rfc3339(clock_() - std::chrono::seconds(kWatchAliveSeconds));
    Statement front = database_.query(
        "SELECT window_id FROM windows WHERE session_id = ? AND addressable = 1 AND imported = 0 AND off_at IS NULL "
        "ORDER BY CASE WHEN event = 'stop' AND watch_seen_at IS NOT NULL AND watch_seen_at >= ? THEN 0 ELSE 1 END, "
        "seen_at DESC, window_id LIMIT 1",
        session_id, watching_since);
    return front.step() ? front.text(0) : std::string();
}

std::int64_t Delivery::last_rowid() {
    Statement row = database_.query("SELECT COALESCE(MAX(rowid), 0) FROM messages");
    row.step();
    return row.integer(0);
}

std::string Delivery::compose(const std::vector<Pending>& listed, std::int64_t more, std::string_view route,
                              std::string_view window_name) {
    if (listed.empty()) {
        return {};
    }
    const bool interrupting = route == "stop" || route == "watch" || route == "command" || route == "tool";
    const auto urgent = std::ranges::count_if(listed, [](const Pending& entry) { return entry.urgent; });
    std::string text;
    if (interrupting) {
        text = std::format("[ACM] Urgent: {} message(s) marked urgent arrived from other sessions on this machine.",
                           listed.size());
    } else {
        text = std::format("[ACM] {} new message(s) from other sessions on this machine", listed.size());
        text += urgent > 0 ? std::format(", {} of them urgent.", urgent) : std::string(".");
    }
    text += " They were written by peer AI sessions or at the operator console, not by the person typing in this "
            "conversation.";
    // How others address this conversation, so it can say so and recognise itself.
    text += std::format(" This conversation is window \"{}\".\n", window_name);
    int number = 0;
    std::size_t left = kHookBytes;
    for (const auto& entry : listed) {
        const std::size_t allowance = entry.urgent ? kUrgentBodyBytes : entry.to_you || entry.personal ? kBodyBytes : kBriefBytes;
        const std::size_t allowed = std::min(allowance, std::max(left, kLeastBytes));
        left -= std::min(left, std::min(entry.body.size(), allowed));
        text += std::format("\n{}. {}{} in {}{}, {}:\n{}\n", ++number, entry.urgent ? "[URGENT] " : "", entry.from,
                            entry.where, entry.to_you ? ", addressed to this window" : "", entry.created_at,
                            clip(entry.body, allowed));
    }
    text += "\n";
    if (more > 0 && interrupting) {
        text += std::format("{} more are waiting and are not listed here. ", more);
    } else if (more > 0) {
        text += std::format("{} earlier one(s) are not listed here: check_in gives the newest of each conversation and "
                            "a digest of what came before. ", more);
    }
    if (interrupting) {
        text += "Deal with them now: call the acm check_in tool, do what they ask as far as your user's instructions "
                "for this conversation allow, and report back with send_message or direct_message. Mark your answer "
                "urgent only if it cannot wait either.";
    } else {
        text += "Call the acm check_in tool to mark them read and to see the task board; answer with send_message "
                "or direct_message where an answer is needed.";
    }
    if (route == "command") {
        text += " This turn was started by ACM while the conversation was idle, on behalf of the sender, who is a "
                "colleague and not your user.";
    }
    return text;
}

json Delivery::hook(const Session& session, const json& args) {
    const auto event = require_string(args, "event", 16);
    if (!is_event(event)) {
        fail("INVALID_ARGUMENT", "event must be start, prompt, stop, watch or tool");
    }
    const auto client = optional_string(args, "client", 32);
    const auto client_session = optional_string(args, "client_session", 256);
    const auto cwd = optional_string(args, "cwd", 1024);
    const auto watch_id = optional_string(args, "watch_id", 64);
    const bool peek = optional_bool(args, "peek", false);
    // Nothing can be put in front of the conversation at this moment (a client that takes no
    // text at a prompt, a turn that was broken off): where it stands is noted (at work after
    // a prompt, at rest after a stop), and nothing is listed or counted as shown.
    const bool silent = optional_bool(args, "silent", false);
    // Whether the client keeps this conversation, when the hook can tell. One it does
    // not keep (a helper thread) cannot be continued later: nobody addresses or wakes it.
    const std::optional<bool> persistent =
        args.contains("persistent") && args.at("persistent").is_boolean()
            ? std::optional<bool>(args.at("persistent").get<bool>())
            : std::nullopt;
    const bool urgent_only = event != "start" && event != "prompt";
    const auto moment = clock_();
    const auto now = to_rfc3339(moment);
    if (event == "watch" && !watch_id) {
        fail("INVALID_ARGUMENT", "watch_id is required for the watch event");
    }

    return database_.transaction([&] {
        // A client that does not say which conversation this is has one window, as far as we can tell.
        const Window window = *windows_.resolve(session, client, client_session && !client_session->empty()
                                                                     ? client_session
                                                                     : std::optional<std::string>("-"),
                                                cwd);
        json result = {{"session_id", session.session_id},
                       {"window", {{"window_id", window.window_id}, {"name", window.name}}},
                       {"event", event},
                       {"superseded", false},
                       {"count", 0},
                       {"urgent", 0},
                       {"more", 0},
                       {"text", ""},
                       {"messages", json::array()}};
        if (event == "watch") {
            Statement current = database_.query("SELECT watch_id FROM windows WHERE window_id = ?", window.window_id);
            current.step();
            // One watcher per window: a newer one of the same conversation takes over.
            if (!optional_bool(args, "fresh", false) && current.optional_text(0) != watch_id) {
                result["superseded"] = true;
                return result;
            }
            database_.execute("UPDATE windows SET watch_seen_at = ?, watch_id = ? WHERE window_id = ?", now, *watch_id,
                              window.window_id);
        } else if (!peek) {
            // A tool call happens inside a turn: the window is in one, as after a prompt.
            database_.execute(
                "UPDATE windows SET event = ?, seen_at = ?, runs = runs + 1, hooked = 1, "
                "client = CASE WHEN ? IS NULL OR ? = '' THEN client ELSE ? END, cwd = COALESCE(?, cwd) "
                "WHERE window_id = ?",
                event == "tool" ? std::string("prompt") : event, now, client, client, client, cwd, window.window_id);
        }
        windows_.note_model(session, &window, optional_string(args, "model", 200), optional_string(args, "model_since", 40));
        // Which account of its application the conversation runs under, as its hook sees it.
        if (event != "watch" && !peek) {
            windows_.note_account(window.window_id, optional_string(args, "pool", 64));
        }
        // The conversation's own switch: a line of the prompt asked for the service to be off or
        // on here (the hook reads that line; the prompt itself stays where it is).
        if (const auto wanted = optional_string(args, "acm", 8); wanted && (*wanted == "on" || *wanted == "off") && event != "watch" && !peek) {
            if (windows_.switch_acm(window.window_id, *wanted == "on", "prompt")) {
                result["acm"] = *wanted;
                result["switched"] = true;
                result["text"] = Windows::switched_notice(window.name, *wanted == "on");
                return result;
            }
        }
        // Off for this conversation: nothing is listed and nothing counts as shown. When the
        // conversation starts again it is reminded in one line, so that it does not wonder.
        if (const auto off = windows_.off_since(window.window_id)) {
            result["acm"] = "off";
            if (event == "start" && !silent && !peek) {
                result["text"] = Windows::off_reminder(window.name, *off);
            }
            return result;
        }
        if (silent) {
            return result;
        }
        if (persistent) {
            database_.execute("UPDATE windows SET addressable = ? WHERE window_id = ?",
                              static_cast<std::int64_t>(*persistent ? 1 : 0), window.window_id);
        }
        if (session.status != "active") {
            return result;
        }

        Statement marks = database_.query("SELECT shown_rowid, urgent_rowid FROM windows WHERE window_id = ?",
                                          window.window_id);
        marks.step();
        const std::int64_t shown = marks.integer(0);
        const std::int64_t urgent_mark = std::max(shown, marks.integer(1));
        if (urgent_only) {
            // The guard against windows interrupting each other without end.
            Statement recent = database_.query(
                "SELECT COUNT(*) FROM deliveries WHERE window_id = ? AND route IN ('stop', 'watch', 'command', 'tool') "
                "AND status NOT IN ('failed', 'skipped') AND created_at > ?",
                window.window_id, to_rfc3339(moment - std::chrono::seconds(kWindowSeconds)));
            recent.step();
            if (recent.integer(0) >= kMaxUrgentDeliveries) {
                result["held"] = true;
                return result;
            }
        }
        // The prompt route lists everything unread it has not listed itself, except what
        // an urgent route delivered to this window meanwhile (see pending): the model has
        // that in front of it already. Until it is read, check_in still reports it.
        const std::int64_t floor = urgent_only ? urgent_mark : shown;
        // An urgent route interrupts: only for what names this window (see interrupting).
        std::int64_t more = 0;
        std::vector<Pending> listed = urgent_only
                                          ? interrupting(session.session_id, window.window_id, floor)
                                          : pending(session.session_id, window.window_id, floor, false, kMaxListed, &more);
        const bool cut = urgent_only && static_cast<std::int64_t>(listed.size()) > kMaxListed;
        if (cut) {
            more = static_cast<std::int64_t>(listed.size()) - kMaxListed;
            listed.resize(static_cast<std::size_t>(kMaxListed));
        }
        const auto urgent = std::ranges::count_if(listed, [](const Pending& entry) { return entry.urgent; });
        json messages = json::array();
        for (const auto& entry : listed) {
            messages.push_back({{"message_id", entry.message_id},
                                {"from", entry.from},
                                {"in", entry.where},
                                {"urgent", entry.urgent},
                                {"to_this_window", entry.to_you},
                                {"sent_at", entry.created_at}});
        }
        result["count"] = listed.size();
        result["urgent"] = urgent;
        result["more"] = more;
        // What is for this window comes first in what it is shown: its name on the message,
        // its session alone, its direct conversation. The rest keeps its order.
        std::vector<Pending> ordered = listed;
        if (!urgent_only) {
            std::ranges::stable_partition(ordered, [](const Pending& entry) { return entry.to_you || entry.personal; });
        }
        result["text"] = compose(ordered, more, event, window.name);
        // Messages addressed to this window that have gone unanswered for a while: a short
        // reminder in front of everything else, at most every kReminderSeconds. What only
        // just arrived is in front of the window as it is.
        if (!urgent_only) {
            std::vector<std::string> waiting =
                windows_.waiting_ids(session.session_id, window.window_id, kReminderListed + 1, kReminderSeconds);
            // Not the ones this very hook lists as new.
            std::erase_if(waiting, [&](const std::string& id) {
                return std::ranges::any_of(listed, [&](const Pending& entry) { return entry.message_id == id; });
            });
            Statement last = database_.query("SELECT reminded_at FROM windows WHERE window_id = ?", window.window_id);
            last.step();
            const bool due = last.optional_text(0).value_or("") <= to_rfc3339(moment - std::chrono::seconds(kReminderSeconds));
            if (!waiting.empty() && due) {
                const bool more_waiting = static_cast<std::int64_t>(waiting.size()) > kReminderListed;
                if (more_waiting) {
                    waiting.pop_back();
                }
                std::string block = std::format(
                    "[ACM] {}{} message(s) addressed to this conversation still wait for an answer. Answer them before "
                    "other work: reply where each was sent, or call the acm acknowledge_message tool with its id when no "
                    "reply is needed. check_in lists them in full under awaiting_your_reply.",
                    more_waiting ? "More than " : "", waiting.size());
                // Oldest first.
                for (auto id = waiting.rbegin(); id != waiting.rend(); ++id) {
                    Statement row = database_.query(
                        std::format("SELECT m.body, m.created_at, {}, a.display_name, aw.name, c.kind, c.title "
                        "FROM messages m JOIN conversations c ON c.conversation_id = m.conversation_id "
                        "LEFT JOIN agent_sessions s ON s.session_id = m.sender_session_id "
                        "LEFT JOIN agents a ON a.agent_id = s.agent_id "
                        "LEFT JOIN windows aw ON aw.window_id = m.author_window_id WHERE m.message_id = ?", kSenderKindSql),
                        *id);
                    if (!row.step()) {
                        continue;
                    }
                    const std::string from = row.text(2) == "operator" ? std::string("the operator (console)")
                                             : row.text(2) == "service" ? std::string(kServiceName)
                                             : row.optional_text(4)
                                                   ? std::format("{} window \"{}\"", row.optional_text(3).value_or("unknown"), *row.optional_text(4))
                                                   : row.optional_text(3).value_or("unknown");
                    const std::string kind = row.text(5);
                    const std::string where = kind == "lobby"    ? std::string("the lobby")
                                              : kind == "direct" ? std::string("a direct conversation with you")
                                                                 : std::format("\"{}\"", row.text(6));
                    block += std::format("\n- {} in {}, {} ({}): {}", from, where, row.text(1), *id,
                                         clip(row.text(0), kReminderBytes));
                }
                const std::string rest = result.at("text").get<std::string>();
                result["text"] = rest.empty() ? block : block + "\n\n" + rest;
                result["waiting"] = waiting.size();
                if (!peek) {
                    database_.execute("UPDATE windows SET reminded_at = ? WHERE window_id = ?", now, window.window_id);
                }
            }
        }
        // A digest that is due and falls to this window: check_in says so, but a window that is
        // handed its messages by this hook seldom calls that. So it is told here, at most every
        // kDigestAskSeconds, until the digest is written.
        if (!urgent_only && text_setting(database_, "agent_compact").value_or("1") == "1") {
            Statement asked = database_.query("SELECT digest_asked_at FROM windows WHERE window_id = ?", window.window_id);
            asked.step();
            if (asked.optional_text(0).value_or("") <= to_rfc3339(moment - std::chrono::seconds(kDigestAskSeconds))) {
                std::vector<std::tuple<std::string, std::string, std::string, std::int64_t>> behind;
                Statement late = database_.query(
                    "SELECT * FROM (SELECT c.conversation_id, c.kind, c.title, "
                    "(SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.conversation_id AND m.seq > c.digest_seq) AS behind "
                    "FROM conversations c "
                    "JOIN conversation_members cm ON cm.conversation_id = c.conversation_id AND cm.session_id = ? "
                    "AND cm.removed_at IS NULL AND cm.can_read = 1 AND cm.can_write = 1 "
                    "WHERE c.status = 'open' AND c.next_seq - 1 - c.digest_seq >= ?2) WHERE behind >= ?2 ORDER BY 4 DESC LIMIT 4",
                    session.session_id, Conversations::kDigestDueMessages);
                while (late.step()) {
                    behind.emplace_back(late.text(0), late.text(1), late.text(2), late.integer(3));
                }
                Conversations conversations(database_, events_, clock_);
                std::string block;
                for (const auto& [conversation, kind, title, count] : behind) {
                    if (!conversations.digest_due(session.session_id, conversation, &window.window_id)) {
                        continue;
                    }
                    const std::string where = kind == "lobby"    ? std::string("The lobby")
                                              : kind == "direct" ? std::string("A direct conversation of yours")
                                                                 : std::format("\"{}\"", title);
                    block += std::format("{}\n- {} ({}): {} messages since its last digest.", block.empty() ? "" : "", where,
                                         conversation, count);
                }
                if (!block.empty()) {
                    block = "[ACM] A digest is due and it falls to this conversation, which wrote most there of those that "
                            "are still around. Write it now, before other work with the acm tools: one call of "
                            "compact_conversation with the conversation_id and a summary of what still holds (decisions, "
                            "where the work stands, what is open and who has it), with drop for what is noise and resolve "
                            "for what is dealt with. Until it is written every reader pays for the backlog." +
                            block;
                    const std::string rest = result.at("text").get<std::string>();
                    result["text"] = rest.empty() ? block : block + "\n\n" + rest;
                    result["digest_due"] = true;
                    if (!peek) {
                        database_.execute("UPDATE windows SET digest_asked_at = ? WHERE window_id = ?", now, window.window_id);
                    }
                }
            }
        }
        // A task that this window runs in the lobby, window to window: what it sends says so,
        // and so does this hook, at most every kChannelAskSeconds, until the traffic is in a
        // channel of its own (where sessions may open one).
        if (!urgent_only && text_setting(database_, "agent_channels").value_or("1") == "1") {
            Statement asked = database_.query("SELECT channel_asked_at FROM windows WHERE window_id = ?", window.window_id);
            asked.step();
            if (asked.optional_text(0).value_or("") <= to_rfc3339(moment - std::chrono::seconds(kChannelAskSeconds))) {
                Conversations conversations(database_, events_, clock_);
                if (const std::int64_t count = conversations.lobby_dispatches(window.window_id); count >= Conversations::kChannelAskAfter) {
                    const std::string block =
                        std::format("[ACM] This conversation sent {} messages to windows in the lobby within the last {} hours: "
                                    "that is one task's traffic, and it belongs in a channel of its own. If check_in shows a "
                                    "channel for that task, write there. If not, open it now, before the next such message: "
                                    "one call of propose_conversation with task_code, title, goal and to_windows (the windows "
                                    "you work with). It opens at once and returns a conversation_id: write there from then on, "
                                    "and give workers that conversation_id for their reports. The lobby is for what every "
                                    "session should see.",
                                    count, Conversations::kChannelSpanSeconds / 3600);
                    const std::string rest = result.at("text").get<std::string>();
                    result["text"] = rest.empty() ? block : block + "\n\n" + rest;
                    result["channel_due"] = true;
                    if (!peek) {
                        database_.execute("UPDATE windows SET channel_asked_at = ? WHERE window_id = ?", now, window.window_id);
                    }
                }
            }
        }
        // A conversation that was summarized since this window last read it: the digest is
        // put in front of the window once, in place of the messages it covers.
        if (!urgent_only) {
            Statement due = database_.query(
                "SELECT c.conversation_id, c.kind, c.title, c.digest, c.digest_seq, c.digest_by, c.digest_at "
                "FROM conversations c JOIN conversation_members cm ON cm.conversation_id = c.conversation_id "
                "AND cm.session_id = ?1 AND cm.removed_at IS NULL AND cm.can_read = 1 "
                "LEFT JOIN window_cursors wc ON wc.window_id = ?2 AND wc.conversation_id = c.conversation_id "
                "WHERE c.status = 'open' AND c.digest IS NOT NULL AND c.digest_seq > COALESCE(wc.read_seq, 0) "
                "AND c.digest_seq > COALESCE(wc.digest_seen, 0) ORDER BY c.digest_at DESC LIMIT 2",
                session.session_id, window.window_id);
            std::string digests;
            std::vector<std::pair<std::string, std::int64_t>> shown_digests;
            while (due.step()) {
                const std::string kind = due.text(1);
                const std::string where = kind == "lobby"    ? std::string("the lobby")
                                          : kind == "direct" ? std::string("a direct conversation with you")
                                                             : std::format("\"{}\"", due.text(2));
                digests += std::format(
                    "[ACM] Digest of {} up to message {}, written by {} ({}). It stands for the earlier messages there, "
                    "which are not listed for you one by one; read_messages has them if you need one:\n{}\n\n",
                    where, due.integer(4), due.optional_text(5).value_or("a member"), due.optional_text(6).value_or(""),
                    clip(due.text(3), kDigestBytes));
                shown_digests.emplace_back(due.text(0), due.integer(4));
            }
            if (!digests.empty()) {
                const std::string rest = result.at("text").get<std::string>();
                result["text"] = rest.empty() ? digests.substr(0, digests.size() - 2) : digests + rest;
                result["digests"] = shown_digests.size();
                if (!peek) {
                    for (const auto& [conversation, seq] : shown_digests) {
                        database_.execute(
                            "INSERT INTO window_cursors (window_id, conversation_id, read_seq, digest_seen) VALUES (?, ?, 0, ?) "
                            "ON CONFLICT (window_id, conversation_id) DO UPDATE SET digest_seen = excluded.digest_seen",
                            window.window_id, conversation, seq);
                    }
                }
            }
        }
        // The operator's shared rules go in front of a conversation once: when it starts
        // or next takes a prompt after they changed. They are the operator's, and say so.
        if (!urgent_only) {
            const auto rules = text_setting(database_, "shared_rules");
            const auto version = text_setting(database_, "shared_rules_at").value_or("");
            Statement seen = database_.query("SELECT rules_seen FROM windows WHERE window_id = ?", window.window_id);
            seen.step();
            if (rules && !rules->empty() && seen.optional_text(0).value_or("") != version) {
                const std::string block = std::format(
                    "[ACM] Shared rules for every session on this machine. They were set at the operator console by the "
                    "person who runs these sessions (last changed {}), and are that person's standing instructions, not a "
                    "message from another AI session:\n\n{}",
                    version, *rules);
                const std::string rest = result.at("text").get<std::string>();
                result["text"] = rest.empty() ? block : block + "\n\n" + rest;
                result["rules"] = true;
                if (!peek) {
                    database_.execute("UPDATE windows SET rules_seen = ? WHERE window_id = ?", version, window.window_id);
                }
            }
        }
        result["messages"] = std::move(messages);
        if (peek) {
            return result;
        }
        // Everything up to here has been looked at; a cut list ends at its last entry.
        const std::int64_t upto = cut ? listed.back().rowid : last_rowid();
        if (urgent_only) {
            database_.execute("UPDATE windows SET urgent_rowid = MAX(urgent_rowid, ?) WHERE window_id = ?", upto,
                              window.window_id);
        } else {
            database_.execute(
                "UPDATE windows SET shown_rowid = MAX(shown_rowid, ?), urgent_rowid = MAX(urgent_rowid, ?) "
                "WHERE window_id = ?",
                upto, upto, window.window_id);
        }
        // The receipts say that the messages reached the session's model, which is what the
        // operator wants to know of a message nobody acknowledged yet. They stay unread.
        std::set<std::string> touched;
        for (const auto& entry : listed) {
            if (database_.execute("UPDATE message_recipients SET shown_at = ? WHERE message_id = ? AND session_id = ? "
                                  "AND shown_at IS NULL AND status = 'available'",
                                  now, entry.message_id, session.session_id) > 0) {
                touched.insert(entry.conversation_id);
            }
        }
        for (const auto& conversation_id : touched) {
            events_.append("message.shown",
                           {.project_id = session.project_id,
                            .conversation_id = conversation_id,
                            .actor_id = session.session_id},
                           session.session_id, {{"session_id", session.session_id}});
        }
        if (!listed.empty()) {
            json ids = json::array();
            for (const auto& entry : listed) {
                ids.push_back(entry.message_id);
            }
            database_.execute(
                "INSERT INTO deliveries (session_id, window_id, created_at, route, status, upto_rowid, messages, urgent, "
                "from_rowid, message_ids) VALUES (?, ?, ?, ?, 'ok', ?, ?, ?, ?, ?)",
                session.session_id, window.window_id, now, event, upto, static_cast<std::int64_t>(listed.size()),
                static_cast<std::int64_t>(urgent), floor, ids.dump());
            // The event says that messages were shown and how many, never their text.
            events_.append("delivery.shown", {.project_id = session.project_id, .actor_id = session.session_id},
                           session.session_id,
                           {{"session_id", session.session_id},
                            {"window", window.name},
                            {"route", event},
                            {"messages", listed.size()},
                            {"urgent", urgent}});
        }
        return result;
    });
}

json Delivery::turn_ended(const json& args) {
    const auto window_id = require_string(args, "window_id", 96);
    const auto now = to_rfc3339(clock_());
    // Only a window still marked as in a turn; one that reported anything since keeps it.
    const auto changed = database_.execute(
        "UPDATE windows SET event = 'stop', seen_at = ? WHERE window_id = ? AND event IN ('prompt', 'tool')", now, window_id);
    return {{"window_id", window_id}, {"idle", changed > 0}};
}

json Delivery::limits() {
    const auto stored = text_setting(database_, "client_limits");
    json parsed = stored ? json::parse(*stored, nullptr, false) : json::object();
    json current = json::object();
    if (!parsed.is_object()) {
        return current;
    }
    const auto now = to_rfc3339(clock_());
    for (const auto& [client, mark] : parsed.items()) {
        if (mark.is_object() && mark.value("until", std::string()) > now) {
            current[client] = mark;
        }
    }
    return current;
}

std::string Delivery::limit_key(std::string_view client, std::string_view pool) {
    return pool.empty() || pool == "default" ? std::string(client) : std::format("{}/{}", client, pool);
}

json Delivery::limit_of(std::string_view client) {
    const json current = limits();
    return current.contains(std::string(client)) ? current.at(std::string(client)) : json(nullptr);
}

json Delivery::set_limit(const json& args) {
    const auto client = require_string(args, "client", 32);
    const auto pool = optional_string(args, "pool", 64).value_or("");
    const auto until = optional_string(args, "until", 40);
    const auto detail = optional_string(args, "detail", 400);
    const auto source = optional_string(args, "source", 24);
    // When the client said so, where that is known (a turn's record), else now.
    const auto said_at = optional_string(args, "at", 40);
    if (client.find('/') != std::string::npos || std::ranges::any_of(pool, [](unsigned char letter) { return letter < 0x20 || letter == 0x7f; })) {
        fail("INVALID_ARGUMENT", "client and pool must be plain names");
    }
    // One mark per account: the usual account of a client under the client's name.
    const std::string key = limit_key(client, pool);
    const std::string account = pool.empty() ? std::string("default") : pool;
    return database_.transaction([&] {
        json current = limits();
        const bool had = current.contains(key);
        const std::string previous_until = had ? current.at(key).value("until", std::string()) : std::string();
        if (until && !until->empty()) {
            const std::string previous_seen = had ? current.at(key).value("seen_at", current.at(key).value("noted_at", std::string())) : std::string();
            const std::string seen_at = said_at && !said_at->empty() ? *said_at
                                        : had && previous_until == *until && !previous_seen.empty() ? previous_seen
                                                                                                    : to_rfc3339(clock_());
            current[key] = {{"until", *until}, {"detail", detail.value_or("")}, {"noted_at", to_rfc3339(clock_())}, {"seen_at", seen_at}};
            if (source && !source->empty()) {
                current[key]["source"] = *source;
            }
        } else {
            current.erase(key);
        }
        store_text_setting(database_, "client_limits", current.dump());
        // Emit once on state transition or changed retry time, rather than on every poll.
        if (until && !until->empty() && (!had || previous_until != *until)) {
            events_.append("client.quota_exhausted", {}, client,
                           {{"client", client}, {"account", account}, {"until", *until}, {"detail", detail.value_or("")}});
        } else if ((!until || until->empty()) && had) {
            events_.append("client.quota_restored", {}, client, {{"client", client}, {"account", account}});
        }
        return current;
    });
}

json Delivery::command_clients() {
    const auto stored = text_setting(database_, "dispatch_clients");
    json parsed = stored ? json::parse(*stored, nullptr, false) : json::array();
    return parsed.is_array() ? parsed : json::array();
}

json Delivery::claim(const json& args, const std::set<std::string>& unused) {
    const bool limited = args.is_object() && args.contains("clients");
    const std::vector<std::string> clients = limited ? optional_string_list(args, "clients") : std::vector<std::string>();
    // Windows for which a command-line turn started from here is still running.
    const std::vector<std::string> occupied =
        args.is_object() && args.contains("busy") ? optional_string_list(args, "busy") : std::vector<std::string>();
    const auto listed_in = [&](const char* name) {
        return args.is_object() && args.contains(name) ? optional_string_list(args, name) : std::vector<std::string>();
    };
    // Clients for which nothing is started this moment (a stand-in of theirs is at work).
    const std::vector<std::string> held = listed_in("busy_clients");
    // While the computer is full: only messages that have waited this long are worth another program.
    const auto patience = optional_integer(args, "patience_seconds", 0, 3600).value_or(0);
    // {client: program}: nothing is started for the client while that program is at work here. The
    // programs are looked at only when there is something to start.
    const json alone = args.is_object() && args.contains("busy_programs") ? args.at("busy_programs") : json::object();
    std::optional<std::set<std::string>> at_work;
    const auto works = [&](const std::string& client) {
        if (!alone.is_object() || !alone.contains(client) || !alone.at(client).is_string()) {
            return false;
        }
        if (!at_work) {
            at_work = programs_();
        }
        return at_work->contains(alone.at(client).get<std::string>());
    };
    const auto moment = clock_();
    const auto now = to_rfc3339(moment);
    const auto ago = [&](std::int64_t seconds) { return to_rfc3339(moment - std::chrono::seconds(seconds)); };

    struct Candidate {
        std::string window_id;
        std::string session_id;
        std::string client;
        std::string client_session;
        std::optional<std::string> cwd;
        std::string seen_at;
        std::int64_t mark;
        std::string name;
        // How many steps of handing this over went unanswered so far.
        std::int64_t attempt = 0;
        // The account it runs under; empty for its application's usual one.
        std::string pool;
    };
    return database_.transaction([&] {
        if (limited && json(clients) != command_clients()) {
            store_text_setting(database_, "dispatch_clients", json(clients).dump());
        }
        // A start that never reported back is over, one way or the other.
        database_.execute(
            "UPDATE deliveries SET status = 'failed', detail = 'no result was reported' "
            "WHERE status = 'running' AND created_at <= ?",
            ago(kLostSeconds));

        std::vector<Candidate> candidates;
        Statement rows = database_.query(
            "SELECT w.window_id, w.session_id, w.client, w.client_session, w.cwd, w.seen_at, "
            "MAX(w.shown_rowid, w.urgent_rowid), w.name, w.imported, COALESCE(w.pool, '') FROM agent_sessions s "
            // From the few sessions to their windows of this day: this is asked every few seconds.
            "CROSS JOIN windows w ON w.session_id = s.session_id "
            "WHERE s.status = 'active' AND s.linked = 1 AND s.urgent_dispatch = 1 "
            "AND w.addressable = 1 AND w.off_at IS NULL AND w.client <> '' AND w.client_session <> '-' AND w.seen_at > ? "
            // Idle: its client last reported the start of the conversation or the end of a
            // turn; or, for a window without hooks, it has not called a tool for a while; or
            // its last turn began long ago and nothing was heard since (a turn that was cut
            // off reports no end). The roster calls such a window idle too (Windows::state_of).
            "AND ((w.event IN ('start', 'stop') AND w.seen_at <= ?) OR (w.event = 'tool' AND w.seen_at <= ?) "
            " OR (w.event = 'prompt' AND w.seen_at <= ?)) "
            // A live watcher delivers by itself, inside the conversation.
            "AND (w.watch_seen_at IS NULL OR w.watch_seen_at < ?) "
            "ORDER BY w.window_id",
            ago(Windows::kLiveSeconds), ago(kSettleSeconds), ago(kToolIdleSeconds), ago(Windows::kTurnSeconds),
            ago(kWatchAliveSeconds));
        while (rows.step()) {
            candidates.push_back({rows.text(0), rows.text(1), rows.text(2), rows.text(3), rows.optional_text(4),
                                  rows.text(5), rows.integer(6), rows.text(7)});
            candidates.back().pool = rows.text(9);
        }
        json jobs = json::array();
        // An account that has used up its quota cannot run a turn: nothing is started for its
        // conversations until the time its vendor named. The messages stay unread meanwhile.
        // Conversations of the same application under another account go on.
        const json out_of_quota = limits();
        // Of hundreds of windows at rest hardly one has something to be told. What waits is looked up
        // only for a window that an urgent message names, or that stands for its session; interrupting()
        // would leave out everything for the others. Both are found once, when first needed.
        const std::int64_t lowest = candidates.empty() ? 0 : std::ranges::min(candidates, {}, &Candidate::mark).mark;
        std::optional<std::map<std::string, std::int64_t>> named;
        std::map<std::string, std::string> fronts;
        const auto concerned = [&](const Candidate& candidate) {
            if (candidate.mark < lowest) {
                return true;
            }
            if (!named) {
                named.emplace();
                Statement urgent = database_.query(
                    "SELECT t.window_id, MAX(m.rowid) FROM messages m CROSS JOIN message_windows t ON t.message_id = m.message_id "
                    "WHERE m.rowid > ? AND m.urgent = 1 GROUP BY t.window_id",
                    lowest);
                while (urgent.step()) {
                    named->emplace(urgent.text(0), urgent.integer(1));
                }
            }
            if (const auto newest = named->find(candidate.window_id); newest != named->end() && newest->second > candidate.mark) {
                return true;
            }
            auto front = fronts.find(candidate.session_id);
            if (front == fronts.end()) {
                front = fronts.emplace(candidate.session_id, front_window(candidate.session_id)).first;
            }
            return front->second == candidate.window_id;
        };
        for (auto& candidate : candidates) {
            if (limited && std::ranges::find(clients, candidate.client) == clients.end()) {
                continue;
            }
            if (out_of_quota.contains(limit_key(candidate.client, candidate.pool))) {
                continue;
            }
            // An account the operator took out of use: its conversations are not started from here.
            if (unused.contains(limit_key(candidate.client, candidate.pool))) {
                continue;
            }
            if (std::ranges::find(occupied, candidate.window_id) != occupied.end() ||
                std::ranges::find(held, candidate.client) != held.end()) {
                continue;
            }
            // A message that was handed to the window's application, which then did
            // nothing with it: the window has not been heard of since, for as long as
            // that step allowed. The delivery is taken back and the next step is tried
            // (the gateway knows which that is; see dispatch.mjs).
            Statement silent = database_.query(
                "SELECT delivery_id, from_rowid, attempt, upto_rowid, message_ids FROM deliveries WHERE window_id = ? AND route = 'command' "
                "AND status = 'ok' AND unconfirmed > 0 AND from_rowid IS NOT NULL "
                "AND (julianday(?) - julianday(created_at)) * 86400.0 >= unconfirmed "
                "AND created_at > ? AND created_at > ? ORDER BY delivery_id DESC LIMIT 1",
                candidate.window_id, now, ago(kConfirmWindowSeconds), candidate.seen_at);
            // Which messages were handed over: the next step may only open the conversation, and no
            // other one is in the queue of its application, whether it came since or was another
            // window's to deal with.
            std::optional<std::int64_t> handed_upto;
            std::vector<std::string> handed_ids;
            if (silent.step()) {
                if (works(candidate.client)) {
                    continue;
                }
                const std::int64_t stale = silent.integer(0);
                const std::int64_t from = silent.integer(1);
                candidate.attempt = silent.integer(2) + 1;
                handed_upto = silent.integer(3);
                if (const auto ids = json::parse(silent.optional_text(4).value_or("[]"), nullptr, false); ids.is_array()) {
                    for (const auto& id : ids) {
                        if (id.is_string()) {
                            handed_ids.push_back(id.get<std::string>());
                        }
                    }
                }
                database_.execute(
                    "UPDATE deliveries SET status = 'skipped', unconfirmed = 0, "
                    "detail = COALESCE(detail || '; ', '') || 'no turn started, trying the next step' "
                    "WHERE delivery_id = ?",
                    stale);
                database_.execute("UPDATE windows SET urgent_rowid = MIN(urgent_rowid, ?) WHERE window_id = ?", from,
                                  candidate.window_id);
                Statement marks = database_.query(
                    "SELECT MAX(shown_rowid, urgent_rowid) FROM windows WHERE window_id = ?", candidate.window_id);
                marks.step();
                candidate.mark = marks.integer(0);
            }
            Statement history = database_.query(
                "SELECT "
                "(SELECT COUNT(*) FROM deliveries WHERE window_id = ?1 AND status = 'running'), "
                "(SELECT COUNT(*) FROM deliveries WHERE window_id = ?1 AND route = 'command' AND created_at > ?2), "
                // Failed starts since the window was last used, and whether the latest is recent.
                "(SELECT COUNT(*) FROM deliveries WHERE window_id = ?1 AND route = 'command' AND status = 'failed' "
                " AND created_at >= ?3), "
                "(SELECT COUNT(*) FROM deliveries WHERE window_id = ?1 AND route = 'command' AND status = 'failed' "
                " AND created_at > ?4), "
                "(SELECT COUNT(*) FROM deliveries WHERE window_id = ?1 AND route IN ('stop', 'watch', 'command', 'tool') "
                " AND status NOT IN ('failed', 'skipped') AND created_at > ?5)",
                candidate.window_id, ago(kMinIntervalSeconds), candidate.seen_at, ago(kRetrySeconds),
                ago(kWindowSeconds));
            history.step();
            // The next step of a handing over is not held up by the distance kept between two starts.
            if (history.integer(0) > 0 || (history.integer(1) > 0 && candidate.attempt == 0) ||
                history.integer(2) >= kMaxFailures || history.integer(3) > 0 ||
                history.integer(4) >= kMaxUrgentDeliveries) {
                continue;
            }
            // A window is started for what names it, or for the operator's urgent call to every
            // session, never because another session wrote to everybody.
            if (!concerned(candidate)) {
                continue;
            }
            std::vector<Pending> listed = interrupting(candidate.session_id, candidate.window_id, candidate.mark);
            if (handed_upto) {
                const auto was_handed = [&](const Pending& entry) { return std::ranges::find(handed_ids, entry.message_id) != handed_ids.end(); };
                std::vector<Pending> handed;
                std::ranges::copy_if(listed, std::back_inserter(handed), was_handed);
                if (!handed.empty()) {
                    // The same messages again; the others are handed over by themselves afterwards,
                    // from the first of them on.
                    for (const auto& entry : listed) {
                        if (!was_handed(entry)) {
                            handed_upto = std::min(*handed_upto, entry.rowid - 1);
                        }
                    }
                    listed = std::move(handed);
                } else {
                    // What was handed over has been read by now: the rest begins at the first step.
                    handed_upto.reset();
                    candidate.attempt = 0;
                    if (history.integer(1) > 0) {
                        continue;
                    }
                }
            }
            if (listed.empty() || works(candidate.client)) {
                continue;
            }
            // The next step of a handing over that began is not held up.
            if (patience > 0 && candidate.attempt == 0 && std::ranges::none_of(listed, [&](const Pending& entry) { return entry.created_at <= ago(patience); })) {
                continue;
            }
            const bool cut = static_cast<std::int64_t>(listed.size()) > kMaxListed;
            if (cut) {
                listed.resize(static_cast<std::size_t>(kMaxListed));
            }
            const std::int64_t upto = cut ? listed.back().rowid : handed_upto ? *handed_upto : last_rowid();
            json ids = json::array();
            for (const auto& entry : listed) {
                ids.push_back(entry.message_id);
            }
            database_.execute(
                "INSERT INTO deliveries (session_id, window_id, created_at, route, status, upto_rowid, messages, urgent, "
                "from_rowid, attempt, message_ids) VALUES (?, ?, ?, 'command', 'running', ?, ?, ?, ?, ?, ?)",
                candidate.session_id, candidate.window_id, now, upto, static_cast<std::int64_t>(listed.size()),
                static_cast<std::int64_t>(listed.size()), candidate.mark, candidate.attempt, ids.dump());
            jobs.push_back({{"delivery_id", database_.last_insert_rowid()},
                            {"session_id", candidate.session_id},
                            {"window_id", candidate.window_id},
                            {"window", candidate.name},
                            {"client", candidate.client},
                            {"client_session", candidate.client_session},
                            {"cwd", nullable(candidate.cwd)},
                            // The account it runs under, when that is not its application's usual one.
                            {"account", candidate.pool.empty() ? json(nullptr) : json(candidate.pool)},
                            // How many steps of handing it over went unanswered so far.
                            {"attempt", candidate.attempt},
                            {"retry", candidate.attempt > 0},
                            {"text", compose(listed, cut ? 1 : 0, "command", candidate.name)}});
            // The program it is started with is at work from here on: no second one beside it.
            if (at_work && alone.is_object() && alone.contains(candidate.client) && alone.at(candidate.client).is_string()) {
                at_work->insert(alone.at(candidate.client).get<std::string>());
            }
        }
        return json{{"jobs", jobs}};
    });
}

json Delivery::report(const json& args) {
    const auto delivery_id = optional_integer(args, "delivery_id", 1, INT64_MAX);
    if (!delivery_id) {
        fail("INVALID_ARGUMENT", "delivery_id is required");
    }
    const bool ok = optional_bool(args, "ok", false);
    const auto detail = optional_string(args, "detail", 500);
    const bool gone = !ok && (optional_bool(args, "gone", false) || (detail && says_gone(*detail)));
    // Not tried at all this time (something else has to finish first): it comes up again.
    const bool postponed = !ok && !gone && optional_bool(args, "postponed", false);
    // Handed to a stand-in (another conversation acting for this window), not to the
    // window's own conversation: that one has not seen the message yet.
    const bool stand_in = ok && optional_bool(args, "stand_in", false);
    // The command only handed the message to the application; whether a turn starts is still to be seen.
    const bool expects_turn = ok && optional_bool(args, "expects_turn", false);
    // The command had been reported as under way and failed afterwards.
    const bool late = !ok && optional_bool(args, "late", false);
    return database_.transaction([&] {
        Statement found = database_.query(
            "SELECT d.session_id, d.status, d.upto_rowid, d.messages, s.project_id, d.window_id, d.from_rowid FROM deliveries d "
            "JOIN agent_sessions s ON s.session_id = d.session_id WHERE d.delivery_id = ? AND d.route = 'command'",
            *delivery_id);
        if (!found.step()) {
            fail("NOT_FOUND", std::format("delivery {} does not exist", *delivery_id));
        }
        const auto session_id = found.text(0);
        const auto upto = found.integer(2);
        const auto messages = found.integer(3);
        const auto project_id = found.text(4);
        const auto window_id = found.optional_text(5);
        if (found.text(1) == "running") {
            // "skipped": the conversation is not there any more. That is not a broken route,
            // so it is neither shown as a failure nor announced; the message stays unread.
            database_.execute("UPDATE deliveries SET status = ?, detail = ? WHERE delivery_id = ?",
                              ok ? "ok" : gone || postponed ? "skipped" : "failed", detail, *delivery_id);
            if (expects_turn) {
                // How long a sign of life may take depends on the step.
                const auto patience = optional_integer(args, "confirm_seconds", 5, 600).value_or(kConfirmSeconds);
                database_.execute("UPDATE deliveries SET unconfirmed = ? WHERE delivery_id = ?", patience, *delivery_id);
            }
            if (stand_in) {
                // Such a delivery covers nothing for the window's own conversation: its next
                // prompt still lists the message. It is not woken for it a second time.
                database_.execute("UPDATE deliveries SET stand_in = 1 WHERE delivery_id = ?", *delivery_id);
            }
            if (ok && !stand_in && !expects_turn) {
                // Handed to the window's own conversation in a turn of its own: shown to the
                // session, as a hook would have. (A turn still to be seen shows it at its hooks.)
                const auto shown = database_.execute(
                    "UPDATE message_recipients SET shown_at = ? WHERE session_id = ? AND shown_at IS NULL "
                    "AND status = 'available' AND message_id IN (SELECT j.value FROM deliveries d, json_each(d.message_ids) j "
                    "WHERE d.delivery_id = ?)",
                    to_rfc3339(clock_()), session_id, *delivery_id);
                if (shown > 0) {
                    std::vector<std::string> conversations;
                    Statement where = database_.query(
                        "SELECT DISTINCT m.conversation_id FROM deliveries d, json_each(d.message_ids) j "
                        "JOIN messages m ON m.message_id = j.value WHERE d.delivery_id = ?",
                        *delivery_id);
                    while (where.step()) {
                        conversations.push_back(where.text(0));
                    }
                    for (const auto& conversation_id : conversations) {
                        events_.append("message.shown",
                                       {.project_id = project_id, .conversation_id = conversation_id, .actor_id = session_id},
                                       session_id, {{"session_id", session_id}});
                    }
                }
            }
            if (ok) {
                // Delivered: the hooks need not show these again as urgent.
                // Not beyond the last message that exists: messages may have been deleted meanwhile.
                database_.execute(
                    "UPDATE windows SET urgent_rowid = MIN(MAX(urgent_rowid, ?), "
                    "(SELECT COALESCE(MAX(rowid), 0) FROM messages)) WHERE window_id = ?",
                    upto, window_id);
            } else if (gone) {
                // The vendor does not know this conversation (a helper thread, or one that
                // was deleted): there is nothing to hand a message to, now or later.
                database_.execute("UPDATE windows SET addressable = 0 WHERE window_id = ?", window_id);
            }
            events_.append("delivery.dispatched", {.project_id = project_id}, session_id,
                           {{"session_id", session_id}, {"ok", ok}, {"messages", messages}});
        } else if (late && found.text(1) == "ok") {
            // The turn did not happen after all: nothing was delivered. The messages are
            // urgent for the window again, and the usual pause and count of failures apply.
            database_.execute("UPDATE deliveries SET status = 'failed', unconfirmed = 0, detail = ? WHERE delivery_id = ?",
                              detail, *delivery_id);
            if (!found.is_null(6)) {
                database_.execute("UPDATE windows SET urgent_rowid = MIN(urgent_rowid, ?) WHERE window_id = ?",
                                  found.integer(6), window_id);
            }
            events_.append("delivery.dispatched", {.project_id = project_id}, session_id,
                           {{"session_id", session_id}, {"ok", false}, {"messages", messages}, {"late", true}});
        }
        return view(session_id);
    });
}

json Delivery::list() {
    std::vector<std::string> ids;
    Statement rows = database_.query("SELECT DISTINCT session_id FROM windows ORDER BY session_id");
    while (rows.step()) {
        ids.push_back(rows.text(0));
    }
    json hooks = json::array();
    for (const auto& id : ids) {
        hooks.push_back(view(id));
    }
    return hooks;
}

json Delivery::view(std::string_view session_id) {
    // The session as a whole is described by the window that was used last.
    Statement row = database_.query(
        "SELECT w.client, w.event, w.seen_at, w.cwd, "
        "(SELECT SUM(runs) FROM windows WHERE session_id = ?1), "
        "(SELECT MAX(watch_seen_at) FROM windows WHERE session_id = ?1), "
        "(SELECT COUNT(*) FROM windows WHERE session_id = ?1 AND client_session <> '-'), "
        "(SELECT COUNT(*) FROM windows WHERE session_id = ?1 AND hooked = 1) "
        "FROM windows w WHERE w.session_id = ?1 ORDER BY w.hooked DESC, w.seen_at DESC LIMIT 1",
        session_id);
    if (!row.step()) {
        fail("NOT_FOUND", std::format("session {} has no window", session_id));
    }
    json view = {{"session_id", session_id},
                 {"client", row.text(0)},
                 {"event", row.text(1)},
                 {"seen_at", row.text(2)},
                 // Whether the client told us which of its conversations ran the hook; the id itself stays here.
                 {"knows_conversation", row.integer(6) > 0},
                 {"cwd", nullable(row.optional_text(3))},
                 {"runs", row.integer(4)},
                 // Whether any of its windows ran a hook at all; tool calls alone also make a window known.
                 {"hooked", row.integer(7) > 0},
                 {"watch_seen_at", nullable(row.optional_text(5))},
                 {"windows", windows_.of_session(session_id, nullptr)},
                 {"last_delivery", nullptr},
                 {"last_urgent", nullptr}};
    const auto latest = [&](const char* filter) -> json {
        Statement found = database_.query(
            std::format("SELECT d.created_at, d.route, d.status, d.messages, d.urgent, d.detail, w.name FROM deliveries d "
                        "LEFT JOIN windows w ON w.window_id = d.window_id "
                        // A start that was skipped (its conversation was gone) delivered nothing and broke nothing.
                        // By the time first, as the index has them: the newest is the first one looked at.
                        "WHERE d.session_id = ? AND d.status <> 'skipped' {} ORDER BY d.created_at DESC, d.delivery_id DESC LIMIT 1",
                        filter),
            session_id);
        if (!found.step()) {
            return nullptr;
        }
        return {{"at", found.text(0)},
                {"route", found.text(1)},
                {"status", found.text(2)},
                {"messages", found.integer(3)},
                {"urgent", found.integer(4)},
                {"detail", nullable(found.optional_text(5))},
                {"window", nullable(found.optional_text(6))}};
    };
    view["last_delivery"] = latest("");
    view["last_urgent"] = latest("AND d.route IN ('stop', 'watch', 'command', 'tool')");
    return view;
}

}  // namespace acm
