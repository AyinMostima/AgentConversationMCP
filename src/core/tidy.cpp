#include "tidy.hpp"

#include "crypto.hpp"
#include "settings.hpp"

#include <cstdio>
#include <format>
#include <map>

#ifdef _WIN32
#include <io.h>
#else
#include <unistd.h>
#endif

namespace acm {

namespace {

// For one session or one window alone: its direct conversation, the session named, a window
// named. For message `m` in conversation `c`.
const std::string kPersonal =
    "(c.kind = 'direct' OR m.directed = 1 OR EXISTS (SELECT 1 FROM message_windows t WHERE t.message_id = m.message_id))";

// Message `m` in conversation `c` still owes somebody something, as long as it is not older
// than the time in parameter `since`: it is for one reader alone, not withdrawn, and that
// reader has not read it yet, or owes results (Grok Bot) and has neither answered nor
// acknowledged it. Every other request is only waited for a day (Windows::waiting_ids).
// A message naming windows is for the sessions of those windows, while they are open; the
// other members only have it counted, never shown. One window handing work to another of
// its own session has no receipt to go by: there the named window's place says it.
std::string still_owed(const std::string& since) {
    return "(m.created_at >= " + since +
           " AND " + kPersonal +
           " AND NOT EXISTS (SELECT 1 FROM message_answers w WHERE w.message_id = m.message_id AND w.kind = 'withdrawn') "
           " AND (EXISTS (SELECT 1 FROM message_windows t JOIN windows tw ON tw.window_id = t.window_id "
           "       WHERE t.message_id = m.message_id AND tw.off_at IS NULL AND tw.session_id = COALESCE(m.sender_session_id, '') "
           "       AND COALESCE((SELECT wc.read_seq FROM window_cursors wc WHERE wc.window_id = t.window_id "
           "                     AND wc.conversation_id = m.conversation_id), 0) < m.seq) "
           " OR EXISTS (SELECT 1 FROM message_recipients r JOIN agent_sessions rs ON rs.session_id = r.session_id "
           "  WHERE r.message_id = m.message_id AND r.acknowledged_at IS NULL "
           "  AND r.session_id <> COALESCE(m.sender_session_id, '') "
           "  AND (NOT EXISTS (SELECT 1 FROM message_windows t WHERE t.message_id = m.message_id) "
           "       OR EXISTS (SELECT 1 FROM message_windows t JOIN windows tw ON tw.window_id = t.window_id "
           "                  WHERE t.message_id = m.message_id AND tw.session_id = r.session_id AND tw.off_at IS NULL)) "
           "  AND NOT EXISTS (SELECT 1 FROM message_answers a WHERE a.message_id = m.message_id "
           "                  AND (a.session_id = r.session_id OR a.kind = 'withdrawn')) "
           "  AND (r.status = 'available' "
           "       OR (m.kind IN ('message', 'handoff', 'decision') AND rs.result_required_since IS NOT NULL "
           "           AND m.created_at >= rs.result_required_since)))))";
}

json parsed_or_text(const std::optional<std::string>& text) {
    if (!text) {
        return nullptr;
    }
    json value = json::parse(*text, nullptr, false);
    return value.is_discarded() ? json(*text) : value;
}

std::string hex_of(const std::string& bytes) {
    static constexpr char digits[] = "0123456789abcdef";
    std::string out;
    out.reserve(bytes.size() * 2);
    for (const unsigned char byte : bytes) {
        out += digits[byte >> 4];
        out += digits[byte & 0x0F];
    }
    return out;
}

// A file of the archive: made new (never over another one), and on the disk before the
// messages in it may leave the store.
class ArchiveFile {
public:
    ArchiveFile() = default;
    ArchiveFile(const ArchiveFile&) = delete;
    ArchiveFile& operator=(const ArchiveFile&) = delete;
    ~ArchiveFile() {
        if (file_ != nullptr) {
            std::fclose(file_);
        }
    }

    bool create(const std::filesystem::path& path) {
        std::error_code ignored;
        if (std::filesystem::exists(path, ignored)) {
            return false;
        }
#ifdef _WIN32
        file_ = _wfopen(path.c_str(), L"wb");
#else
        file_ = std::fopen(path.c_str(), "wb");
#endif
        return file_ != nullptr;
    }

