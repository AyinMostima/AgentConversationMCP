// The control service is the only rule entry. The MCP gateway, the operator
// API and (later) provider adapters all call these two functions; nothing else
// touches the store. Agent commands are authenticated from the presented
// credential and gated on an approved pairing before they are dispatched.
#pragma once

#include "board.hpp"
#include "bot_control.hpp"
#include "common.hpp"
#include "conversation.hpp"
#include "database.hpp"
#include "delivery.hpp"
#include "event_log.hpp"
#include "identity.hpp"
#include "message.hpp"
#include "progress.hpp"
#include "pools.hpp"
#include "roles.hpp"
#include "tidy.hpp"
#include "wake.hpp"
#include "operator.hpp"
#include "places.hpp"
#include "processes.hpp"
#include "window.hpp"

#include <filesystem>
#include <mutex>
#include <set>

namespace acm {

class ControlService {
public:
    // Opens `<data_dir>/acm.db`, applies migrations and expires overdue pairings.
    explicit ControlService(const std::filesystem::path& data_dir,
                            Clock clock = [] { return std::chrono::system_clock::now(); });

    // Agent entry. `tool` is one of the names in agent_tools().
    // `context` is what the entry point knows about the caller beyond its
    // credential: {client?, client_session?}, the application and its own id of
    // the conversation the call comes from. It selects the caller's window.
    json call_tool(std::string_view token, std::string_view tool, const json& args,
                   const json& context = json::object());

    // Bridge entry: self-enrollment of a credential the bridge generated itself.
    // See Identity::enroll. An enrolled, linked session also joins its lobby.
    json enroll(std::string_view token, const json& args);

    // Hook entry: a client's hook program asks what to put into its conversation.
    // Authenticated by the session's own credential. See Delivery::hook.
    json hook(std::string_view token, const json& args);

    // Operator entry. `target_id` carries the path id for operations on one entity.
    json admin(std::string_view operation, std::string_view target_id, const json& args);

    // Signing in to the console with the operator's account. See OperatorAccount.
    // `remote` is true for a request that came in through the tunnel.
    json operator_status(bool remote);
    json operator_login(const json& args, bool remote);
    json operator_account(const json& args, std::string_view authority, bool remote);
    std::optional<std::string> operator_check(std::string_view token);
    void operator_logout(std::string_view token, bool all);

    // Timer entry, called every few seconds: the next batch of a tidying run under way, or a
    // new run when one is due (see Tidy). The lock is held for one batch only. Returns what
    // the batch did, or null.
    json tidy_when_due();
    json operator_view();

    // Committed events with event_id > after, plus the current watermark.
    json events_after(std::int64_t after, std::int64_t limit);

