// Account pools: what is known and decided about the accounts command-line tasks
// run under. An application has its usual account ("default") and, with a
// multi-account tool, further instances that each have their own vendor quota.
//
// The operator sets how many tasks may run in all and under one account. Within
// that, whoever dispatches the work may tune a single account: give it a limit of
// its own (a strong plan takes more, a weak one less) or let it rest until a time
// (it ran into its vendor's limit). And anybody who knows may write down how the
// account is used, as a reminder for whoever dispatches next: a label, the folder
// of its settings (the instance of the multi-account tool), how its command line
// is started, the folder tasks are started from, and a note. The operator can
// switch changes by sessions off, sees who changed what last, and takes every
// limit and rest away at once; what was written down about an account stays.
//
// The operator also says which accounts are used before the others: an account is
// "first", as usual, or "last". Whoever dispatches is told the order, and for every
// application the one account the next task starts under.
//
// And the operator may keep a part of an account's quota from being used up: a
// percentage of the vendor's quota window, or an amount of a prepaid balance. An
// account that is down to what is kept takes no further task.
//
// Within one place in the order, tasks are spread over the accounts by the quota
// each has left: an account takes tasks in proportion to its share (how big its
// quota is against the others') times what is left of it above what is kept. What
// is left is what a multi-account tool says; for an account no tool reads (Claude,
// Antigravity, ...), what somebody read and wrote down, until its window starts anew.
//
// Kept small on purpose, because every session that asks for the load reads it:
// at most kMaxPools accounts are remembered and every text is one short line.
#pragma once

#include "common.hpp"
#include "database.hpp"
#include "event_log.hpp"

#include <map>
#include <optional>
#include <set>
#include <string>
#include <vector>

namespace acm {

class AccountPools {
public:
    static constexpr std::size_t kMaxNameBytes = 64;
    static constexpr std::size_t kMaxLabelBytes = 40;
    static constexpr std::size_t kMaxNoteBytes = 120;
    // A folder, or the way a command line is started.
    static constexpr std::size_t kMaxPathBytes = 200;
    static constexpr std::size_t kMaxPools = 24;
    static constexpr std::int64_t kMaxLimit = 1000;
    static constexpr std::int64_t kMaxRestHours = 7 * 24;
    // What may be kept of an account's quota: up to this percentage, or this amount.
    static constexpr std::int64_t kMaxReservePercent = 99;
    static constexpr double kMaxReserveAmount = 1000000000.0;
    // How big an account's quota is against the others' (a strong plan more, a weak one less).
    static constexpr std::int64_t kMaxWeight = 100;

    AccountPools(Database& database, EventLog& events, Clock clock)
        : database_(database), events_(events), clock_(std::move(clock)) {}

    struct Pool {
        std::string app;
        std::string pool;                   // "default" is the application's usual account
        std::optional<std::int64_t> limit;  // its own limit; none follows the operator's number per account
        std::string rest_until;             // RFC 3339; empty when it does not rest
        std::string label;
        std::string note;
        std::string home;      // the folder of its settings, as the application is pointed at it
        std::string launcher;  // how its command line is started: a program, a script, a line to type
        std::string workdir;   // the folder tasks under it are started from
        // Only for "default": which of the accounts a multi-account tool manages the
        // application's usual account is (the tool's key of it), when the operator said so.
        std::string main;
        // Taken out of use by the operator: nothing is started under it, and no session is
        // told about it. Only the operator sees it, and can take it back into use.
        bool off = false;
        // The operator's order: "first" is used before the others, "last" only when no
        // other has room; empty is as usual.
        std::string priority;
        // What the operator keeps of its quota: no further task is started under it once that
        // little is left. A percentage of the vendor's quota window, an amount of a prepaid
        // balance. None follows the operator's number for every account; 0 keeps nothing.
        std::optional<std::int64_t> reserve_percent;
        std::optional<double> reserve_amount;
        // Its share: how big its quota is against the other accounts'. None is 1.
        std::optional<std::int64_t> weight;
        // What is left of its quota in percent, as somebody read it, for an account no
        // multi-account tool reads; when it was said, and when the window starts anew.
        std::optional<std::int64_t> quota_left;
        std::string quota_at;
        std::string quota_resets_at;
        std::string changed_by;
        std::string changed_at;

