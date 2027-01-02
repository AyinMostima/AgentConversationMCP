#include "places.hpp"

#include "crypto.hpp"

#include <algorithm>
#include <array>
#include <cctype>
#include <format>
#include <ranges>

namespace acm {

namespace {

constexpr std::array kStores = {"local", "b2", "drive", "hpc", "colab", "thunder"};
constexpr std::array kKinds = {"final", "support", "work", "worktree", "backup", "trial", "cache", "task", "env"};
// open: in use. closed: over, to be cleaned. cleaning: being removed now. removed: gone.
// kept: over and stays. asking: the operator decides.
constexpr std::array kStates = {"open", "closed", "cleaning", "removed", "kept", "asking"};

constexpr const char* kColumns =
    "p.place_id, p.parent_id, p.store, p.location, p.location_key, p.kind, p.state, p.project, p.paper, p.task, p.purpose, "
    "p.session_id, p.window_id, COALESCE(w.name, p.owner), p.created_at, p.expires_at, p.closed_at, p.supersedes, "
    "p.superseded_by, p.backup_of, p.bytes, p.files, p.measured_at, p.transition, p.data, p.version, p.updated_at, "
    "w.client, w.client_session, w.seen_at";

json nullable(const std::optional<std::string>& value) {
    return value ? json(*value) : json(nullptr);
}

template <typename List>
std::string one_of(const json& args, std::string_view field, const List& allowed, const char* fallback) {
    const std::string value = optional_string(args, field, 32).value_or(fallback);
    if (std::ranges::none_of(allowed, [&](const char* one) { return value == one; })) {
        std::string names;
        for (const char* one : allowed) {
            names += (names.empty() ? "" : ", ") + std::string(one);
        }
        fail("INVALID_ARGUMENT", std::format("{} must be one of {}", field, names));
    }
    return value;
}

// Columns of one record as a caller sees it: what is empty is left out, since most of it is.
json view(Statement& row) {
    json place = {{"place_id", row.text(0)}, {"store", row.text(2)},      {"location", row.text(3)},
                  {"kind", row.text(5)},     {"state", row.text(6)},      {"created_at", row.text(14)},
                  {"version", row.integer(25)}, {"updated_at", row.text(26)}, {"location_key", row.text(4)}};
    const auto put = [&](const char* name, int column) {
        if (const auto value = row.optional_text(column); value && !value->empty()) {
            place[name] = *value;
        }
    };
    put("parent_id", 1);
    put("project", 7);
    put("paper", 8);
    put("task", 9);
    put("purpose", 10);
    put("session_id", 11);
    put("window_id", 12);
    put("owner", 13);
    put("expires_at", 15);
    put("closed_at", 16);
    put("supersedes", 17);
    put("superseded_by", 18);
    put("backup_of", 19);
    put("measured_at", 22);
    put("owner_client", 27);
    put("owner_conversation", 28);
    put("owner_seen_at", 29);
    if (!row.is_null(20)) {
        place["bytes"] = row.integer(20);
    }
    if (!row.is_null(21)) {
        place["files"] = row.integer(21);
    }
    if (row.integer(23) != 0) {
        place["transition"] = true;
    }
    if (const json data = json::parse(row.text(24), nullptr, false); data.is_object() && !data.empty()) {
        place["data"] = data;
    }
    return place;
}

// Everything below a location: its key, a slash, anything. LIKE takes % and _ for itself.
std::string below(std::string_view key) {
    std::string pattern;
    for (const char letter : key) {
        if (letter == '%' || letter == '_' || letter == '^') {
            pattern += '^';
        }
        pattern += letter;
    }
    while (!pattern.empty() && pattern.back() == '/') {
        pattern.pop_back();
    }
    return pattern + "/%";
}

// What lies below MyDrive has one name, with or without that word, and however often it stands there (belowDrive in place-paths.mjs).
void below_drive(std::string& key) {
    const auto start = key.starts_with("drive:") ? 6 : key.starts_with("b2:") && key.find('/') != std::string::npos ? key.find('/') + 1 : std::string::npos;
    for (bool again = start != std::string::npos; again;) {
        again = false;
        for (const std::string_view word : {std::string_view("content/drive/MyDrive/"), std::string_view("MyDrive/")}) {
            if (std::string_view(key).substr(start).starts_with(word)) {
                key.erase(start, word.size());
                again = true;
            }
        }
    }
}

std::string key_of(const json& args, std::string_view field) {
    std::string key = require_string(args, field, 2048);
    below_drive(key);
    while (key.size() > 1 && key.back() == '/') {
        key.pop_back();
    }
    return key;
}

// Whether `inner` is `outer` or lies in it, whatever the case of the letters.
bool holds(std::string_view outer, std::string_view inner) {
    const auto same = [](char left, char right) { return std::tolower(static_cast<unsigned char>(left)) == std::tolower(static_cast<unsigned char>(right)); };
    return inner.size() >= outer.size() && std::ranges::equal(outer, inner.substr(0, outer.size()), same) && (inner.size() == outer.size() || inner[outer.size()] == '/');
}

// An account of the supercomputer is a way in, not another place: hpc:pi@name:/x is hpc:pi:/x. What went
// for the sake of a copy is written down and asked for without it.
std::string without_account(std::string key) {
    const auto at = key.find('@');
    const auto path = key.find(":/");
    if (key.starts_with("hpc:") && at != std::string::npos && path != std::string::npos && at < path) {
        key.erase(at, path - at);
    }
    return key;
}

std::string data_of(const json& value) {
    if (!value.is_object()) {
        fail("INVALID_ARGUMENT", "data must be an object");
    }
    std::string text = value.dump();
    if (text.size() > Places::kMaxDataBytes) {
        fail("INVALID_ARGUMENT", std::format("data is {} bytes, at most {} are kept", text.size(), Places::kMaxDataBytes));
    }
    return text;
}

}  // namespace

void Places::log(std::string_view place_id, std::string_view by, std::string_view action, const json& detail) {
    database_.execute("INSERT INTO place_log (place_id, at, by_name, action, detail) VALUES (?, ?, ?, ?, ?)", place_id,
                      to_rfc3339(clock_()), by, action, detail.dump());
}

json Places::row(std::string_view place_id) {
    Statement found = database_.query(
        std::format("SELECT {} FROM places p LEFT JOIN windows w ON w.window_id = p.window_id WHERE p.place_id = ?", kColumns), place_id);
    if (!found.step()) {
        fail("NOT_FOUND", std::format("no place {} is registered", place_id), {{"place_id", place_id}});
    }
    return view(found);
}

// The caller's own, or below a place of the caller's: who hands a folder to a worker answers for it.
bool Places::owns(std::string_view place_id, const Session& session, const Window* window) {
    std::string current(place_id);
    for (int level = 0; level < 32 && !current.empty(); ++level) {
        Statement found = database_.query("SELECT session_id, window_id, parent_id FROM places WHERE place_id = ?", current);
        if (!found.step()) {
            return false;
        }
        const auto of_session = found.optional_text(0);
        const auto of_window = found.optional_text(1);
        if (of_session && *of_session == session.session_id) {
            // Made without a known window (a command line that does not say): the application answers for it.
            if (!of_window || (window != nullptr && *of_window == window->window_id)) {
                return true;
            }
        }
        current = found.optional_text(2).value_or("");
    }
    return false;
}

json Places::add(const Session* session, const Window* window, const json& args) {
    const std::string location = require_string(args, "location", 2048);
    const std::string key = key_of(args, "location_key");
    const std::string store = one_of(args, "store", kStores, "local");
    const std::string kind = one_of(args, "kind", kKinds, "work");
    const std::string state = one_of(args, "state", kStates, "open");
    const auto parent = optional_string(args, "parent_id", 64);
    const bool transition = optional_bool(args, "transition", false);
    const std::string data = data_of(args.contains("data") ? args.at("data") : json::object());
    std::optional<std::string> session_id;
    std::optional<std::string> window_id;
    std::optional<std::string> owner;
    if (session != nullptr) {
        session_id = session->session_id;
        window_id = window != nullptr ? std::optional(window->window_id) : std::nullopt;
        owner = window != nullptr ? window->name : session->label;
    } else if (args.contains("owner") && args.at("owner").is_object()) {
        session_id = optional_string(args.at("owner"), "session_id", 96);
        window_id = optional_string(args.at("owner"), "window_id", 96);
        owner = optional_string(args.at("owner"), "name", 96);
    }
    const std::string place_id = "plc_" + random_hex(5);
    const std::string now = to_rfc3339(clock_());
    return database_.transaction([&] {
        Statement taken = database_.query("SELECT place_id FROM places WHERE location_key = ? AND state <> 'removed'", key);
        if (taken.step()) {
            const json held = row(taken.text(0));
            // What the first round found before anybody said whose it is: the operator's list says it now.
            if (session == nullptr && transition && session_id && held.value("transition", false) && !held.contains("session_id")) {
                const std::string found = held.at("place_id");
                database_.execute("UPDATE places SET session_id = ?, window_id = ?, owner = ?, project = coalesce(project, ?), purpose = coalesce(purpose, ?), "
                                  "data = json_patch(data, ?), version = version + 1, updated_at = ? WHERE place_id = ?",
                                  session_id, window_id, owner, optional_string(args, "project", 120), optional_string(args, "purpose", 400), data, now, found);
                log(found, owner.value_or("operator"), "taken over", json::object());
                return row(found);
            }
            fail("PLACE_TAKEN", std::format("{} is registered already as {}", location, taken.text(0)), {{"place", held}});
        }
        if (parent && !database_.query("SELECT 1 FROM places WHERE place_id = ? AND state IN ('open', 'kept')", *parent).step()) {
            fail("NOT_FOUND", std::format("the place above it, {}, is not registered or not in use", *parent), {{"place_id", *parent}});
        }
        database_.execute(
            "INSERT INTO places (place_id, parent_id, store, location, location_key, kind, state, project, paper, task, purpose, "
            "session_id, window_id, owner, created_at, expires_at, supersedes, backup_of, transition, data, updated_at, bytes, files, measured_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            place_id, parent, store, location, key, kind, state, optional_string(args, "project", 120),
            optional_string(args, "paper", 120), optional_string(args, "task", 200), optional_string(args, "purpose", 400),
            session_id, window_id, owner, now, optional_string(args, "expires_at", 40), optional_string(args, "supersedes", 64),
            optional_string(args, "backup_of", 2048), transition, data, now, optional_integer(args, "bytes", 0, INT64_MAX),
            optional_integer(args, "files", 0, INT64_MAX), optional_string(args, "measured_at", 40));
        log(place_id, owner.value_or("agora"), transition ? "taken over" : "opened", json::object());
        EventScope scope;
        scope.actor_id = session_id;
        events_.append("place.opened", scope, place_id, {{"place_id", place_id}, {"kind", kind}});
        return row(place_id);
    });
}

json Places::change(const Session* session, const Window* window, const json& args) {
    const std::string place_id = require_string(args, "place_id", 64);
    const auto expected = optional_integer(args, "expected_version", 1, INT64_MAX);
    const std::string action = require_string(args, "action", 60);
    const json set = args.contains("set") ? args.at("set") : json::object();
    const json detail = args.contains("detail") ? args.at("detail") : json::object();
    if (!set.is_object()) {
        fail("INVALID_ARGUMENT", "set must be an object");
    }
    return database_.transaction([&] {
        const json before = row(place_id);
        if (session != nullptr && !owns(place_id, *session, window)) {
            fail("NOT_YOURS",
                 std::format("{} is {}'s: only its owner, the owner of a place above it, or the operator may change it", place_id,
                             before.value("owner", std::string("nobody"))),
                 {{"place_id", place_id}, {"owner", before.contains("owner") ? before.at("owner") : json(nullptr)}});
        }
        if (!expected || *expected != before.at("version").get<std::int64_t>()) {
            fail("VERSION_CONFLICT", std::format("{} changed meanwhile: read it again", place_id), {{"place", before}});
        }
        if (before.at("state") == "removed") {
            fail("PLACE_REMOVED", std::format("{} was removed", place_id), {{"place_id", place_id}});
        }
        if (set.contains("state") && set.at("state") == "cleaning") {
            // Asked in the transaction that begins the removal: whoever relied on this copy before, finds it there after.
            const json leaning = relied_on({{"key", before.at("location_key")}});
            if (!leaning.at("for").empty()) {
                fail("COPY_RELIED_ON", "something else was removed, or is about to be, because this copy exists: it is the one that stays",
                     {{"for", leaning.at("for")}, {"place_id", place_id}});
            }
        }
        static constexpr std::array kText = {"location", "location_key", "project", "paper", "task", "purpose", "expires_at", "closed_at",
                                             "supersedes", "superseded_by", "backup_of", "measured_at", "parent_id"};
        for (const char* name : kText) {
            if (set.contains(name)) {
                database_.execute(std::format("UPDATE places SET {} = ? WHERE place_id = ?", name), optional_string(set, name, 2048), place_id);
            }
        }
        for (const char* name : {"bytes", "files"}) {
            if (set.contains(name)) {
                database_.execute(std::format("UPDATE places SET {} = ? WHERE place_id = ?", name), optional_integer(set, name, 0, INT64_MAX), place_id);
            }
        }
        if (set.contains("state")) {
            database_.execute("UPDATE places SET state = ? WHERE place_id = ?", one_of(set, "state", kStates, "open"), place_id);
        }
        if (set.contains("kind")) {
            database_.execute("UPDATE places SET kind = ? WHERE place_id = ?", one_of(set, "kind", kKinds, "work"), place_id);
        }
        if (set.contains("data")) {
            // Merged: a caller names what it changes; null takes a field out.
            json data = before.contains("data") ? before.at("data") : json::object();
            for (const auto& [name, value] : set.at("data").items()) {
                if (value.is_null()) {
                    data.erase(name);
                } else {
                    data[name] = value;
                }
            }
            database_.execute("UPDATE places SET data = ? WHERE place_id = ?", data_of(data), place_id);
        }
        database_.execute("UPDATE places SET version = version + 1, updated_at = ? WHERE place_id = ?", to_rfc3339(clock_()), place_id);
        const std::string by = session == nullptr ? optional_string(args, "by", 96).value_or("operator") : window != nullptr ? window->name : session->label;
        log(place_id, by, action, detail);
        EventScope scope;
        scope.actor_id = session != nullptr ? std::optional(session->session_id) : std::nullopt;
        events_.append("place.changed", scope, place_id, {{"place_id", place_id}, {"action", action}});
        return row(place_id);
    });
}

json Places::claim(const Session& session, const Window* window, const json& args) {
    const std::string place_id = require_string(args, "place_id", 64);
    return database_.transaction([&] {
        const json before = row(place_id);
        if (before.contains("session_id")) {
            if (owns(place_id, session, window)) {
                return before;
            }
            fail("NOT_YOURS", std::format("{} has an owner ({}): ask that window, or the operator", place_id, before.value("owner", std::string("?"))),
                 {{"place_id", place_id}, {"owner", before.value("owner", std::string())}});
        }
        if (before.at("state") == "removed" || before.at("state") == "cleaning") {
            fail("PLACE_REMOVED", std::format("{} is {}", place_id, before.at("state").get<std::string>()), {{"place_id", place_id}});
        }
        const std::string name = window != nullptr ? window->name : session.label;
        database_.execute("UPDATE places SET session_id = ?, window_id = ?, owner = ?, version = version + 1, updated_at = ? WHERE place_id = ?",
                          session.session_id, window != nullptr ? std::optional(window->window_id) : std::nullopt, name, to_rfc3339(clock_()), place_id);
        log(place_id, name, "claimed", json::object());
        return row(place_id);
    });
}

json Places::get(const json& args) {
    std::string place_id;
    if (const auto given = optional_string(args, "place_id", 64)) {
        place_id = *given;
    } else {
        const std::string key = key_of(args, "location_key");
        Statement found = database_.query("SELECT place_id FROM places WHERE location_key = ? ORDER BY state = 'removed', created_at DESC LIMIT 1", key);
        if (!found.step()) {
            return nullptr;
        }
        place_id = found.text(0);
    }
    json place = row(place_id);
    if (optional_bool(args, "log", false)) {
        json entries = json::array();
        Statement rows = database_.query("SELECT at, by_name, action, detail FROM place_log WHERE place_id = ? ORDER BY log_id DESC LIMIT 100", place_id);
        while (rows.step()) {
            json entry = {{"at", rows.text(0)}, {"by", rows.text(1)}, {"action", rows.text(2)}};
            if (const json detail = json::parse(rows.text(3), nullptr, false); detail.is_object() && !detail.empty()) {
                entry["detail"] = detail;
            }
            entries.push_back(std::move(entry));
        }
        place["log"] = std::move(entries);
    }
    return place;
}

json Places::list(const Session* session, const Window* window, const json& args) {
    const auto project = optional_string(args, "project", 120);
    const auto state = optional_string(args, "state", 32);
    const auto kind = optional_string(args, "kind", 32);
    const auto store = optional_string(args, "store", 32);
    const auto under = optional_string(args, "under", 2048);
    const bool mine = optional_bool(args, "mine", false);
    const bool due = optional_bool(args, "due", false);
    const bool ownerless = optional_bool(args, "ownerless", false);
    const bool live = optional_bool(args, "live", true);
    const auto limit = optional_integer(args, "limit", 200, 1, kMostListed);
    const std::optional<std::string> none;
    Statement rows = database_.query(
        std::format("SELECT {} FROM places p LEFT JOIN windows w ON w.window_id = p.window_id WHERE "
                    "(?1 IS NULL OR p.project = ?1 COLLATE NOCASE) AND (?2 IS NULL OR p.state = ?2) AND (?3 IS NULL OR p.kind = ?3) "
                    "AND (?4 IS NULL OR p.store = ?4) AND (?5 IS NULL OR p.location_key = ?5 OR p.location_key LIKE ?6 ESCAPE '^') "
                    "AND (?7 = 0 OR (p.session_id = ?8 AND (p.window_id IS NULL OR p.window_id = ?9))) "
                    "AND (?10 = 0 OR (p.state IN ('open', 'closed', 'asking') AND p.expires_at IS NOT NULL AND p.expires_at <= ?11)) "
                    "AND (?12 = 0 OR p.session_id IS NULL) AND (?13 = 0 OR p.state <> 'removed') "
                    "ORDER BY p.created_at DESC, p.place_id LIMIT ?14",
                    kColumns),
        project, state, kind, store, under, under ? std::optional(below(*under)) : none, mine, session != nullptr ? session->session_id : std::string(),
        window != nullptr ? window->window_id : std::string(), due, to_rfc3339(clock_()), ownerless, live && !(state && *state == "removed"), limit + 1);
    json places = json::array();
    while (rows.step()) {
        places.push_back(view(rows));
    }
    const bool more = static_cast<std::int64_t>(places.size()) > limit;
    if (more) {
        places.erase(places.end() - 1);
    }
    return {{"places", std::move(places)}, {"more", more}};
}

json Places::vouch(const json& args) {
    const std::string for_key = without_account(key_of(args, "for_key"));
    const std::string by_key = without_account(key_of(args, "by_key"));
    const std::string plan_id = require_string(args, "plan_id", 64);
    const std::string state = one_of(args, "state", std::array{"planned", "done", "dropped"}, "planned");
    // Said by the one who wrote 'done' just now, and knows that nothing went after all.
    const bool undo = optional_bool(args, "undo", false);
    return database_.transaction([&] {
        // Something went for the sake of this copy already, at an earlier try: that is not taken back by the next one.
        const bool done = database_.query("SELECT 1 FROM place_vouches WHERE for_key = ? AND by_key = ? AND plan_id = ? AND state = 'done'",
                                          for_key, by_key, plan_id).step();
        if (state == "planned") {
            // Checked in the same transaction that writes it: of two plans that lean on each other, the second is refused.
            const json leaning = relied_on({{"key", for_key}});
            if (!leaning.at("for").empty()) {
                fail("COPY_RELIED_ON", "something else was removed, or is about to be, because this copy exists: it is the one that stays",
                     {{"for", leaning.at("for")}, {"key", for_key}});
            }
            // The other way round: a copy that is being removed just now is none.
            // They are few, and each is compared by the one name its place has, however it was written down.
            Statement going = database_.query("SELECT place_id, location_key FROM places WHERE state = 'cleaning'");
            while (going.step()) {
                std::string lies = going.text(1);
                below_drive(lies);
                lies = without_account(std::move(lies));
                if (holds(lies, by_key) || holds(by_key, lies)) {
                    fail("COPY_GOES", std::format("the copy at {} is being removed itself ({})", by_key, going.text(0)), {{"place_id", going.text(0)}});
                }
            }
        }
        if (state == "dropped") {
            // Said by the plan that wrote it, when nothing was removed after all.
            if (!done || undo) {
                database_.execute("DELETE FROM place_vouches WHERE for_key = ? AND by_key = ? AND plan_id = ?", for_key, by_key, plan_id);
            }
        } else if (!(done && state == "planned")) {
            database_.execute(
                "INSERT INTO place_vouches (for_key, by_key, plan_id, state, at) VALUES (?, ?, ?, ?, ?) "
                "ON CONFLICT (for_key, by_key, plan_id) DO UPDATE SET state = excluded.state, at = excluded.at",
                for_key, by_key, plan_id, state, to_rfc3339(clock_()));
        }
        return json{{"ok", true}, {"was_done", done}};
    });
}

json Places::relied_on(const json& args) {
    const std::string key = without_account(key_of(args, "key"));
    json reasons = json::array();
    // At it, below it, or above it: removing any of these takes the copy with it. A plan that was never carried out
    // stops counting after a day.
    Statement rows = database_.query(
        "SELECT for_key, by_key, plan_id, state FROM place_vouches WHERE (by_key = ?1 OR by_key LIKE ?2 ESCAPE '^' "
        "OR ?1 LIKE replace(replace(replace(by_key, '^', '^^'), '%', '^%'), '_', '^_') || '/%' ESCAPE '^') "
        "AND (state = 'done' OR at > ?3) ORDER BY at DESC LIMIT 20",
        key, below(key), to_rfc3339(clock_() - std::chrono::hours(24)));
    while (rows.step()) {
        reasons.push_back({{"removed", rows.text(0)}, {"copy", rows.text(1)}, {"plan_id", rows.text(2)}, {"state", rows.text(3)}});
    }
    return {{"for", std::move(reasons)}};
}

json Places::due(const Session& session, const Window* window) {
    Statement rows = database_.query(
        "SELECT place_id, location, state, expires_at FROM places WHERE session_id = ?1 AND (window_id IS NULL OR window_id = ?2) "
        "AND ((state IN ('open', 'closed') AND expires_at IS NOT NULL AND expires_at <= ?3) OR (state = 'closed' AND expires_at IS NULL)) "
        "AND transition = 0 ORDER BY expires_at LIMIT 200",
        session.session_id, window != nullptr ? window->window_id : std::string(), to_rfc3339(clock_()));
    std::int64_t count = 0;
    json first = json::array();
    while (rows.step()) {
        count += 1;
        if (first.size() < kDueListed) {
            first.push_back(std::format("{} {}", rows.text(0), rows.text(1)));
        }
    }
    if (count == 0) {
        return nullptr;
    }
    return {{"count", count}, {"first", std::move(first)}, {"do", "over or past their date: place close, then plan and clean; or place keep with a reason"}};
}

}  // namespace acm
