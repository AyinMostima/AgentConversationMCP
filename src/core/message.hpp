// Messages: the single write path into a conversation, visibility-filtered
// reads with a sequence cursor, per-recipient receipts and explicit
// acknowledgement.
//
// Receipt states for one recipient of one message:
//   available     stored and readable by that recipient
//   read          the service returned the body to that recipient's session
//   acknowledged  the recipient explicitly confirmed it
// A page refresh or an HTTP 200 on another path never advances these states.
#pragma once

#include "common.hpp"
#include "conversation.hpp"
#include "database.hpp"
#include "event_log.hpp"
#include "identity.hpp"
#include "window.hpp"

#include <functional>

namespace acm {

// Who is writing. A null session means the operator console.
struct Author {
    const Session* session = nullptr;
};

// One message to append. Identity is never part of the draft.
struct Draft {
    std::string conversation_id;
    std::string kind = "message";
    std::string body;
    json payload = nullptr;
    // When set, identifies the request for idempotency instead of payload, so values the
    // service derives (hashes, sizes) do not turn a retry into a conflict.
    json fingerprint = nullptr;
    std::vector<std::string> recipient_session_ids;
    std::optional<std::string> reply_to_message_id;
    std::optional<std::string> idempotency_key;
    // Asks for the readers to be interrupted: see delivery.hpp.
    bool urgent = false;
    // One of the kinds that have to be acted on at once (data_request, colab_auth): a reader
    // that is woken from outside is woken for it whatever its wake budget says (wake.hpp).
    std::optional<std::string> instant;
    // Which window of the author's session wrote it, when that is known, and the
    // windows it is meant for. Without targets it is for every window of its readers.
    std::optional<std::string> author_window_id;
    std::vector<Window> to_windows;
    // Requests in the same conversation that this message answers: message ids, or their
    // sequence numbers there. See Windows::waiting_ids for what that settles.
    std::vector<std::string> answers;
};

// Who a message is from, as readers are told, for a query with the messages as m: "agent",
// "operator" or "service". The gateway's own notices (a job ended, a runtime was got, a warning)
// come in through the operator's door and are delivered as the operator's own words are, but the operator did not write them.
// They are told by the keys the gateway gives them; the console's keys are random.
inline constexpr std::string_view kSenderKindSql =
    "CASE WHEN m.sender_kind = 'operator' AND substr(m.body, 1, 1) = '[' AND (m.idempotency_key GLOB 'compute-*' "
    "OR m.idempotency_key GLOB 'hpc-*' OR m.idempotency_key GLOB 'thunder-*' OR m.idempotency_key GLOB 'colab-*' "
    "OR m.idempotency_key GLOB 'alert-*') THEN 'service' ELSE m.sender_kind END";
// How such a notice is named to a session.
inline constexpr std::string_view kServiceName = "AGORA (automatic notice)";

class Messages {
public:
    Messages(Database& database, EventLog& events, Conversations& conversations, Clock clock)
        : database_(database), events_(events), conversations_(conversations), clock_(std::move(clock)) {}

    // Agent: {conversation_id, body, kind?, recipient_session_ids?, reply_to_message_id?, idempotency_key}.
    // Without recipients the message is shared with every reading member. With
    // recipients only the sender and those sessions can ever see it.
    // `window` is the caller's window when known; `to_windows` the windows the
    // message is meant for (see window.hpp), each of which must belong to a
    // session that can read the message.
    json send(const Session& session, const json& args, const Window* window = nullptr,
              std::vector<Window> to_windows = {});

    // Agent: {conversation_id, after_seq?, limit?} -> messages visible to the caller
    // with seq > after_seq, plus next_cursor, has_more and last_seq.
    // What one read may hand a session. Text is what fills a reader's context: every way
    // of reading has a bound on it, not only on the number of messages.
    //   kFullBytes     most of one message in a check-in, also one addressed to the reader
    //   kCheckInBytes  all message text of one check-in (new and kept, every conversation)
    //   kKeptListed    how many kept messages come along, the newest ones; one that was
    //                  written longer than kKeptFreshSeconds ago comes as an overview
    //   kPageBytes     one page of read_messages or get_inbox: it ends early once it holds this much
    static constexpr std::size_t kFullBytes = 4000;
    static constexpr std::size_t kCheckInBytes = 24000;
    static constexpr std::int64_t kKeptListed = 12;
    static constexpr std::int64_t kKeptFreshSeconds = 24 * 3600;
    static constexpr std::size_t kPageBytes = 48000;
    /// read_messages: {conversation_id, after_seq?, limit?, message_ids?}. With message_ids,
    /// those messages in full. With after_seq, the page after it, oldest first. With neither,
    /// the newest messages of the conversation (first_seq says where they begin).
    json read(const Session& session, const json& args);

    // Agent: {conversation_id?, limit?} -> messages addressed to the caller that
    // it has not acknowledged yet, oldest first.
    json inbox(const Session& session, const json& args);

    // Agent: {message_id}. A recipient acknowledges: nothing is to be said to it. The one
    // who wrote it withdraws it: it no longer waits for anybody. Repeating is a no-op.
    json acknowledge(const Session& session, const json& args, const Window* window = nullptr);

