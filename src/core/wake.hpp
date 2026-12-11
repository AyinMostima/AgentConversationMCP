// Wake hooks: a way to tell a session that cannot be reached from here that
// work is waiting for it, through an entry point its own vendor provides (for
// Grok Bot: a routine with a webhook trigger).
//
// The operator stores, per session, the address to POST to and the key that
// goes into `Authorization: Bearer <key>`. By default only a signal leaves this
// machine: how many requests and direct messages are waiting, never their
// content; the woken session then comes here by itself to fetch them.
//
// With include_text switched on for a hook, the signal also carries the waiting
// bot requests themselves (who asked, the action, the bot, the text), so the
// instruction appears in the bot's own conversation the moment it is woken.
// Requests delivered this way count as taken once the other side accepted the
// signal; when it did not, they stay queued and go out again.
//
// This module decides when a signal is due and records what became of it. The
// HTTP call itself is made by the gateway process, which asks claim() for what
// to send and reports back with report().
//
// A signal is due for a session when all of these hold:
//   - its hook is enabled and work is waiting (queued bot requests, or unread
//     messages in its direct conversations), or the operator asked for a test
//   - it is not listening right now (it would see the work by itself)
//   - the previous signal is at least kMinIntervalSeconds old, so that work
//     arriving in a burst is announced once
//   - some of the work arrived after the previous signal, or that signal is at
//     least kRepeatSeconds old
// A session that owes results (agent_sessions.result_required_since) is also
// signalled while something it was asked has no result: for a request that
// stayed open for kOwedAfterSeconds, whenever no signal went out for
// kOwedRepeatSeconds, whether or not it read the request. Every signal says how
// many are open ("owed_replies").
// A signal that did not reach the other side at all (the network, not an
// answer from it) is tried again on its own for as long as the work waits:
// after kRetryBaseSeconds, then twice as long each time, up to kRepeatSeconds.
// A signal the other side answered with a refusal says something is set up
// wrongly, so that one waits the full kRepeatSeconds.
//
// Every signal starts a run of the woken client, which costs its user something.
// So each woken session has a budget the operator sets: at most max_per_hour
// signals in any hour and max_per_day in any day (0: no limit). It belongs to the
// session (agent_sessions), so removing the hook and setting a new one keeps it.
// Work that becomes due while the budget is used up is not lost and not announced
// one by one later: the next signal that fits announces all of it. A signal
// counts when it was accepted, or was sent and got no answer; one that was
// refused or never left does not. The operator's test is neither counted nor
// held; a test the session asks for itself is paid from the budget. Neither is an
// urgent message, nor one of the kinds that have to be acted on at once
// (messages.instant: data_request, colab_auth): one that the previous signal could
// not have announced (in a direct conversation, or addressed to the session) is
// announced at once, and again until that signal got through; the signal says how
// many there are, by kind. How often a session may write an urgent message is
// limited where messages are sent. Others see in the roster when the
// session will be woken next (next_wake_at). The vendor's own
// limit on how often a routine may run still applies on its side and shows up
// here as a refused signal.
#pragma once

#include "common.hpp"
#include "database.hpp"
#include "event_log.hpp"

namespace acm {

class WakeHooks {
public:
    static constexpr std::int64_t kListeningSeconds = 45;
    static constexpr std::int64_t kMinIntervalSeconds = 10;
    static constexpr std::int64_t kRepeatSeconds = 300;
    static constexpr std::int64_t kRetryBaseSeconds = 15;
    // A session that owes results is signalled for a request that stayed open this long, and
    // again this often while one stays open, also when it has read everything.
    static constexpr std::int64_t kOwedAfterSeconds = 600;
    static constexpr std::int64_t kOwedRepeatSeconds = 1800;
    // Every signal starts a run of the session's client, which costs its user something. So
    // the longer the oldest open request has waited, the further apart the signals are:
    // after kOwedSlowAfterSeconds every kOwedSlowRepeatSeconds, after kOwedRareAfterSeconds
    // every kOwedRareRepeatSeconds.
    static constexpr std::int64_t kOwedSlowAfterSeconds = 2 * 3600;
    static constexpr std::int64_t kOwedSlowRepeatSeconds = 2 * 3600;
    static constexpr std::int64_t kOwedRareAfterSeconds = 12 * 3600;
    static constexpr std::int64_t kOwedRareRepeatSeconds = 6 * 3600;
    static constexpr std::int64_t kOwedWindowSeconds = 7 * 24 * 3600;
    // The budget a new hook starts with, and the most that can be set.
    static constexpr std::int64_t kDefaultPerHour = 2;
    static constexpr std::int64_t kDefaultPerDay = 16;
    static constexpr std::int64_t kMostPerHour = 60;
    static constexpr std::int64_t kMostPerDay = 1000;
    // A listening session polls every few seconds: one that was not seen for this long is
    // not reading, so an urgent message is announced to it.
    static constexpr std::int64_t kUrgentListeningSeconds = 8;
    // A signal that was claimed and never reported on is given up after this long.
    static constexpr std::int64_t kLostAfterSeconds = 120;
    // Instruction text one signal carries along (include_text), the first request always.
    static constexpr std::size_t kCarriedBytes = 16000;

    WakeHooks(Database& database, EventLog& events, Clock clock)
        : database_(database), events_(events), clock_(std::move(clock)) {}

    // Operator: {url, key?, enabled?, include_text?, max_per_hour?, max_per_day?}. The address
    // must be https (plain http is accepted for this machine only). The key is required the
    // first time and kept when omitted later. Returns the hook without its key.
    json set(std::string_view session_id, const json& args);

    // Operator: remove the hook of a session. Idempotent.
    json remove(std::string_view session_id);

    // Send one signal at the next opportunity whether or not work waits. The operator's goes
    // out at once; the session's own (own = true) is paid from its budget.
    json request_test(std::string_view session_id, bool own = false);

    // Operator view of every hook; never contains a key.
    json list();

    // The hook of one session without its key, or null when it has none.
    json find(std::string_view session_id);

    // When the next work signal may go out for a session whose budget is used up; nothing
    // when a signal may go out now, or when the session has no enabled hook.
    std::optional<std::string> held_until(std::string_view session_id);

    // Gateway: the signals to send now, each with its address and key. Handing
    // one out counts as an attempt, so a second call does not repeat it.
    json claim();

    // Gateway: what became of a claimed signal. {attempt_id, ok, http_status?, detail?}
    json report(const json& args);

private:
    json view(std::string_view session_id);

    Database& database_;
    EventLog& events_;
    Clock clock_;
};

}  // namespace acm
