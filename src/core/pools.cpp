#include "pools.hpp"

#include "settings.hpp"

#include <algorithm>
#include <array>
#include <cctype>
#include <charconv>
#include <cmath>
#include <chrono>
#include <filesystem>
#include <format>

namespace acm {

namespace {

constexpr std::string_view kPrefix = "pool.";
// The accounts of a multi-account tool that are out of use as a whole: ["<app>/<key>", ...].
constexpr const char* kOffKeys = "accounts_off_keys";
constexpr std::array<std::string_view, 4> kApps = {"claude", "codex", "antigravity", "grok-build"};

std::string key_of(std::string_view app, std::string_view pool) {
    return std::format("{}{}.{}", kPrefix, app, pool);
}

// A path as it is compared on Windows: lower case, forward slashes, no slash at the end.
std::string folded_path(std::string_view path) {
    std::string folded;
    folded.reserve(path.size());
    for (const unsigned char letter : path) {
        folded.push_back(letter == '\\' ? '/' : static_cast<char>(std::tolower(letter)));
    }
    while (!folded.empty() && folded.back() == '/') {
        folded.pop_back();
    }
    return folded;
}

bool one_line(std::string_view text) {
    return std::ranges::none_of(text, [](unsigned char letter) { return letter < 0x20 || letter == 0x7f; });
}

// A folder name, or "default": short, and nothing that is not printable.
bool valid_name(std::string_view name) {
    return !name.empty() && name.size() <= AccountPools::kMaxNameBytes && one_line(name);
}

// 2026-12-08T16:12:00Z, with or without a fraction of a second.
bool looks_like_time(std::string_view text) {
    if (text.size() < 20 || text.size() > 30 || text.back() != 'Z') {
        return false;
    }
    static constexpr std::string_view shape = "dddd-dd-ddTdd:dd:dd";
    for (std::size_t index = 0; index < shape.size(); ++index) {
        const char wanted = shape[index];
        const char found = text[index];
        if (wanted == 'd' ? std::isdigit(static_cast<unsigned char>(found)) == 0 : found != wanted) {
            return false;
        }
    }
    const auto two = [text](std::size_t offset) {
        return (text[offset] - '0') * 10 + (text[offset + 1] - '0');
    };
    const auto date = std::chrono::year{two(0) * 100 + two(2)} / two(5) / two(8);
    if (!date.ok() || two(11) > 23 || two(14) > 59 || two(17) > 59) {
        return false;
    }
    const std::string_view rest = text.substr(shape.size(), text.size() - shape.size() - 1);
    return rest.empty() ||
           (rest.size() >= 2 && rest.front() == '.' &&
            std::ranges::all_of(rest.substr(1), [](unsigned char letter) { return std::isdigit(letter) != 0; }));
}

// The texts of a record: the name they are stored and told under, where they are kept, and how long they may be.
struct TextField {
    const char* name;
    std::string AccountPools::Pool::* member;
    std::size_t max_bytes;
};
constexpr std::array<TextField, 5> kTexts = {{{"label", &AccountPools::Pool::label, AccountPools::kMaxLabelBytes},
                                              {"note", &AccountPools::Pool::note, AccountPools::kMaxNoteBytes},
                                              {"home", &AccountPools::Pool::home, AccountPools::kMaxPathBytes},
                                              {"launcher", &AccountPools::Pool::launcher, AccountPools::kMaxPathBytes},
                                              {"workdir", &AccountPools::Pool::workdir, AccountPools::kMaxPathBytes}}};

// The same time as the service writes times, with thousandths of a second: texts in this
// form compare as the times they are.
std::string normal_time(std::string_view text) {
    std::string digits(text.size() > 21 ? text.substr(20, text.size() - 21) : std::string_view());
    digits.resize(3, '0');
    return std::format("{}.{}Z", text.substr(0, 19), digits);
}

AccountPools::Pool parse(std::string_view key, const std::string& stored) {
    AccountPools::Pool pool;
    const std::string_view rest = key.substr(kPrefix.size());
    const std::size_t dot = rest.find('.');
    pool.app = std::string(rest.substr(0, dot));
    pool.pool = dot == std::string_view::npos ? std::string("default") : std::string(rest.substr(dot + 1));
    const json value = json::parse(stored, nullptr, false);
    if (!value.is_object()) {
        return pool;
    }
    if (value.contains("limit") && value.at("limit").is_number_integer()) {
        pool.limit = value.at("limit").get<std::int64_t>();
    }
    const auto text = [&](const char* field) {
        return value.contains(field) && value.at(field).is_string() ? value.at(field).get<std::string>() : std::string();
    };
    pool.rest_until = text("rest_until");
    for (const TextField& field : kTexts) {
        pool.*field.member = text(field.name);
    }
    pool.main = text("main");
    pool.off = value.contains("off") && value.at("off").is_boolean() && value.at("off").get<bool>();
    pool.priority = text("priority") == "first" || text("priority") == "last" ? text("priority") : std::string();
    if (value.contains("reserve_percent") && value.at("reserve_percent").is_number_integer()) {
        pool.reserve_percent = value.at("reserve_percent").get<std::int64_t>();
    }
    if (value.contains("reserve_amount") && value.at("reserve_amount").is_number()) {
        pool.reserve_amount = value.at("reserve_amount").get<double>();
    }
    if (value.contains("weight") && value.at("weight").is_number_integer()) {
        pool.weight = value.at("weight").get<std::int64_t>();
    }
    if (value.contains("quota_left") && value.at("quota_left").is_number_integer()) {
        pool.quota_left = value.at("quota_left").get<std::int64_t>();
        pool.quota_at = text("quota_at");
        pool.quota_resets_at = text("quota_resets_at");
    }
    pool.changed_by = text("by");
    pool.changed_at = text("at");
    return pool;
}

// A text that may be named, taken away with null or "", or left alone.
std::optional<std::string> named_text(const json& args, const char* field, std::size_t max_bytes) {
    if (!args.contains(field)) {
        return std::nullopt;
    }
    const json& value = args.at(field);
    if (value.is_null()) {
        return std::string();
    }
    if (!value.is_string() || value.get<std::string>().size() > max_bytes) {
        fail("INVALID_ARGUMENT", std::format("{} must be a text of at most {} bytes, or null to take it away", field, max_bytes));
    }
    const std::string text = value.get<std::string>();
    if (!one_line(text)) {
        fail("INVALID_ARGUMENT", std::format("{} must be one line", field));
    }
    return text;
}

}  // namespace

double AccountPools::amount_of(double value) {
    return std::round(value * 100.0) / 100.0;
}

bool AccountPools::balance_empty(std::string_view balance) {
    if (balance.empty()) {
        return false;
    }
    double has = 0.0;
    const auto [end, error] = std::from_chars(balance.data(), balance.data() + balance.size(), has);
    return error == std::errc() && end == balance.data() + balance.size() && has <= 0.0;
}

bool AccountPools::at_reserve(const std::optional<std::int64_t>& left, std::string_view balance, std::int64_t percent, double amount) {
    if (percent > 0 && left && *left <= percent) {
        return true;
    }
    if (amount > 0.0 && !balance.empty()) {
        double has = 0.0;
        const auto [end, error] = std::from_chars(balance.data(), balance.data() + balance.size(), has);
        return error == std::errc() && end == balance.data() + balance.size() && has <= amount;
    }
    return false;
}

int AccountPools::rank_of(std::string_view priority) {
    return priority == "first" ? 0 : priority == "last" ? 2 : 1;
}

std::optional<std::int64_t> AccountPools::told_left(const Pool& pool, std::string_view now) {
    if (!pool.quota_left) {
        return std::nullopt;
    }
    return !pool.quota_resets_at.empty() && pool.quota_resets_at <= now ? 100 : *pool.quota_left;
}

std::optional<std::size_t> AccountPools::next_of(const std::vector<Candidate>& candidates) {
    // What an account has to give: its share times what is left of it above what is kept.
    const auto worth = [](const Candidate& one) {
        const std::int64_t usable = std::max<std::int64_t>(1, one.left.value_or(kUnknownLeft) - one.keep);
        return std::max<std::int64_t>(1, one.weight) * usable;
    };
    std::optional<std::size_t> best;
    for (std::size_t index = 0; index < candidates.size(); ++index) {
        const Candidate& one = candidates[index];
        if (!one.room) {
            continue;
        }
        if (!best) {
            best = index;
            continue;
        }
        const Candidate& other = candidates[*best];
        if (one.rank != other.rank) {
            if (one.rank < other.rank) {
                best = index;
            }
            continue;
        }
        // (tasks + 1) / worth against the other's, multiplied out to stay in whole numbers.
        const std::int64_t mine = (one.tasks + 1) * worth(other);
        const std::int64_t theirs = (other.tasks + 1) * worth(one);
        if (mine < theirs || (mine == theirs && one.tasks < other.tasks)) {
            best = index;
        }
    }
    return best;
}

std::vector<std::size_t> AccountPools::order_of(std::vector<Candidate> candidates, std::size_t count) {
    std::vector<std::size_t> order;
    while (order.size() < count) {
        const std::optional<std::size_t> next = next_of(candidates);
        if (!next) {
            break;
        }
        order.push_back(*next);
        const std::string account = candidates[*next].account;
        for (std::size_t index = 0; index < candidates.size(); ++index) {
            Candidate& one = candidates[index];
            if (index != *next && (account.empty() || one.account != account)) {
                continue;
            }
            one.tasks += 1;
            if (one.limit != 0 && one.tasks >= one.limit) {
                one.room = false;
            }
        }
    }
    return order;
}

bool AccountPools::known_app(std::string_view app) {
    return std::ranges::find(kApps, app) != kApps.end();
}

json AccountPools::view_of(const Pool& pool) {
    json view = {{"app", pool.app}, {"pool", pool.pool}};
    if (pool.limit) {
        view["limit"] = *pool.limit;
    }
    if (!pool.rest_until.empty()) {
        view["resting_until"] = pool.rest_until;
    }
    for (const TextField& field : kTexts) {
        if (!(pool.*field.member).empty()) {
            view[field.name] = pool.*field.member;
        }
    }
    if (!pool.main.empty()) {
        view["main_account"] = pool.main;
    }
    if (pool.off) {
        view["off"] = true;
    }
    if (!pool.priority.empty()) {
        view["priority"] = pool.priority;
    }
    if (pool.reserve_percent) {
        view["reserve_percent"] = *pool.reserve_percent;
    }
    if (pool.reserve_amount) {
        view["reserve_amount"] = *pool.reserve_amount;
    }
    if (pool.weight) {
        view["weight"] = *pool.weight;
    }
    if (pool.quota_left) {
        view["quota_left"] = *pool.quota_left;
        view["quota_at"] = pool.quota_at;
        if (!pool.quota_resets_at.empty()) {
            view["quota_resets_at"] = pool.quota_resets_at;
        }
    }
    if (!pool.changed_by.empty()) {
        view["changed_by"] = pool.changed_by;
        view["changed_at"] = pool.changed_at;
    }
    return view;
}

void AccountPools::load() {
    if (loaded_) {
        return;
    }
    Statement rows = database_.query("SELECT key FROM settings WHERE key LIKE 'pool.%' ORDER BY key");
    while (rows.step()) {
        known_.insert(rows.text(0));
    }
    loaded_ = true;
}

std::vector<AccountPools::Pool> AccountPools::all() {
    const std::string now = to_rfc3339(clock_());
    std::vector<Pool> pools;
    Statement rows = database_.query("SELECT key, value FROM settings WHERE key LIKE 'pool.%' ORDER BY key LIMIT ?",
                                     static_cast<std::int64_t>(kMaxPools));
    while (rows.step()) {
        Pool pool = parse(rows.text(0), rows.text(1));
        if (!known_app(pool.app) || !valid_name(pool.pool)) {
            continue;
        }
        if (!pool.rest_until.empty() && pool.rest_until <= now) {
            pool.rest_until.clear();
        }
        pools.push_back(std::move(pool));
    }
    return pools;
}

bool AccountPools::is_off(std::string_view app, std::string_view pool) {
    const auto record = find(app, pool.empty() ? std::string_view("default") : pool);
    return record && record->off;
}

std::optional<AccountPools::Pool> AccountPools::find(std::string_view app, std::string_view pool) {
    if (!known_app(app) || !valid_name(pool)) {
        return std::nullopt;
    }
    const std::string key = key_of(app, pool);
    const auto stored = text_setting(database_, key);
    if (!stored) {
        return std::nullopt;
    }
    Pool found = parse(key, *stored);
    if (!found.rest_until.empty() && found.rest_until <= to_rfc3339(clock_())) {
        found.rest_until.clear();
    }
    return found;
}

void AccountPools::store(const Pool& pool) {
    json value = json::object();
    if (pool.limit) {
        value["limit"] = *pool.limit;
    }
    if (!pool.rest_until.empty()) {
        value["rest_until"] = pool.rest_until;
    }
    for (const TextField& field : kTexts) {
        if (!(pool.*field.member).empty()) {
            value[field.name] = pool.*field.member;
        }
    }
    if (!pool.main.empty()) {
        value["main"] = pool.main;
    }
    if (pool.off) {
        value["off"] = true;
    }
    if (!pool.priority.empty()) {
        value["priority"] = pool.priority;
    }
    if (pool.reserve_percent) {
        value["reserve_percent"] = *pool.reserve_percent;
    }
    if (pool.reserve_amount) {
        value["reserve_amount"] = *pool.reserve_amount;
    }
    if (pool.weight) {
        value["weight"] = *pool.weight;
    }
    if (pool.quota_left) {
        value["quota_left"] = *pool.quota_left;
        value["quota_at"] = pool.quota_at;
        if (!pool.quota_resets_at.empty()) {
            value["quota_resets_at"] = pool.quota_resets_at;
        }
    }
    if (!pool.changed_by.empty()) {
        value["by"] = pool.changed_by;
        value["at"] = pool.changed_at;
    }
    const std::string key = key_of(pool.app, pool.pool);
    store_text_setting(database_, key, value.dump());
    known_.insert(key);
}

void AccountPools::seen(std::string_view app, std::string_view pool, std::string_view home) {
    if (pool.empty() || pool == "default" || !known_app(app) || !valid_name(pool)) {
        return;
    }
    load();
    const std::string key = key_of(app, pool);
    if (known_.contains(key) || known_.size() >= kMaxPools) {
        return;
    }
    // Where a multi-account tool says which accounts there are, only those are kept.
    if (spoken_for(app) && !linked_.contains(key)) {
        return;
    }
    Pool fresh;
    fresh.app = std::string(app);
    fresh.pool = std::string(pool);
    // Where its settings are: what whoever starts the next task under it has to point the application at.
    if (!home.empty() && home.size() <= kMaxPathBytes && one_line(home)) {
        fresh.home = std::string(home);
    }
    store(fresh);
}

AccountPools::Pool AccountPools::change(const json& args, std::string_view by, std::int64_t ceiling) {
    if (!args.is_object() || !args.contains("app") || !args.at("app").is_string() || !known_app(args.at("app").get<std::string>())) {
        fail("INVALID_ARGUMENT", "app must be one of claude, codex, antigravity, grok-build");
    }
    Pool pool;
    pool.app = args.at("app").get<std::string>();
    pool.pool = "default";
    if (args.contains("pool") && !args.at("pool").is_null()) {
        if (!args.at("pool").is_string() || !valid_name(args.at("pool").get<std::string>())) {
            fail("INVALID_ARGUMENT", std::format("pool must be the name of an account, 1 to {} bytes, or \"default\"", kMaxNameBytes));
        }
        pool.pool = args.at("pool").get<std::string>();
    }
    load();
    const std::string key = key_of(pool.app, pool.pool);
    const auto stored = text_setting(database_, key);
    if (stored) {
        pool = parse(key, *stored);
    }
    const std::string now = to_rfc3339(clock_());
    if (!pool.rest_until.empty() && pool.rest_until <= now) {
        pool.rest_until.clear();
    }
    // An account that is gone: nothing is kept of it. It is remembered again once a task runs under it.
    if (args.contains("forget") && args.at("forget").is_boolean() && args.at("forget").get<bool>()) {
        if (stored) {
            erase_setting(database_, key);
            known_.erase(key);
            events_.append("settings.changed", {}, "account_pool",
                           {{"app", pool.app}, {"pool", pool.pool}, {"forgotten", true}, {"by", std::string(by)}});
        }
        Pool gone;
        gone.app = pool.app;
        gone.pool = pool.pool;
        return gone;
    }
    json changed = json::array();
    if (args.contains("limit")) {
        changed.push_back("limit");
        const json& limit = args.at("limit");
        const std::int64_t highest = std::clamp<std::int64_t>(ceiling, 1, kMaxLimit);
        if (limit.is_null()) {
            pool.limit.reset();
        } else if (limit.is_number_integer() && limit.get<std::int64_t>() >= 1 && limit.get<std::int64_t>() <= highest) {
            pool.limit = limit.get<std::int64_t>();
        } else {
            fail("INVALID_ARGUMENT",
                 std::format("limit must be between 1 and {} (no account takes more than all tasks together), or null to follow "
                             "the number per account again; rest_until is for an account that should get no task",
                             highest),
                 {{"highest", highest}});
        }
    }
    if (args.contains("rest_until")) {
        changed.push_back("rest_until");
        const json& until = args.at("rest_until");
        if (until.is_null() || (until.is_string() && until.get<std::string>().empty())) {
            pool.rest_until.clear();
        } else {
            const std::string latest = to_rfc3339(clock_() + std::chrono::hours(kMaxRestHours));
            const std::string wanted = until.is_string() && looks_like_time(until.get<std::string>()) ? normal_time(until.get<std::string>()) : std::string();
            if (wanted.empty() || wanted <= now || wanted > latest) {
                fail("INVALID_ARGUMENT",
                     std::format("rest_until must be a time in UTC like 2026-12-09T07:30:00Z, after now ({}) and at most {} days "
                                 "ahead, or null to end the rest",
                                 now, kMaxRestHours / 24),
                     {{"now", now}, {"latest", latest}});
            }
            pool.rest_until = wanted;
        }
    }
    for (const TextField& field : kTexts) {
        if (const auto text = named_text(args, field.name, field.max_bytes)) {
            changed.push_back(field.name);
            pool.*field.member = *text;
        }
    }
    if (args.contains("main_account")) {
        if (pool.pool != "default") {
            fail("INVALID_ARGUMENT", "main_account says which account the usual one (pool \"default\") is; a folder's account is the multi-account tool's to say");
        }
        const auto key = named_text(args, "main_account", 16);
        changed.push_back("main_account");
        pool.main = key.value_or("");
    }
    if (args.contains("off")) {
        const json& off = args.at("off");
        if (!off.is_null() && !off.is_boolean()) {
            fail("INVALID_ARGUMENT", "off must be true (the account is taken out of use) or false");
        }
        changed.push_back("off");
        pool.off = off.is_boolean() && off.get<bool>();
        // One folder taken back into use: its account is no longer out of use as a whole.
        if (!pool.off) {
            if (const auto known = linked(pool.app, pool.pool); known && key_off(pool.app, known->key)) {
                std::set<std::string> keys = off_keys();
                keys.erase(std::format("{}/{}", pool.app, known->key));
                store_text_setting(database_, kOffKeys, json(keys).dump());
            }
        }
    }
    if (args.contains("priority")) {
        const json& priority = args.at("priority");
        const std::string wanted = priority.is_null() ? std::string("normal") : priority.is_string() ? priority.get<std::string>() : std::string();
        if (wanted != "first" && wanted != "normal" && wanted != "last") {
            fail("INVALID_ARGUMENT", "priority must be \"first\" (used before the others), \"last\" (only when no other has room), or \"normal\" (null does the same)");
        }
        changed.push_back("priority");
        pool.priority = wanted == "normal" ? std::string() : wanted;
    }
    if (args.contains("reserve_percent")) {
        const json& percent = args.at("reserve_percent");
        if (!percent.is_null() && (!percent.is_number_integer() || percent.get<std::int64_t>() < 0 || percent.get<std::int64_t>() > kMaxReservePercent)) {
            fail("INVALID_ARGUMENT", std::format("reserve_percent must be 0 to {} (percent of the quota that is kept), or null to follow the number for every account", kMaxReservePercent));
        }
        changed.push_back("reserve_percent");
        pool.reserve_percent = percent.is_null() ? std::nullopt : std::optional<std::int64_t>(percent.get<std::int64_t>());
    }
    if (args.contains("reserve_amount")) {
        const json& amount = args.at("reserve_amount");
        if (!amount.is_null() && (!amount.is_number() || !(amount.get<double>() >= 0.0) || amount.get<double>() > kMaxReserveAmount)) {
            fail("INVALID_ARGUMENT", "reserve_amount must be an amount of 0 or more (what is kept of a prepaid balance), or null to follow the number for every account");
        }
        changed.push_back("reserve_amount");
        pool.reserve_amount = amount.is_null() ? std::nullopt : std::optional<double>(amount_of(amount.get<double>()));
    }
    if (args.contains("weight")) {
        const json& weight = args.at("weight");
        if (!weight.is_null() && (!weight.is_number_integer() || weight.get<std::int64_t>() < 1 || weight.get<std::int64_t>() > kMaxWeight)) {
            fail("INVALID_ARGUMENT", std::format("weight must be 1 to {} (how big its quota is against the other accounts'), or null for 1", kMaxWeight));
        }
        changed.push_back("weight");
        pool.weight = weight.is_null() ? std::nullopt : std::optional<std::int64_t>(weight.get<std::int64_t>());
    }
    if (args.contains("quota_left")) {
        const json& left = args.at("quota_left");
        if (!left.is_null() && (!left.is_number_integer() || left.get<std::int64_t>() < 0 || left.get<std::int64_t>() > 100)) {
            fail("INVALID_ARGUMENT", "quota_left must be 0 to 100 (percent of its quota that is left, as read now), or null to take it away");
        }
        changed.push_back("quota_left");
        if (left.is_null()) {
            pool.quota_left.reset();
            pool.quota_at.clear();
            pool.quota_resets_at.clear();
        } else {
            pool.quota_left = left.get<std::int64_t>();
            pool.quota_at = now;
            // A window that started anew since it was last said is over.
            if (!pool.quota_resets_at.empty() && pool.quota_resets_at <= now) {
                pool.quota_resets_at.clear();
            }
        }
    }
    if (args.contains("quota_resets_at")) {
        const json& until = args.at("quota_resets_at");
        changed.push_back("quota_resets_at");
        if (until.is_null() || (until.is_string() && until.get<std::string>().empty())) {
            pool.quota_resets_at.clear();
        } else {
            const std::string latest = to_rfc3339(clock_() + std::chrono::hours(kMaxRestHours));
            const std::string wanted = until.is_string() && looks_like_time(until.get<std::string>()) ? normal_time(until.get<std::string>()) : std::string();
            if (wanted.empty() || wanted <= now || wanted > latest) {
                fail("INVALID_ARGUMENT",
                     std::format("quota_resets_at must be a time in UTC like 2026-12-09T07:30:00Z, after now ({}) and at most {} days ahead, or null",
                                 now, kMaxRestHours / 24),
                     {{"now", now}, {"latest", latest}});
            }
            if (!pool.quota_left) {
                fail("INVALID_ARGUMENT", "quota_resets_at goes with quota_left: say what is left of the quota too");
            }
            pool.quota_resets_at = wanted;
        }
    }
    if (changed.empty()) {
        fail("INVALID_ARGUMENT", "name what to change: limit, rest_until, label, note, home, launcher, workdir, main_account, off, priority, reserve_percent, reserve_amount, weight, quota_left, quota_resets_at, or forget");
    }
    if (!stored && !known_.contains(key) && known_.size() >= kMaxPools) {
        fail("TOO_MANY_POOLS", std::format("{} accounts are on record already; forget one that is gone first", kMaxPools));
    }
    pool.changed_by = std::string(by);
    pool.changed_at = now;
    store(pool);
    // What changed is said by name; the folders themselves stay out of the log.
    events_.append("settings.changed", {}, "account_pool",
                   {{"app", pool.app},
                    {"pool", pool.pool},
                    {"changed", std::move(changed)},
                    {"limit", pool.limit ? json(*pool.limit) : json(nullptr)},
                    {"rest_until", pool.rest_until.empty() ? json(nullptr) : json(pool.rest_until)},
                    {"priority", pool.priority.empty() ? json("normal") : json(pool.priority)},
                    {"reserve_percent", pool.reserve_percent ? json(*pool.reserve_percent) : json(nullptr)},
                    {"reserve_amount", pool.reserve_amount ? json(*pool.reserve_amount) : json(nullptr)},
                    {"weight", pool.weight ? json(*pool.weight) : json(nullptr)},
                    {"quota_left", pool.quota_left ? json(*pool.quota_left) : json(nullptr)},
                    {"by", std::string(by)}});
    return pool;
}

std::string AccountPools::shortened(std::string_view name) {
    const auto bounded = [](std::string_view text) {
        std::size_t end = std::min(text.size(), kMaxAccountBytes);
        while (end > 0 && end < text.size() && (static_cast<unsigned char>(text[end]) & 0xC0) == 0x80) {
            --end;
        }
        return std::string(text.substr(0, end));
    };
    const std::size_t at = name.find('@');
    if (at == std::string_view::npos || name.find("...") != std::string_view::npos) {
        return bounded(name);
    }
    // Whole characters only: a name may be written in more than one byte per letter.
    std::size_t keep = 0;
    for (int letters = 0; letters < 3 && keep < at; ++letters) {
        keep += 1;
        while (keep < at && (static_cast<unsigned char>(name[keep]) & 0xC0) == 0x80) {
            keep += 1;
        }
    }
    return bounded(std::format("{}...{}", name.substr(0, keep), name.substr(at)));
}

bool AccountPools::fresh() const {
    return link_at_ && clock_() - *link_at_ <= std::chrono::seconds(kLinkSeconds);
}

json AccountPools::link(const json& args) {
    const std::string source = require_string(args, "source", 24);
    for (const char* list : {"accounts", "known"}) {
        if (args.contains(list) && !args.at(list).is_array()) {
            fail("INVALID_ARGUMENT", std::format("{} must be a list", list));
        }
    }
    // What does not fit is left out, not refused: the tool's answer is not ours to shape.
    const auto text = [](const json& entry, const char* field, std::size_t max_bytes) {
        if (!entry.contains(field) || !entry.at(field).is_string()) {
            return std::string();
        }
        const std::string value = entry.at(field).get<std::string>();
        return value.size() <= max_bytes && one_line(value) ? value : std::string();
    };
    const auto read = [&](const json& entry) {
        Linked linked;
        linked.account = shortened(text(entry, "account", 120));
        linked.plan = text(entry, "plan", 24);
        linked.key = text(entry, "key", 16);
        linked.balance = text(entry, "balance", 24);
        if (entry.contains("left") && entry.at("left").is_number()) {
            linked.left = std::clamp<std::int64_t>(static_cast<std::int64_t>(entry.at("left").get<double>()), 0, 100);
        }
        if (const std::string resets = text(entry, "resets_at", 30); looks_like_time(resets)) {
            linked.resets_at = normal_time(resets);
        }
        const auto count = [&](const char* field, std::int64_t most) {
            const bool given = entry.contains(field) && entry.at(field).is_number_integer();
            const std::int64_t value = given ? entry.at(field).get<std::int64_t>() : 0;
            return value > 0 && value <= most ? value : std::int64_t{0};
        };
        linked.window_minutes = count("window_minutes", 527'040);
        linked.reset_credits = count("reset_credits", 1000);
        linked.current = entry.contains("current") && entry.at("current").is_boolean() && entry.at("current").get<bool>();
        if (const std::string problem = text(entry, "problem", 24); problem == "failed" || problem == "stale" || problem == "old") {
            linked.problem = problem;
        }
        if (const std::string read_at = text(entry, "read_at", 30); looks_like_time(read_at)) {
            linked.read_at = normal_time(read_at);
        }
        return linked;
    };
    std::map<std::string, Linked> directory;
    std::map<std::string, Linked> folders;
    std::set<std::string> spoken;
    for (const json& entry : args.contains("known") ? args.at("known") : json::array()) {
        if (!entry.is_object() || directory.size() >= 2 * kMaxPools) {
            continue;
        }
        const std::string app = text(entry, "app", 32);
        Linked linked = read(entry);
        if (!known_app(app) || linked.key.empty()) {
            continue;
        }
        spoken.insert(app);
        directory[std::format("{}/{}", app, linked.key)] = std::move(linked);
    }
    std::vector<std::pair<std::string, std::string>> homes;
    for (const json& entry : args.contains("accounts") ? args.at("accounts") : json::array()) {
        if (!entry.is_object() || folders.size() >= kMaxPools) {
            continue;
        }
        const std::string app = text(entry, "app", 32);
        const std::string pool = text(entry, "pool", kMaxNameBytes);
        if (!known_app(app) || !valid_name(pool) || pool == "default") {
            continue;
        }
        Linked linked = read(entry);
        // The tool's own record of the account says more than the folder's entry.
        if (const auto listed = directory.find(std::format("{}/{}", app, linked.key)); !linked.key.empty() && listed != directory.end()) {
            linked = listed->second;
        }
        // Said of the folder, not of the account.
        linked.no_tools = entry.contains("no_tools") && entry.at("no_tools").is_boolean() && entry.at("no_tools").get<bool>();
        linked.signed_out = entry.contains("signed_out") && entry.at("signed_out").is_boolean() && entry.at("signed_out").get<bool>();
        if (const std::string until = text(entry, "sign_in_until", 30); looks_like_time(until)) {
            linked.sign_in_until = normal_time(until);
        }
        spoken.insert(app);
        const std::string key = key_of(app, pool);
        folders[key] = std::move(linked);
        homes.emplace_back(key, text(entry, "home", kMaxPathBytes));
    }
    linked_ = std::move(folders);
    directory_ = std::move(directory);
    spoken_ = std::move(spoken);
    link_source_ = source;
    link_problem_ = optional_string(args, "problem", 200).value_or("");
    link_root_ = folded_path(optional_string(args, "root", kMaxPathBytes).value_or(""));
    link_at_ = clock_();
    // Folders the tool does not manage, of an application it speaks for, and that nobody wrote
    // anything down about: seen once at work (a test, a one-off), not accounts to keep.
    for (const Pool& pool : all()) {
        const std::string key = key_of(pool.app, pool.pool);
        if (pool.pool != "default" && spoken_.contains(pool.app) && !linked_.contains(key) && pool.changed_by.empty()) {
            erase_setting(database_, key);
            known_.erase(key);
            continue;
        }
        // Deleted in the tool and gone from the disk: nothing can run there any more, and
        // what was written down about it is about nothing.
        if (dropped(pool)) {
            // The gateway sends UTF-8 even when Windows uses another code page.
            const std::filesystem::path home(std::u8string(pool.home.begin(), pool.home.end()));
            std::error_code missing;
            if (!std::filesystem::exists(home, missing) && !missing) {
                erase_setting(database_, key);
                known_.erase(key);
            }
        }
    }
    for (const auto& [key, home] : homes) {
        const std::string_view rest = std::string_view(key).substr(kPrefix.size());
        const std::size_t dot = rest.find('.');
        seen(rest.substr(0, dot), rest.substr(dot + 1), home);
    }
    // A folder of an account that is out of use as a whole is out of use too: also one the
    // tool made since, and the usual account once it is said to be that account.
    if (const std::set<std::string> keys = off_keys(); !keys.empty()) {
        for (const auto& [app, pool, known] : linked_all()) {
            if (known.key.empty() || !keys.contains(std::format("{}/{}", app, known.key))) {
                continue;
            }
            if (auto record = find(app, pool); record && !record->off) {
                record->off = true;
                store(*record);
            }
        }
    }
    return link_state();
}

std::set<std::string> AccountPools::off_keys() {
    std::set<std::string> keys;
    const json stored = json::parse(text_setting(database_, kOffKeys).value_or("[]"), nullptr, false);
    if (stored.is_array()) {
        for (const json& entry : stored) {
            if (entry.is_string()) {
                keys.insert(entry.get<std::string>());
            }
        }
    }
    return keys;
}

bool AccountPools::key_off(std::string_view app, std::string_view key) {
    return !key.empty() && off_keys().contains(std::format("{}/{}", app, key));
}

std::int64_t AccountPools::switch_account(std::string_view app, std::string_view key, bool off, std::string_view by) {
    if (!known_app(app)) {
        fail("INVALID_ARGUMENT", "app must be one of claude, codex, antigravity, grok-build");
    }
    if (key.empty() || key.size() > 16 || !std::ranges::all_of(key, [](unsigned char letter) { return std::isalnum(letter) != 0; })) {
        fail("INVALID_ARGUMENT", "account_key must be the key of an account as tool_accounts lists it");
    }
    std::set<std::string> keys = off_keys();
    const std::string name = std::format("{}/{}", app, key);
    if (off) {
        if (!keys.contains(name) && keys.size() >= kMaxOffKeys) {
            fail("TOO_MANY_POOLS", std::format("{} accounts are out of use already; take one back first", kMaxOffKeys));
        }
        keys.insert(name);
    } else {
        keys.erase(name);
    }
    store_text_setting(database_, kOffKeys, json(keys).dump());
    // Every folder that runs under it now, and the usual account when it is this one. Who
    // changed a record last is left as it is: nothing was written down about the folder.
    std::int64_t changed = 0;
    for (const auto& [folder_app, pool, known] : linked_all()) {
        if (folder_app != app || known.key != key) {
            continue;
        }
        Pool target;
        if (auto record = find(app, pool)) {
            target = *record;
        } else {
            target.app = std::string(app);
            target.pool = pool;
        }
        if (target.off != off) {
            target.off = off;
            store(target);
            changed += 1;
        }
    }
    events_.append("settings.changed", {}, "account_pool",
                   {{"app", std::string(app)}, {"account_key", std::string(key)}, {"off", off}, {"by", std::string(by)}});
    return changed;
}

bool AccountPools::spoken_for(std::string_view app) {
    return fresh() && spoken_.contains(std::string(app));
}

bool AccountPools::dropped(const Pool& pool) {
    if (link_root_.empty() || pool.home.empty() || pool.pool == "default" || !spoken_for(pool.app) || linked_.contains(key_of(pool.app, pool.pool))) {
        return false;
    }
    return folded_path(pool.home).starts_with(link_root_ + "/");
}

std::optional<AccountPools::Linked> AccountPools::linked(std::string_view app, std::string_view pool) {
    if (!fresh()) {
        return std::nullopt;
    }
    if (pool == "default") {
        // The usual account is one of the tool's when the operator said which.
        const auto record = find(app, "default");
        if (!record || record->main.empty()) {
            return std::nullopt;
        }
        const auto listed = directory_.find(std::format("{}/{}", app, record->main));
        return listed == directory_.end() ? std::nullopt : std::optional(listed->second);
    }
    const auto found = linked_.find(key_of(app, pool));
    return found == linked_.end() ? std::nullopt : std::optional(found->second);
}

std::vector<AccountPools::LinkedAccount> AccountPools::linked_all() {
    std::vector<LinkedAccount> all;
    for (const auto& [key, known] : linked_) {
        // "pool.<app>.<pool>": an application's name has no dot.
        const std::string_view rest = std::string_view(key).substr(kPrefix.size());
        const std::size_t dot = rest.find('.');
        all.push_back({std::string(rest.substr(0, dot)), std::string(rest.substr(dot + 1)), known});
    }
    for (const std::string& app : spoken_) {
        if (const auto usual = linked(app, "default")) {
            all.push_back({app, "default", *usual});
        }
    }
    return all;
}

json AccountPools::known_accounts(std::string_view app) {
    json listed = json::array();
    if (!fresh()) {
        return listed;
    }
    const std::string prefix = std::format("{}/", app);
    const std::set<std::string> off = off_keys();
    for (const auto& [key, known] : directory_) {
        if (!key.starts_with(prefix)) {
            continue;
        }
        json entry = {{"key", known.key}, {"account", known.account}, {"plan", known.plan}};
        if (off.contains(key)) {
            entry["off"] = true;
        }
        if (known.left) {
            entry["quota"] = quota_view(known);
        }
        if (!known.balance.empty()) {
            entry["balance"] = known.balance;
        }
        if (known.current) {
            entry["current"] = true;
        }
        listed.push_back(std::move(entry));
    }
    return listed;
}

json AccountPools::quota_view(const Linked& linked) {
    json view = {{"left_percent", linked.left.value_or(0)}, {"resets_at", linked.resets_at.empty() ? json(nullptr) : json(linked.resets_at)}};
    if (linked.window_minutes > 0) {
        view["window_minutes"] = linked.window_minutes;
    }
    if (linked.reset_credits > 0) {
        view["reset_credits"] = linked.reset_credits;
    }
    return view;
}

json AccountPools::link_state() {
    if (!link_at_) {
        return nullptr;
    }
    return {{"source", link_source_},
            {"read_at", to_rfc3339(*link_at_)},
            {"accounts", directory_.empty() ? linked_.size() : directory_.size()},
            {"folders", linked_.size()},
            {"fresh", fresh()},
            {"problem", link_problem_.empty() ? json(nullptr) : json(link_problem_)}};
}

std::int64_t AccountPools::restore(std::string_view by) {
    std::int64_t changed = 0;
    for (Pool& pool : all()) {
        const std::string key = key_of(pool.app, pool.pool);
        Statement raw = database_.query("SELECT value FROM settings WHERE key = ?", key);
        if (!raw.step()) {
            continue;
        }
        // Read as it is stored: a rest that is over is still on record, and goes as well.
        const Pool kept = parse(key, raw.text(0));
        if (!kept.tuned()) {
            continue;
        }
        pool.limit.reset();
        pool.rest_until.clear();
        // The usual account is on record only for what was set: when nothing is left, neither is it.
        if (pool.pool == "default" && !pool.described() && !pool.off && pool.priority.empty() && !pool.reserve_percent && !pool.reserve_amount && !pool.sized()) {
            erase_setting(database_, key);
            known_.erase(key);
        } else {
            pool.changed_by = std::string(by);
            pool.changed_at = to_rfc3339(clock_());
            store(pool);
        }
        changed += 1;
    }
    if (changed > 0) {
        events_.append("settings.changed", {}, "account_pool", {{"restored", true}, {"changed", changed}, {"by", std::string(by)}});
    }
    return changed;
}

}  // namespace acm