    // How many requests a message may answer at once.
    static constexpr std::size_t kMaxAnswers = 16;
    // How many of the requests a session still waits on are listed for it, and how much of each.
    static constexpr std::int64_t kOwedListed = 8;
    static constexpr std::size_t kOwedExcerptBytes = 160;
    // How long a request that was closed without a result is still shown to the one who asked.
    static constexpr std::int64_t kClosedShownSeconds = 24 * 3600;
    /// What this session (this window of it, when known) asked of sessions that owe results
    /// and has no result for: {requests: [{message_id, conversation_id, sequence, to, sent_at,
    /// waited_minutes, state, their_last_sequence?, excerpt}], more}, oldest first. `state`
    /// is "silent" (nothing came back), "holding" (they wrote there since, without saying
    /// that it answers this) or "closed_without_result" (they acknowledged it).
    json owed_to(const Session& session, const Window* window);
    /// The same seen from the one who owes, for the operator: the messages with these ids
    /// (newest first, as Windows::waiting_ids gives them), oldest first, short.
    json owed_by(std::string_view session_id, const std::vector<std::string>& ids);

    // Agent: pass a message the caller can read on to others.
    //   {message_id, to_conversation_id?, recipient_session_ids?, note?, idempotency_key}
    // The copy keeps the original body and records where it came from, so the
    // receiver can tell a relayed message from a first-hand one.
    json forward(const Session& session, const json& args);

    // Agent: messages after the caller's own read cursor in one conversation,
    // excluding its own, and moves that cursor forward.
    // With a window, the cursor is that window's own: two windows of one session
    // each catch up from where they themselves stopped, and each sees what the
    // other wrote.
    // A reader that is far behind is not handed the whole history: it gets the
    // conversation's digest for what that covers, the newest `limit` messages, and
    // how many between were left out (skipped_earlier; read_messages has them). A
    // message that is not addressed to the reader comes cut to kOverviewBytes.
    static constexpr std::size_t kOverviewBytes = 500;
    // Messages that wait for an answer (Windows::waiting_ids): how many are listed, and how
    // much of each.
    static constexpr std::int64_t kWaitingListed = 10;
    static constexpr std::size_t kWaitingBytes = 4000;
    // All of them together, since the list comes with every check-in: the newest get their
    // text first, older ones what is left, and never less than a reminder of this size.
    static constexpr std::size_t kWaitingTotalBytes = 8000;
    static constexpr std::size_t kWaitingReminderBytes = 300;
    /// The messages with these ids (newest first, as Windows::waiting_ids gives them) as
    /// check_in lists them: oldest first, each with where it was sent and why it is the
    /// reader's to answer, and with its text within the sizes above.
    json waiting_view(const Session& session, const std::vector<std::string>& ids, const Window* window);
    /// `budget` is what is left of kCheckInBytes for this check-in; it is counted down.
    /// `only_addressed`: for a reader every pass of which is paid for (a bot host). What was said
    /// to everybody is counted (to_everybody) and not shown; what is for this reader, urgent, kept
    /// or the operator's is shown as ever.
    json unread(const Session& session, std::string_view conversation_id, std::int64_t limit,
                const Window* window = nullptr, std::size_t* budget = nullptr, bool only_addressed = false);

    // Moves the caller's read cursor forward; it never moves back.
    void advance_cursor(const Session& session, std::string_view conversation_id, std::int64_t sequence,
                        const Window* window = nullptr);

    // How many messages addressed to the caller it has not acknowledged yet.
    std::int64_t pending_count(const Session& session);

    // Operator: {conversation_id, body, kind?, recipient_session_ids?, idempotency_key?}.
    json send_as_operator(const json& args, std::vector<Window> to_windows = {});

    // Operator: what one sender wrote, newest first, across conversations. `sender`
    // is an agent id, "operator" for what was written at the console, or "service" for the
    // notices this service writes by itself.
    // {limit?, before?} -> {messages (each with its conversation), has_more, next_before, total}.
    json by_sender(std::string_view sender, const json& args);

    // Operator: every message with all recipient receipts; {after_seq?, limit?}.
    json read_all(std::string_view conversation_id, const json& args);

    // The one place a message row is created. Applies the membership rules for
    // the author, resolves recipients, enforces idempotency and assigns the
    // sequence in a single transaction. `attach` runs inside that transaction
    // for a newly created message only, so dependent rows commit atomically.
    json submit(const Author& author, const Draft& draft,
                const std::function<void(const std::string& message_id)>& attach = {});

private:
    json message_view(std::string_view message_id, const Session* viewer);
    json receipts(std::string_view message_id);
    /// One page of a conversation as a reader sees it, oldest first; `max_bytes` 0 is no bound.
    json page(const Session& session, std::string_view conversation_id, std::int64_t after_seq, std::int64_t limit,
              std::size_t max_bytes, bool record_read = true);
    void mark_read(const Session& session, const std::vector<std::string>& message_ids,
                   std::string_view conversation_id, std::string_view project_id);

    Database& database_;
    EventLog& events_;
    Conversations& conversations_;
    Clock clock_;
};

}  // namespace acm
