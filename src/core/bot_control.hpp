// Bot control: one session (the host, for example the Grok Bot main bot) lets
// the other sessions of its project operate the bots it runs. Requests are
// queued here; the host takes them when it is listening, carries them out with
// its own means and reports the outcome, which the requester receives at its
// next check-in. Nothing is pushed to the host and nothing leaves this machine.
//
// What can be asked is a closed list of actions. Removing a bot is not on it:
//   ask             an instruction for the host's main bot           {text}
//   list_bots       which bots the host runs                         {}
//   create_bot      start a new bot                                  {bot, text?}
//   send_to_bot     pass an instruction to one bot                   {bot, text}
//   get_transcript  what one bot said recently                       {bot}
// A request whose wording asks for a bot to be deleted or removed anyway is
// not delivered: it is held until the operator releases or rejects it (removal_screen.hpp).
//
// Lifecycle: held -> queued | rejected | withdrawn (operator or requester)
//            queued -> taken -> done | failed | withdrawn
#pragma once

#include "common.hpp"
#include "database.hpp"
#include "event_log.hpp"
#include "identity.hpp"

namespace acm {

class BotControl {
public:
    // What one check-in hands a requester of its finished requests: the oldest few (the rest come
    // with the next check-in), each result up to kNewsResultBytes (bot_requests has all of it),
    // and of its own request text only enough to know which one it was.
    static constexpr std::size_t kNewsListed = 5;
    static constexpr std::size_t kNewsResultBytes = 12000;
    // All results of one check-in together; one that no longer fits still comes as a beginning.
    static constexpr std::size_t kNewsTotalBytes = 24000;
    static constexpr std::size_t kNewsLeastBytes = 1000;
    static constexpr std::size_t kNewsAskedBytes = 200;
    // A request taken this long ago without a result is overdue: its requester is told once,
    // and the host is reminded of it (see Wake).
    static constexpr std::int64_t kOverdueSeconds = 2 * 3600;
    // A shortened request id is taken when it is at least this long ("brq_" and 8 more) and
    // only one request of the host starts with it.
    static constexpr std::size_t kShortIdLeast = 12;
    // What one progress report keeps, and of it what a check-in hands the requester.
    static constexpr std::size_t kMaxProgressBytes = 4000;
    static constexpr std::size_t kNewsProgressBytes = 1000;
    BotControl(Database& database, EventLog& events, Clock clock)
        : database_(database), events_(events), clock_(std::move(clock)) {}

    // Requester: {action, bot?, text?, host_session_id?, idempotency_key}, or
    // {withdraw, reason?} to withdraw one of its own open requests.
    // Without host_session_id the request goes to the one session of the project
    // that serves bot requests. Unknown actions fail ACTION_NOT_ALLOWED; the
    // session-wide rate limit applies; a repeated idempotency_key returns the
    // first request.
    json request(const Session& session, const json& args);

    // Requester: its own recent requests with their state and results. {limit?}
    json list(const Session& session, const json& args);

    // Host: take queued requests addressed to this session, oldest first, and
    // see the ones it took earlier and has not answered. {limit?}
    // Calling it is what marks a session as serving bot requests.
    json pull(const Session& session, const json& args);

    // Host: report the outcome of a request it took. {request_id, ok?, result, final?}
    // final false reports progress instead: the request stays open, its requester gets the
    // text with its next check-in, and the request is not overdue for a while.
    // request_id may be shortened (as people write them) when only one of its requests starts with it;
    // one that matches none says which are open.
    json respond(const Session& session, const json& args);

    // For check-in: results that finished since the requester last looked (each
    // is handed out once), requests the host took long ago and has not answered
    // (each told once), and how many requests wait for the caller as host.
    json news(const Session& session);

    // Operator: held requests first, then the most recent others.
    json admin_list();
    // One request with all that was said.
    json admin_one(std::string_view request_id) { return row(request_id); }

    // Operator: release a held request to the host, or reject it. Idempotent.
    json decide(std::string_view request_id, bool approve);

    // Operator: withdraw an open request. Idempotent for already withdrawn rows.
    json operator_withdraw(std::string_view request_id, std::string_view reason = {});

private:
    json row(std::string_view request_id);

    Database& database_;
    EventLog& events_;
    Clock clock_;
};

}  // namespace acm