        // Decided: what changes how many tasks it takes.
        bool tuned() const { return limit.has_value() || !rest_until.empty(); }
        // Written down: what reminds of how it is used.
        bool described() const { return !label.empty() || !note.empty() || !home.empty() || !launcher.empty() || !workdir.empty() || !main.empty(); }
        // Said about its quota: its share, or what is left of it.
        bool sized() const { return weight.has_value() || quota_left.has_value(); }
    };

    // What is left of an account's quota as it was written down: the percent said, or 100
    // once the window it was said for started anew; none when nothing was said.
    static std::optional<std::int64_t> told_left(const Pool& pool, std::string_view now);

    // Every account that is remembered, by application and name. A rest that is over is not told.
    std::vector<Pool> all();
    std::optional<Pool> find(std::string_view app, std::string_view pool);
    // Whether the operator took this account out of use ("" is the usual account).
    bool is_off(std::string_view app, std::string_view pool);

    // An account was seen at work: it is remembered from now on, with the folder of its
    // settings, so that it is listed when nothing runs under it. Costs a write only the first time.
    void seen(std::string_view app, std::string_view pool, std::string_view home);

    // {app, pool?, limit?, rest_until?, label?, note?, home?, launcher?, workdir?, main_account?, off?, priority?,
    // reserve_percent?, reserve_amount?, weight?, quota_left?, quota_resets_at?, forget?}: only
    // what is named changes; null (or "") takes a value away. main_account is for the usual
    // account only: the key of the account it is among those a multi-account tool manages. `ceiling` is the highest limit
    // that may be given. Must be called inside the caller's open transaction.
    Pool change(const json& args, std::string_view by, std::int64_t ceiling);

    // Every limit and rest is taken away; the accounts and what is written down about them
    // stay. Says how many changed. Must be called inside the caller's open transaction.
    std::int64_t restore(std::string_view by);

    // What a multi-account tool on this computer says about the account behind a folder: who
    // it is (told with the name shortened, never in full), its plan and how much of its
    // vendor's quota is left. The gateway asks the tool every few minutes and tells it here;
    // it is kept in memory only and told on only while it is fresh.
    static constexpr std::int64_t kLinkSeconds = 900;
    static constexpr std::size_t kMaxAccountBytes = 48;
    struct Linked {
        std::string account;               // a shortened name, like "abc...@example.com"
        std::string plan;
        std::string key;                   // the same for every folder that runs under one account
        std::optional<std::int64_t> left;  // percent left of the quota window that is tightest
        std::string resets_at;             // when that window starts anew
        std::int64_t window_minutes = 0;   // how long that window is; 0 where the tool does not say
        std::int64_t reset_credits = 0;    // how often its quota can be reset at once, by the operator in the tool
        std::string balance;               // what is left on a prepaid key, as the tool says it
        bool current = false;              // the one the tool itself has selected for the application
        std::string problem;               // why there is no reading of its quota: "failed", "stale" or "old"
        std::string read_at;               // when the tool last read its quota, where it says so
        bool no_tools = false;             // its folder lacks AGORA's MCP entry: tasks there cannot use AGORA's tools
        bool signed_out = false;           // the sign-in in its folder has run out: a task started there fails
        std::string sign_in_until;         // its sign-in is an outdated copy, which serves until then
    };
    // Gateway: {source, accounts: [{app, pool, home?, key?, ...}], known: [{app, key, account?,
    // plan?, left?, resets_at?, window_minutes?, reset_credits?, balance?, current?}], problem?}. `known` is every account the
    // tool manages; `accounts` says which of its folders runs under which of them (an entry
    // may carry the same fields itself, for an account that is not among the known ones).
    // Replaces what was told before. A folder that is new is put on record. For an
    // application the tool speaks for, a folder the tool does not manage is not kept unless
    // somebody wrote something down about it. Returns link_state(). Must be called inside
    // the caller's open transaction.
    json link(const json& args);
    // {left_percent, resets_at, window_minutes?, reset_credits?} of a reading that has `left`.
    static json quota_view(const Linked& linked);
    // What the tool says about the account of a folder; for "default", about the account
    // the operator said the usual one is.
    std::optional<Linked> linked(std::string_view app, std::string_view pool);
    // Whether a fresh link names accounts or folders of this application.
    bool spoken_for(std::string_view app);
    // A folder the tool made (it lies under the tool's own folder of instances, link `root`)
    // that the tool no longer has: deleted there. It is not offered for new tasks; its record
    // goes by itself once the folder is gone from the disk as well.
    bool dropped(const Pool& pool);
    // Operator: the accounts the tool manages for an application, [{key, account, plan,
    // quota?, balance?, current?, off?}], to choose the usual account from.
    json known_accounts(std::string_view app);
    // Operator: an account the tool manages is taken out of use as a whole (or back), by
    // the tool's key of it: every folder that runs under it, the usual account when it is
    // this one, a folder the tool makes for it later, and the account itself while it has
    // no folder. Says how many records changed. Must be called inside the caller's open
    // transaction.
    static constexpr std::size_t kMaxOffKeys = 64;
    std::int64_t switch_account(std::string_view app, std::string_view key, bool off, std::string_view by);
    bool key_off(std::string_view app, std::string_view key);
    // Everything that was told last, fresh or not: {app, pool, what is known}.
    struct LinkedAccount {
        std::string app;
        std::string pool;
        Linked known;
    };
    std::vector<LinkedAccount> linked_all();
    // {source, read_at, accounts, fresh, problem}; null before anything was told.
    json link_state();
    // "abcdef@example.com" as "abc...@example.com": enough to tell accounts apart.
    static std::string shortened(std::string_view name);