    bool open() const { return file_ != nullptr; }

    bool write_line(const std::string& text) {
        return std::fwrite(text.data(), 1, text.size(), file_) == text.size() && std::fputc('\n', file_) != EOF;
    }

    // Written through to the disk and closed.
    bool finish() {
        bool done = std::fflush(file_) == 0;
#ifdef _WIN32
        done = _commit(_fileno(file_)) == 0 && done;
#else
        done = fsync(fileno(file_)) == 0 && done;
#endif
        done = std::fclose(file_) == 0 && done;
        file_ = nullptr;
        return done;
    }

private:
    std::FILE* file_ = nullptr;
};

// "2026-12-10T20:30:00.123Z" -> "20261210T203000Z", for a file name.
std::string compact_time(const std::string& at) {
    std::string out;
    for (const char c : at.substr(0, 19)) {
        if (c != '-' && c != ':') {
            out += c;
        }
    }
    return out + "Z";
}

}  // namespace

Tidy::Tidy(Database& database, EventLog& events, Conversations& conversations, std::filesystem::path archive_dir,
           Clock clock, std::int64_t batch)
    : database_(database),
      events_(events),
      conversations_(conversations),
      archive_dir_(std::move(archive_dir)),
      clock_(std::move(clock)),
      batch_(batch) {}

std::int64_t Tidy::days() {
    const auto stored = text_setting(database_, "tidy_days");
    return stored ? std::stoll(*stored) : kDefaultDays;
}

void Tidy::set_days(std::int64_t days) {
    store_text_setting(database_, "tidy_days", std::to_string(days));
    events_.append("settings.changed", {}, "tidy", {{"tidy_days", days}});
}

json Tidy::view() {
    const auto last = text_setting(database_, "tidy_last");
    json record = last ? json::parse(*last, nullptr, false) : json(nullptr);
    if (record.is_discarded()) {
        record = nullptr;
    }
    // The folder as UTF-8, whatever the system's code page.
    const auto folder = archive_dir_.u8string();
    return {{"days", days()},
            {"every_hours", kEverySeconds / 3600},
            {"archive_dir", std::string(folder.begin(), folder.end())},
            {"last", std::move(record)}};
}

json Tidy::run(bool force, bool continuing) {
    // A crash leaves the batch marker but rolls back the deletion of its messages.
    if (const auto pending = text_setting(database_, "tidy_pending")) {
        if (std::filesystem::exists(archive_dir_)) {
            // Keep interrupted files outside the conversations' archives.
            const auto partial = archive_dir_ / ".interrupted";
            std::filesystem::create_directories(partial);
            for (const auto& folder : std::filesystem::directory_iterator(archive_dir_)) {
                if (!folder.is_directory() || folder.path() == partial) {
                    continue;
                }
                const auto path = folder.path() / (*pending + ".jsonl");
                if (std::filesystem::is_regular_file(path)) {
                    std::filesystem::rename(path, partial / (*pending + "-" + random_hex(8) + ".part"));
                }
            }
        }
        erase_setting(database_, "tidy_pending");
    }
    const std::int64_t span = days();
    const auto moment = clock_();
    if (span <= 0) {
        if (force && !continuing) {
            fail("INVALID_ARGUMENT", "tidying up is switched off: set tidy_days to the age after which messages are archived");
        }
        return nullptr;
    }
    json previous = nullptr;
    if (const auto stored = text_setting(database_, "tidy_last")) {
        previous = json::parse(*stored, nullptr, false);
    }
    if (!previous.is_object()) {
        previous = nullptr;
    }
    // A run that has more to do goes on, whoever asks, also after a failed batch or a restart.
    const bool unfinished = previous.is_object() && previous.value("more", false) && previous.contains("run");
    if (continuing && !unfinished) {
        return nullptr;
    }
    if (!force && !continuing && !unfinished) {
        const auto last = text_setting(database_, "tidy_last_at");
        if (last && *last > to_rfc3339(moment - std::chrono::seconds(kEverySeconds))) {
            return nullptr;
        }
    }
    const bool next = !force && unfinished;
    if (!next) {
        previous = nullptr;
    }
    const std::string at = next ? previous.at("at").get<std::string>() : to_rfc3339(moment);
    // Each run has an id of its own, so that no two runs ever write the same file.
    const std::string run_id = next ? previous.at("run").get<std::string>() : compact_time(at) + "-" + random_hex(3);
    const std::int64_t batch = next ? previous.value("batches", std::int64_t{1}) + 1 : 1;
    const auto earlier = [&](const char* field) { return next ? previous.value(field, std::int64_t{0}) : std::int64_t{0}; };
    const std::string stamp = std::format("{}-{}", run_id, batch);
    // Save this before writing any files. Only the batch commit clears it.
    store_text_setting(database_, "tidy_pending", stamp);
    std::vector<std::filesystem::path> written;
    try {
        return database_.transaction([&] {
            // First what is put away (by when it was last written to), then what is archived.
            const std::int64_t put = next ? 0 : put_away(span);
            bool more = false;
            const std::int64_t archived = archive_messages(span, stamp, written, more);
            const std::int64_t pruned = next ? 0 : prune_records();
            json last = {{"at", at},
                         {"run", run_id},
                         {"archived_messages", earlier("archived_messages") + archived},
                         {"put_away", earlier("put_away") + put},
                         {"pruned_records", earlier("pruned_records") + pruned},
                         {"batches", batch}};
            if (more) {
                last["more"] = true;
            }
            // Committed with the batch: what is left is taken up from here.
            erase_setting(database_, "tidy_pending");
            store_text_setting(database_, "tidy_last", last.dump());
            store_text_setting(database_, "tidy_last_at", at);
            if (force || archived + put + pruned > 0) {
                events_.append("tidy.done", {}, "tidy",
                               {{"archived_messages", archived}, {"put_away", put}, {"pruned_records", pruned}});
            }
            return last;
        });
    } catch (...) {
        // Nothing was deleted: what this batch wrote would only be a second copy.
        for (const auto& path : written) {
            std::error_code ignored;
            std::filesystem::remove(path, ignored);
        }
        throw;
    }
}

std::int64_t Tidy::put_away(std::int64_t span) {
    const auto moment = clock_();
    const auto idle_since = to_rfc3339(moment - std::chrono::hours(24 * span));
    const auto owed_since = to_rfc3339(moment - std::chrono::hours(24 * kOpenRequestDays));
    struct Quiet {
        std::string conversation_id;
        std::string project_id;
    };
    std::vector<Quiet> quiet;
    {
        Statement rows = database_.query(
            "SELECT c.conversation_id, c.project_id FROM conversations c "
            "WHERE c.status = 'open' AND c.kind IN ('topic', 'direct') "
            "AND COALESCE((SELECT MAX(m.created_at) FROM messages m WHERE m.conversation_id = c.conversation_id), "
            "             c.created_at) < ?1 "
            "AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.conversation_id = c.conversation_id "
            "                AND t.status IN ('todo', 'doing', 'blocked')) "
            "AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.conversation_id AND " +
                still_owed("?2") + ") ORDER BY c.conversation_id",
            idle_since, owed_since);
        while (rows.step()) {
            quiet.push_back({rows.text(0), rows.text(1)});
        }
    }
    for (const auto& entry : quiet) {
        database_.execute("UPDATE conversations SET status = 'archived' WHERE conversation_id = ?", entry.conversation_id);
        events_.append("conversation.archived", {.project_id = entry.project_id, .conversation_id = entry.conversation_id},
                       entry.conversation_id,
                       {{"conversation_id", entry.conversation_id}, {"by", "tidy"}, {"idle_days", span}});
    }
    return static_cast<std::int64_t>(quiet.size());
}

std::int64_t Tidy::archive_messages(std::int64_t span, const std::string& stamp,
                                    std::vector<std::filesystem::path>& written, bool& more) {
    const auto moment = clock_();
    const auto ago = [&](std::int64_t days) { return to_rfc3339(moment - std::chrono::hours(24 * days)); };
    // The latest message each window wrote in a direct conversation or a channel, and the
    // latest that named it there: they tell which windows the conversation belongs to. (The
    // lobby belongs to every window.)
    database_.execute("CREATE TEMP TABLE IF NOT EXISTS tidy_keep (id INTEGER PRIMARY KEY)");
    database_.execute("DELETE FROM tidy_keep");
    database_.execute(
        "INSERT OR IGNORE INTO tidy_keep SELECT MAX(m.rowid) FROM messages m JOIN conversations c "
        "ON c.conversation_id = m.conversation_id AND c.kind <> 'lobby' WHERE m.author_window_id IS NOT NULL "
        "GROUP BY m.conversation_id, m.author_window_id");
    database_.execute(
        "INSERT OR IGNORE INTO tidy_keep SELECT MAX(m.rowid) FROM message_windows t "
        "JOIN messages m ON m.message_id = t.message_id JOIN conversations c "
        "ON c.conversation_id = m.conversation_id AND c.kind <> 'lobby' GROUP BY m.conversation_id, t.window_id");
    database_.execute("CREATE TEMP TABLE IF NOT EXISTS chosen_messages (message_id TEXT PRIMARY KEY)");
    database_.execute("DELETE FROM chosen_messages");
    const std::int64_t chosen = database_.execute(
        "INSERT INTO chosen_messages SELECT m.message_id FROM messages m "
        "JOIN conversations c ON c.conversation_id = m.conversation_id "
        "WHERE m.created_at < ?1 AND m.context <> 1 AND (m.seq <= c.digest_seq OR m.created_at < ?2) "
        "AND m.rowid NOT IN (SELECT id FROM tidy_keep) "
        "AND NOT EXISTS (SELECT 1 FROM artifact_refs r WHERE r.message_id = m.message_id) "
        "AND NOT " + still_owed("?3") + " ORDER BY m.conversation_id, m.seq LIMIT ?4",
        ago(span), ago(2 * span), ago(kOpenRequestDays), batch_);
    more = chosen >= batch_;
    if (chosen == 0) {
        return 0;
    }

    // Into the archive first: what cannot be written there stays where it is.
    Statement rows = database_.query(
        "SELECT m.conversation_id, c.kind, c.title, c.task_code, m.message_id, m.seq, m.kind, m.created_at, "
        "m.sender_kind, m.sender_session_id, a.display_name, s.label, m.author_window_id, w.name, m.body, m.payload, "
        "m.urgent, m.instant, m.directed, m.context, m.reply_to_message_id, m.forwarded_from, m.idempotency_key, "
        "(SELECT json_group_array(json_object('session_id', r.session_id, 'status', r.status, 'read_at', r.read_at, "
        "        'acknowledged_at', r.acknowledged_at, 'shown_at', r.shown_at)) "
        " FROM message_recipients r WHERE r.message_id = m.message_id), "
        "(SELECT json_group_array(json_object('window_id', t.window_id, 'name', tw.name)) "
        " FROM message_windows t LEFT JOIN windows tw ON tw.window_id = t.window_id WHERE t.message_id = m.message_id), "
        "(SELECT json_group_array(json_object('session_id', x.session_id, 'kind', x.kind, "
        "        'answer_message_id', x.answer_message_id, 'at', x.created_at)) "
        " FROM message_answers x WHERE x.message_id = m.message_id), "
        // What stays loses its link to this one: the link is kept here, on both sides.
        "(SELECT json_group_array(o.message_id) FROM messages o WHERE o.reply_to_message_id = m.message_id), "
        "(SELECT json_group_array(o.message_id) FROM messages o WHERE o.forwarded_from = m.message_id) "
        "FROM chosen_messages k JOIN messages m ON m.message_id = k.message_id "
        "JOIN conversations c ON c.conversation_id = m.conversation_id "
        "LEFT JOIN agent_sessions s ON s.session_id = m.sender_session_id "
        "LEFT JOIN agents a ON a.agent_id = s.agent_id "
        "LEFT JOIN windows w ON w.window_id = m.author_window_id "
        "ORDER BY m.conversation_id, m.seq");
    // One file open at a time: the rows come conversation by conversation.
    std::string open_id;
    ArchiveFile file;
    std::map<std::string, std::int64_t> counts;
    const auto close_file = [&] {
        if (file.open() && !file.finish()) {
            fail("ARCHIVE_FAILED", std::format("the archive of conversation {} cannot be written", open_id));
        }
    };
    while (rows.step()) {
        const std::string conversation_id = rows.text(0);
        if (conversation_id != open_id) {
            close_file();
            open_id = conversation_id;
            std::error_code error;
            const auto folder = archive_dir_ / conversation_id;
            std::filesystem::create_directories(folder, error);
            if (error) {
                fail("ARCHIVE_FAILED", std::format("the archive folder cannot be made: {}", error.message()));
            }
            const auto path = folder / (stamp + ".jsonl");
            if (!file.create(path)) {
                fail("ARCHIVE_FAILED", std::format("the archive of conversation {} cannot be written", conversation_id));
            }
            // Only what this batch made is removed again when it fails.
            written.push_back(path);
        }
        json from = {{"kind", rows.text(8)}};
        for (const auto& [field, column] : {std::pair{"session_id", 9}, {"name", 10}, {"label", 11}, {"window_id", 12}, {"window", 13}}) {
            if (!rows.is_null(column)) {
                from[field] = rows.text(column);
            }
        }
        const std::string body = rows.text(14);
        json line = {{"conversation", {{"id", conversation_id}, {"kind", rows.text(1)}, {"title", rows.text(2)}, {"task_code", rows.text(3)}}},
                     {"message_id", rows.text(4)},
                     {"seq", rows.integer(5)},
                     {"kind", rows.text(6)},
                     {"created_at", rows.text(7)},
                     {"from", std::move(from)},
                     {"body", body},
                     {"recipients", parsed_or_text(rows.optional_text(23))},
                     {"to_windows", parsed_or_text(rows.optional_text(24))},
                     {"answers", parsed_or_text(rows.optional_text(25))}};
        if (!rows.is_null(15)) {
            line["payload"] = parsed_or_text(rows.optional_text(15));
        }
        for (const auto& [field, column] : {std::pair{"replies", 26}, {"forwarded_to", 27}}) {
            json ids = parsed_or_text(rows.optional_text(column));
            if (ids.is_array() && !ids.empty()) {
                line[field] = std::move(ids);
            }
        }
        if (rows.integer(16) != 0) {
            line["urgent"] = true;
        }
        if (!rows.is_null(17)) {
            line["instant"] = rows.text(17);
        }
        if (rows.integer(18) != 0) {
            line["directed"] = true;
        }
        if (rows.integer(19) != 0) {
            line["context"] = rows.integer(19);
        }
        for (const auto& [field, column] : {std::pair{"reply_to", 20}, {"forwarded_from", 21}, {"idempotency_key", 22}}) {
            if (!rows.is_null(column)) {
                line[field] = rows.text(column);
            }
        }
        std::string text;
        try {
            text = line.dump();
        } catch (const json::type_error&) {
            // Text that is not valid UTF-8 is written readable, and exactly as it was in hex.
            line["body_hex"] = hex_of(body);
            text = line.dump(-1, ' ', false, json::error_handler_t::replace);
        }
        if (!file.write_line(text)) {
            fail("ARCHIVE_FAILED", std::format("the archive of conversation {} cannot be written", conversation_id));
        }
        ++counts[conversation_id];
    }
    close_file();
    const std::int64_t deleted = conversations_.delete_chosen();
    // One event per conversation: how many went, never what they said.
    for (const auto& [conversation_id, count] : counts) {
        events_.append("conversation.cleared", {.conversation_id = conversation_id}, conversation_id,
                       {{"deleted_messages", count}, {"archived", true}, {"older_than_days", span}});
    }
    return deleted;
}

std::int64_t Tidy::prune_records() {
    const auto before = to_rfc3339(clock_() - std::chrono::hours(24 * kRecordsDays));
    std::int64_t pruned = database_.execute("DELETE FROM events WHERE occurred_at < ?", before);
    pruned += database_.execute("DELETE FROM deliveries WHERE created_at < ? AND status <> 'running'", before);
    // Not an attempt that bot requests still name as the one that carried them.
    pruned += database_.execute(
        "DELETE FROM wake_attempts WHERE created_at < ? AND attempt_id NOT IN "
        "(SELECT delivery_attempt_id FROM bot_requests WHERE delivery_attempt_id IS NOT NULL)",
        before);
    return pruned;
}

}  // namespace acm