    static const std::vector<std::string>& agent_tools();
    // Version of the tool contract: raised whenever a tool is added or removed or
    // the parameters of one change. Must equal TOOL_CONTRACT in src/mcp/tools.mjs;
    // a bridge that reports another number was started before the change.
    static constexpr int kToolContract = 27;
    // How many requests that wait for a result are counted for one session in the operator's
    // overview, and how many of the oldest are listed there.
    static constexpr std::int64_t kOwedCounted = 50;
    static constexpr std::size_t kOwedShown = 5;
    // The operator's settings of the register of places: mostly a list of protected paths.
    static constexpr std::size_t kPlacePolicyBytes = 512 * 1024;
    int schema_version();

private:
    // One call that brings a session up to date: goals, task boards and unread messages.
    json check_in(const Session& session, const json& args, const Window* window);
    // The sessions a caller can address, each with its windows.
    json roster(const Session& session, const Window* window, bool all_windows = false);
    /// The operator's shared rules as a check-in gives them: the text once per conversation and
    /// version, afterwards a pointer to it.
    json shared_rules_for(const Window* window);
    /// The caller's proposals that are open or were decided within the last day, in short.
    json proposal_news(const Session& session);
    static constexpr std::size_t kProposalNews = 5;
    json custom_avatars();
    // How a session stands with its vendors' quotas. Its conversations may run under several
    // accounts of the application: `out` is the mark when every account in use is out (else
    // null), `accounts` lists those that are: [{account, until}].
    struct QuotaState {
        json out = nullptr;
        json accounts = json::array();
    };
    QuotaState quota_state(std::string_view session_id, const json& active_limits);
    // The accounts the operator took out of use, as Delivery::limit_key names them: nothing
    // is started under them, and what sessions are told leaves them out.
    std::set<std::string> accounts_off();
    // The quota mark of the application session `session_id` runs in, or null.
    json quota_of_session(std::string_view session_id, const json& active_limits);
    // Rejects targeted messages with CLIENT_OUT_OF_QUOTA when every explicitly named
    // session or window runs under an account whose quota is exhausted.
    void refuse_out_of_quota(const std::vector<std::string>& sessions, const std::vector<Window>& targets);
    // Compacting a conversation: its messages (Conversations::compact) and its board (close_tasks).
    json compact(const Session* session, const json& args, const std::string& by);
    // Activity of the last `days` days for the console's overview: messages per
    // hour (one day) or per day, and who, where, how urgent messages were handed
    // over, and the boards as they stand. Counts only, never text.
    json stats(std::int64_t days);
    // The windows named in args.to_windows, resolved within the caller's project.
    std::vector<Window> target_windows(const Session& session, const json& args);
    /// The windows a message is for when it names none: a reply (reply_to_message_id, answers)
    /// goes back to the window that wrote what it replies to, so that it is not read by
    /// everybody. Not when the caller says who it is for (to_windows, also an empty list:
    /// everybody; recipient_session_ids), and not for an urgent message.
    std::vector<Window> reply_windows(const json& args, std::string_view conversation_id, const Window* window);
    json settings_view();
    // What runs on this computer for the applications: command lines at work, and windows per session.
    json running_view(const std::vector<RunningProcess>& scan);
    // How many command-line tasks run against how many may: in all, per application and per
    // account. Counts only, for a session that is about to start more. Looked up at most
    // every few seconds (kLoadSeconds), since every check-in asks.
    static constexpr std::int64_t kLoadSeconds = 10;
    static constexpr std::int64_t kDefaultParallelTotal = 12;
    static constexpr std::int64_t kDefaultParallelPerPool = 6;
    json load_view();
    // The look itself, before the lock is taken: what it costs holds nobody up.
    std::optional<std::vector<RunningProcess>> scan_when_due();
    std::optional<std::vector<RunningProcess>> scan_;
    // `everything` is the operator's: everything that is on record about every account. A session
    // is told how accounts are started only as far as kLoadDetailBytes go, and asks for the
    // rest one account at a time.
    static constexpr std::size_t kLoadDetailBytes = 3000;
    // Accounts that run more than they may are named in the load, this many at most.
    static constexpr std::size_t kLoadOverAccounts = 8;
    json load_of(const json& processes, const json& sessions, bool everything);
    // One account gets a limit of its own or a rest, or what is written down about it changes
    // (label, note, home, launcher, workdir); the load as it is afterwards, with that account.
    // A session stays within the operator's total; the operator may give any number.
    json change_pool(const json& args, std::string_view by, bool by_session);
    // One sentence for check_in when the limits are reached or passed; null otherwise.
    json load_warning();
    // Returns a load_warning string when one account runs far ahead of start_under, or null.
    json piled_up(const json& load);
    // Task-count lead over start_under that triggers a pile-up load_warning.
    static constexpr std::int64_t kPiledUp = 3;
    // Entry-point command, not part of the tool contract: a session sets up, tests,
    // inspects or removes the signal that triggers it from outside. {op, url?, key?, include_text?}
    json own_wake_hook(const Session& session, const json& args);
    // Gateway, with a session's own credential: may this session operate Colab on this
    // computer, and who is it. {tool, changes?, detail?}; a change is written to the event
    // log. Answers {session_id, label, window, conversation_id} (where it is written to).
    json colab_use(const Session& session, const Window* window, const json& args);
    // Gateway, with a session's own credential: may this session operate Thunder Compute.
    json thunder_use(const Session& session, const Window* window, const json& args);
    /** The same for the supercomputer (hpc_call, compute_exec on hpc:<cluster>). */
    json hpc_use(const Session& session, const Window* window, const json& args);
    // The register of working places, asked by the gateway on behalf of a session: {do, ...}.
    json place_use(const Session& session, const Window* window, const json& args);
    // Gateway: how Colab stands (app, units, accounts, runtimes, jobs), kept in memory for
    // kColabSeconds and bounded in size whatever is handed in.
    json colab_state(const json& args);
    // Gateway: the compact Thunder Compute state, kept in memory for 300 seconds.
    json thunder_state(const json& args);
    // Whether the multi-account tool read quota left on an account after `said_at`, when its
    // client said the quota was used up: a sound reading that comes later wins.
    bool overtaken(std::string_view app, std::string_view pool, std::string_view said_at);
    // What the load says about Colab: null while nothing recent is known or the app is not
    // installed. Sessions get the short form (no list of runtimes).
    json colab_view(bool everything);
    // What the load says about Thunder Compute. Sessions get the short form.
    json thunder_view(bool everything);
    /// Sessions that owe results and have open requests: [{session_id, count, more,
    /// oldest_at, requests: [...oldest first, Messages::owed_by]}].
    json owed_results();
    json bot_requests_view();
    static constexpr std::int64_t kColabSeconds = 300;
    static constexpr std::size_t kMaxColabBytes = 32 * 1024;
    static constexpr std::int64_t kThunderSeconds = 300;
    static constexpr std::size_t kMaxThunderBytes = 16 * 1024;
    // Remote access to the console through a tunnel: the operator's settings and
    // the state the gateway last reported. Never contains the tunnel credential.
    json remote_view();
    std::string remote_default_domain();

    std::mutex mutex_;
    Database database_;
    EventLog events_;
    Identity identity_;
    Conversations conversations_;
    Messages messages_;
    Progress progress_;
    Board board_;
    BotControl bots_;
    WakeHooks wake_;
    Delivery delivery_;
    Windows windows_;
    OperatorAccount operator_;
    Roles roles_;
    AccountPools pools_;
    Tidy tidy_;
    Places places_;
    // Whether the tidying run under way has another batch, and when to ask again whether one is due.
    bool tidy_more_ = false;
    std::chrono::steady_clock::time_point tidy_next_look_ = std::chrono::steady_clock::now() + std::chrono::seconds(120);
    // What was measured of each running process at the last look, to tell work from standstill.
    ActivityWatch activity_;
    // The last load summary and when it was made.
    json load_;
    json colab_;
    TimePoint colab_at_{};
    json thunder_;
    TimePoint thunder_at_{};
    TimePoint load_at_{};
    // Folders deleted in the multi-account tool that no task runs in any more: forgotten after the look that found them.
    std::vector<std::pair<std::string, std::string>> forget_dropped_;
    Clock clock_;
};

}  // namespace acm