    // Whether an account is down to what is kept of its quota: `left` percent of its quota
    // window against `percent`, or its prepaid `balance` (as the tool says it) against
    // `amount`. Nothing is kept by 0, and what is not known holds nothing back.
    static bool at_reserve(const std::optional<std::int64_t>& left, std::string_view balance, std::int64_t percent, double amount);
    // Whether a prepaid `balance` (as the tool says it) is known to be used up: a number, and
    // not above zero. A balance that is not told, or not a number, is not "used up".
    static bool balance_empty(std::string_view balance);
    // An amount as it is told and stored: two decimals.
    static double amount_of(double value);

    // The place of a priority in the order: 0 for "first", 1 as usual, 2 for "last".
    static int rank_of(std::string_view priority);
    // One account as the choice sees it.
    struct Candidate {
        int rank = 1;
        // Whether it takes a task now: it has room, does not rest and is not out of quota.
        bool room = false;
        // Percent left of its vendor's quota, where a multi-account tool says so.
        std::optional<std::int64_t> left;
        // Tasks that run under it now (under its account, when folders share one).
        std::int64_t tasks = 0;
        // Its share, the percent of its quota that is kept, and its limit (0: none).
        std::int64_t weight = 1;
        std::int64_t keep = 0;
        std::int64_t limit = 0;
        // The account it runs under, where several folders share one: they share its tasks too.
        std::string account;
    };
    // Which of them the next task starts under: among those with room the best place in
    // the operator's order; within one place the one with the fewest tasks for the quota
    // it has to give, (tasks + 1) / (weight * (left - keep)), with kUnknownLeft where what is
    // left is not known; then the fewest tasks, then the one listed first. None when none
    // has room.
    static constexpr std::int64_t kUnknownLeft = 50;
    // An account with this little left, or whose quota the tool could not read, is used only
    // when no other account has room: like a reserve.
    static constexpr std::int64_t kLowLeft = 10;
    static constexpr int kLastResort = 3;
    static std::optional<std::size_t> next_of(const std::vector<Candidate>& candidates);
    // The accounts the next `count` tasks start under, one after the other, each counted as
    // running when the next is chosen; fewer when the accounts run out of room.
    static std::vector<std::size_t> order_of(std::vector<Candidate> candidates, std::size_t count);

    static bool known_app(std::string_view app);
    // The record as it is told: only what is set.
    static json view_of(const Pool& pool);

private:
    void load();
    void store(const Pool& pool);
    // "<app>/<key>" of the accounts that are out of use as a whole.
    std::set<std::string> off_keys();

    Database& database_;
    EventLog& events_;
    Clock clock_;
    // Keys of the accounts on record, read once.
    std::set<std::string> known_;
    bool loaded_ = false;
    // Folder -> what is known of its account; and every account the tool manages, by "<app>/<key>".
    std::map<std::string, Linked> linked_;
    std::map<std::string, Linked> directory_;
    std::set<std::string> spoken_;
    bool fresh() const;
    std::string link_source_;
    std::string link_problem_;
    std::string link_root_;  // the tool's folder of instances, lower case with forward slashes
    std::optional<TimePoint> link_at_;
};

}  // namespace acm
