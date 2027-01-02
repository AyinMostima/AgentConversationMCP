#include "control_service.hpp"

#include "crypto.hpp"
#include "settings.hpp"

#include <array>
#include <algorithm>
#include <cctype>
#include <format>
#include <utility>

namespace acm {

ControlService::ControlService(const std::filesystem::path& data_dir, Clock clock)
    : database_(data_dir / "acm.db"),
      events_(database_, clock),
      identity_(database_, events_, clock),
      conversations_(database_, events_, clock),
      messages_(database_, events_, conversations_, clock),
      progress_(database_, conversations_, messages_, clock),
      board_(database_, events_, conversations_, clock),
      bots_(database_, events_, clock),
      wake_(database_, events_, clock),
      delivery_(database_, events_, clock),
      windows_(database_, events_, clock),
      operator_(database_, events_, clock),
      roles_(database_, events_, clock),
      pools_(database_, events_, clock),
      tidy_(database_, events_, conversations_, data_dir / "archive", clock),
      places_(database_, events_, clock),
      clock_(clock) {
    identity_.expire_stale_pairings();
    // Whatever tunnel a previous run had is gone with that run.
    store_text_setting(database_, "remote_state", "stopped");
    erase_setting(database_, "remote_url");
    erase_setting(database_, "remote_detail");
}

const std::vector<std::string>& ControlService::agent_tools() {
    static const std::vector<std::string> names = {
        "get_session",      "request_pairing",  "check_in",         "list_conversations",
        "get_conversation", "read_messages",    "send_message",     "forward_message",
        "get_inbox",        "acknowledge_message", "list_tasks",    "create_task",
        "update_task",      "propose_conversation", "report_progress", "publish_artifact",
        "get_artifact",     "direct_message",   "bot_request",      "bot_requests",
        "bot_pull",         "bot_respond",      "name_window",      "compact_conversation",
        "running_load",     "set_account_pool", "switch_acm"};
    return names;
}

namespace {

// Cut at a character boundary. Overviews mark the cut.
json overview_text(const json& value, std::size_t limit, const char* suffix = " [...]") {
    if (!value.is_string()) {
        return value;
    }
    const std::string& text = value.get_ref<const std::string&>();
    if (text.size() <= limit) {
        return value;
    }
    std::size_t end = limit;
    while (end > 0 && (static_cast<unsigned char>(text[end]) & 0xC0) == 0x80) {
        --end;
    }
    return text.substr(0, end) + suffix;
}

// The operator's order of applications to hand work to ("agent_order"): known ones, each
// once. Empty when the operator said nothing.
json agent_order_of(Database& database) {
    json order = json::array();
    const json stored = json::parse(text_setting(database, "agent_order").value_or("[]"), nullptr, false);
    if (!stored.is_array()) {
        return order;
    }
    for (const json& app : stored) {
        if (app.is_string() && AccountPools::known_app(app.get<std::string>()) && std::ranges::find(order, app) == order.end()) {
            order.push_back(app);
        }
    }
    return order;
}

}  // namespace

json ControlService::call_tool(std::string_view token, std::string_view tool, const json& args,
                               const json& context) {
    auto scan = tool == "check_in" || tool == "running_load" ? scan_when_due() : std::nullopt;
    const std::lock_guard lock(mutex_);
    scan_ = std::move(scan);
    // Offered by the local command line only, so a client that is triggered from
    // outside can register that trigger by itself. Not listed with the tools.
    if (tool == "own_wake_hook") {
        const Session session = identity_.authenticate(token);
        identity_.require_active(session);
        return own_wake_hook(session, args);
    }
    // colab_use is the gateway's question on behalf of a session (the colab_* tools are
    // carried out there); like the hook above it is not listed with the tools.
    if (tool != "colab_use" && tool != "thunder_use" && tool != "hpc_use" && tool != "place_use" && std::ranges::find(agent_tools(), tool) == agent_tools().end()) {
        fail("UNKNOWN_TOOL", std::format("tool {} is not available", tool));
    }
    const Session session = identity_.authenticate(token);
    const bool open = open_mode(database_);
    // The two tools an unapproved session may use: see its own state, and ask to be paired.
    if (tool == "request_pairing") {
        json result = identity_.request_pairing(session, args);
        if (open && result.at("status") == "active") {
            conversations_.join_lobby(identity_.authenticate(token));
        }
        return result;
    }
    // Default interconnection: every approved, linked session is in its project's lobby.
    if (open && session.status == "active") {
        conversations_.join_lobby(session);
    }
    // Which conversation of its application the call comes from. A window that is
    // only known from its tool calls is kept alive by them.
    std::optional<Window> known;
    if (session.status == "active") {
        known = database_.transaction([&] {
            auto found = windows_.resolve(session, optional_string(context, "client", 32),
                                          optional_string(context, "client_session", 256), std::nullopt);
            if (found) {
                database_.execute("UPDATE windows SET seen_at = ?, event = 'tool' WHERE window_id = ? AND hooked = 0",
                                  to_rfc3339(clock_()), found->window_id);
            }
            return found;
        });
    }
    const Window* window = known ? &*known : nullptr;
    json window_view = window != nullptr ? json{{"window_id", window->window_id}, {"name", window->name}} : json(nullptr);
    // Whether this conversation switched the service off for itself.
    const std::optional<std::string> off_since = window != nullptr ? windows_.off_since(window->window_id) : std::nullopt;
    if (off_since) {
        window_view["acm"] = "off";
        window_view["off_since"] = *off_since;
    }
    if (tool == "get_session") {
        json view = identity_.describe(session);
        const bool active = session.status == "active";
        view["interconnection"] = {{"open_mode", open}, {"linked", session.linked}};
        view["conversations"] = active ? conversations_.list_for_session(session) : json::array();
        // Who else can be addressed, and what became of conversations this session asked for.
        view["project_sessions"] = active ? roster(session, window) : json::array();
        view["proposals"] = active ? conversations_.proposals_of(session) : json::array();
        // The operator's standing rules in full: check_in gives them to a conversation once.
        if (const auto rules = text_setting(database_, "shared_rules"); active && rules) {
            view["shared_rules"] = {{"text", *rules}, {"updated_at", text_setting(database_, "shared_rules_at").value_or("")}};
        }
        // The conversation this call comes from, as others address it.
        view["window"] = window_view;
        return view;
    }
    identity_.require_active(session);
    if (tool == "colab_use") {
        return colab_use(session, window, args);
    }
    if (tool == "thunder_use") {
        return thunder_use(session, window, args);
    }
    if (tool == "hpc_use") {
        return hpc_use(session, window, args);
    }
    if (tool == "place_use") {
        return place_use(session, window, args);
    }
    if (tool == "compact_conversation") {
        return compact(&session, args, window != nullptr ? window->name : session.label);
    }
    if (tool == "running_load") {
        json load = load_view();
        // One account in full: everything that is written down about how it is started.
        if (args.contains("app") && !args.at("app").is_null()) {
            const std::string app = require_string(args, "app", 32);
            const std::string pool = optional_string(args, "pool", AccountPools::kMaxNameBytes).value_or("default");
            if (!AccountPools::known_app(app)) {
                fail("INVALID_ARGUMENT", "app must be one of claude, codex, antigravity, grok-build");
            }
            const auto record = pools_.find(app, pool);
            // An account the operator took out of use is told like one nobody knows.
            load["account"] = record && !record->off ? AccountPools::view_of(*record) : json{{"app", app}, {"pool", pool}, {"on_record", false}};
        }
        return load;
    }
    if (tool == "set_account_pool") {
        if (text_setting(database_, "parallel_agents_adjust").value_or("1") != "1") {
            fail("POOLS_LOCKED", "the operator has switched off changes to account pools by sessions; they are made at the console");
        }
        return change_pool(args, window != nullptr ? window->name : session.label, true);
    }
    if (tool == "name_window") {
        if (window == nullptr) {
            fail("WINDOW_UNKNOWN",
                 "this client does not tell which of its conversations a call comes from, so there is no window to name");
        }
        return windows_.rename(session, *window, args);
    }
    if (tool == "bot_request") {
        return bots_.request(session, args);
    }
    if (tool == "bot_requests") {
        if (args.is_object() && args.contains("withdraw") && !args.at("withdraw").is_null()) {
            return bots_.request(session, args);
        }
        return bots_.list(session, args);
    }
    if (tool == "bot_pull") {
        return bots_.pull(session, args);
    }
    if (tool == "bot_respond") {
        return bots_.respond(session, args);
    }
    if (tool == "direct_message") {
        // Opens the pair's private conversation when needed, then goes through
        // the one message write path like any other send.
        const auto peer = require_string(args, "to_session_id", 96);
        std::vector<Window> targets = target_windows(session, args);
        for (const auto& target : targets) {
            if (target.session_id != peer) {
                fail("INVALID_RECIPIENT", std::format("window {} does not belong to session {}", target.name, peer),
                     {{"window", target.name}});
            }
        }
        refuse_out_of_quota({peer}, targets);
        const json conversation = conversations_.direct(session, peer);
        json draft = args;
        draft.erase("to_session_id");
        if (targets.empty()) {
            // A reply there is for the window that asked, not for every window of that session.
            targets = reply_windows(args, conversation.at("conversation_id").get<std::string>(), window);
        }
        draft["conversation_id"] = conversation.at("conversation_id");
        return messages_.send(session, draft, window, std::move(targets));
    }
    if (tool == "list_conversations") {
        return {{"conversations", conversations_.list_for_session(session)}};
    }
    if (tool == "get_conversation") {
        return conversations_.get_for_session(session, require_string(args, "conversation_id", 96));
    }
    if (tool == "switch_acm") {
        if (window == nullptr) {
            fail("WINDOW_UNKNOWN",
                 "this client does not tell which of its conversations a call comes from, so there is no conversation to switch");
        }
        if (!args.contains("on") || !args.at("on").is_boolean()) {
            fail("INVALID_ARGUMENT", "on must be true or false");
        }
        const bool on = args.at("on").get<bool>();
        const bool changed = database_.transaction([&] { return windows_.switch_acm(window->window_id, on, "tool"); });
        return {{"acm", on ? "on" : "off"},
                {"changed", changed},
                {"window", {{"window_id", window->window_id}, {"name", window->name}}},
                {"note", on ? "AGORA is on for this conversation. Call check_in to see what was written meanwhile."
                            : "AGORA is off for this conversation: it is shown nothing others write, is not woken and cannot be "
                              "named in to_windows; what is written to it waits. Do not call check_in until the user wants it "
                              "on again (switch_acm with on true, or a prompt line \"acm on\")."}};
    }
    if (tool == "check_in") {
        // Off for this conversation: nothing of what others wrote, only that it is so.
        if (off_since) {
            return {{"acm", "off"},
                    {"off_since", *off_since},
                    {"window", window_view},
                    {"note", "AGORA is switched off for this conversation, so nothing is listed. Do not call check_in again "
                             "until the user wants it on: switch_acm with on true."}};
        }
        return check_in(session, args, window);
    }
    if (tool == "read_messages") {
        json page = messages_.read(session, args);
        // Reading by hand also counts as caught up, so check_in does not repeat it. Single
        // messages asked for by id say nothing about how far the reader is.
        if (page.contains("next_cursor")) {
            messages_.advance_cursor(session, page.at("conversation_id").get<std::string>(),
                                     page.at("next_cursor").get<std::int64_t>(), window);
        }
        return page;
    }
    if (tool == "forward_message") {
        return messages_.forward(session, args);
    }
    if (tool == "list_tasks") {
        return board_.list_tasks(session, args);
    }
    if (tool == "create_task") {
        return board_.create_task(session, args);
    }
    if (tool == "update_task") {
        return board_.update_task(session, args);
    }
    if (tool == "propose_conversation") {
        // The windows to bring in: their sessions become members, and the channel is theirs.
        const std::vector<Window> invited = target_windows(session, args);
        json draft = args;
        if (draft.is_object()) {
            draft.erase("to_windows");
        }
        if (!invited.empty()) {
            json members = draft.contains("member_session_ids") && draft.at("member_session_ids").is_array()
                               ? draft.at("member_session_ids")
                               : json::array();
            for (const auto& target : invited) {
                if (std::ranges::find(members, json(target.session_id)) == members.end()) {
                    members.push_back(target.session_id);
                }
            }
            draft["member_session_ids"] = std::move(members);
        }
        // The first message brings the invited windows in. A failed send must leave the task code free.
        return database_.transaction([&] {
            json proposal = conversations_.propose(session, draft);
            // Sessions open the channel of a task themselves, unless the operator wants to decide.
            if (text_setting(database_, "agent_channels").value_or("1") == "1" && proposal.at("status") == "pending") {
                proposal = conversations_.decide_proposal(proposal.at("proposal_id").get<std::string>(), true);
                const std::string conversation_id = proposal.at("conversation_id").get<std::string>();
                // The first message makes it the channel of the window that opened it and of the
                // windows it names: its traffic is put in front of those (see Delivery::pending).
                std::string note = std::format("Channel {} \"{}\" is open for this task. What concerns it is written here, not in the lobby.",
                                               proposal.at("task_code").get<std::string>(), proposal.at("title").get<std::string>());
                if (proposal.at("goal").is_string()) {
                    note += " Goal: " + proposal.at("goal").get<std::string>();
                }
                messages_.send(session,
                               {{"conversation_id", conversation_id},
                                {"body", note},
                                {"idempotency_key", "open-" + proposal.at("proposal_id").get<std::string>()}},
                               window, invited);
                proposal["opened"] = true;
                proposal["note"] = "The channel is open: write there with send_message and this conversation_id. Other "
                                   "windows join by being named in to_windows there, or by writing there.";
            }
            return proposal;
        });
    }
    if (tool == "send_message") {
        std::vector<Window> targets = target_windows(session, args);
        bool back = false;
        if (targets.empty() && args.is_object() && args.contains("conversation_id") && args.at("conversation_id").is_string()) {
            // A reply is for the window that asked: it does not go in front of everybody.
            targets = reply_windows(args, args.at("conversation_id").get<std::string>(), window);
            back = !targets.empty();
        }
        refuse_out_of_quota(args.contains("recipient_session_ids") ? optional_string_list(args, "recipient_session_ids")
                                                                    : std::vector<std::string>(),
                            targets);
        json sent = messages_.send(session, args, window, std::move(targets));
        if (back) {
            // Said, so that a sender that meant everybody can say so (to_windows: []).
            sent["addressed_to_asker"] = true;
        }
        // Said to everybody in the lobby: where it belongs when it is not for everybody.
        if (sent.at("to_windows").empty() && !sent.value("directed", false) && !sent.value("urgent", false) &&
            database_.query("SELECT 1 FROM conversations WHERE conversation_id = ? AND kind = 'lobby'",
                            sent.at("conversation_id").get<std::string>())
                .step()) {
            sent["lobby_note"] = "This went to every session of the project. Work on one task belongs in that task's "
                                 "channel (list_conversations shows them; propose_conversation opens one), and a report "
                                 "or question for one conversation goes to its window (to_windows).";
        }
        // Work on a task that is run in the lobby, window to window: its sender is told to
        // open the channel of that task, where sessions may open one.
        if (window && !sent.at("to_windows").empty() && text_setting(database_, "agent_channels").value_or("1") == "1" &&
            database_.query("SELECT 1 FROM conversations WHERE conversation_id = ? AND kind = 'lobby'",
                            sent.at("conversation_id").get<std::string>())
                .step()) {
            if (const std::int64_t count = conversations_.lobby_dispatches(window->window_id); count >= Conversations::kChannelAskAfter) {
                sent["channel_note"] =
                    std::format("That is {} messages from this conversation to windows in the lobby within {} hours: one "
                                "task's traffic. If check_in shows a channel for that task, write there. If not, open it "
                                "once with propose_conversation (task_code, title, goal, and to_windows: the windows you "
                                "work with); it opens at once and returns a conversation_id. Write there from then on, and "
                                "give workers that conversation_id for their reports.",
                                count, Conversations::kChannelSpanSeconds / 3600);
            }
        }
        return sent;
    }
    if (tool == "get_inbox") {
        return messages_.inbox(session, args);
    }
    if (tool == "acknowledge_message") {
        return messages_.acknowledge(session, args, window);
    }
    if (tool == "report_progress") {
        return progress_.report_progress(session, args);
    }
    if (tool == "publish_artifact") {
        return progress_.publish_artifact(session, args);
    }
    return progress_.get_artifact(session, args);
}

json ControlService::enroll(std::string_view token, const json& args) {
    const std::lock_guard lock(mutex_);
    json session = identity_.enroll(token, args);
    if (session.at("status") == "active" && open_mode(database_)) {
        conversations_.join_lobby(identity_.authenticate(token));
    }
    return session;
}

json ControlService::hook(std::string_view token, const json& args) {
    const std::lock_guard lock(mutex_);
    return delivery_.hook(identity_.authenticate(token), args);
}

json ControlService::bot_requests_view() {
    // The console asks for this view again with everything that happens. What is over is looked at
    // one at a time (admin "bot_request"): of it only the beginning goes along.
    constexpr std::size_t kBytes = 400;
    json requests = bots_.admin_list();
    for (json& request : requests) {
        if (request.at("finished_at").is_null() && request.at("withdrawn_at").is_null()) {
            continue;
        }
        for (const char* field : {"text", "result", "progress"}) {
            if (const json& value = request.at(field); value.is_string() && value.get_ref<const std::string&>().size() > kBytes) {
                request[field] = overview_text(value, kBytes, " …");
                request["cut"] = true;
            }
        }
    }
    return requests;
}

json ControlService::owed_results() {
    json owed = json::array();
    for (const auto& entry : identity_.list_sessions()) {
        if (entry.value("status", std::string()) != "active" || !entry.value("result_required", false)) {
            continue;
        }
        const std::string session_id = entry.at("session_id").get<std::string>();
        // Newest first. Without a window: what names a window is that window's.
        std::vector<std::string> ids = windows_.waiting_ids(session_id, "", kOwedCounted + 1);
        if (ids.empty()) {
            continue;
        }
        const bool more = static_cast<std::int64_t>(ids.size()) > kOwedCounted;
        if (more) {
            ids.pop_back();
        }
        const std::size_t count = ids.size();
        // The ones that wait longest say most about what is stuck.
        const std::vector<std::string> oldest(ids.end() - static_cast<std::ptrdiff_t>(std::min(count, kOwedShown)), ids.end());
        json requests = messages_.owed_by(session_id, oldest);
        if (requests.empty()) {
            continue;
        }
        owed.push_back({{"session_id", session_id},
                        {"count", count},
                        {"more", more},
                        {"oldest_at", requests.front().at("sent_at")},
                        {"requests", std::move(requests)}});
    }
    return owed;
}

json ControlService::admin(std::string_view operation, std::string_view target_id, const json& args) {
    auto scan = operation == "running" ? std::optional(scan_processes()) : std::nullopt;
    const std::lock_guard lock(mutex_);
    if (operation == "bootstrap") {
        // One consistent view plus the event watermark the console resumes from.
        return {{"projects", conversations_.list_projects()},
                {"agents", identity_.list_agents()},
                // Avatars the operator replaced: {slot: version}. Others are the built-in ones.
                {"avatars", custom_avatars()},
                {"conversations", conversations_.list_all()},
                {"sessions", identity_.list_sessions()},
                {"proposals", conversations_.list_proposals()},
                {"settings", settings_view()},
                // What each agent is usually used for, and who stands in for it: a reference for the sessions.
                {"roles", roles_.view()},
                {"bot_requests", bot_requests_view()},
                {"wake_hooks", wake_.list()},
                // Sessions that owe results, and what they were asked and have not delivered.
                {"owed_results", owed_results()},
                {"client_hooks", delivery_.list()},
                // Clients the gateway can start for an urgent message while they are idle.
                {"dispatch_clients", delivery_.command_clients()},
                // Clients that have used up their quota, and until when (their vendor's word).
                {"client_limits", delivery_.limits()},
                {"remote_access", remote_view()},
                // What a current bridge offers; a session reporting another number runs an older bridge.
                // The tools a bridge lists: the ones answered here, and the gateway tools carried
                // out on this computer (five Colab tools and two Thunder tools).
                {"tool_count", agent_tools().size() + 12},
                {"tool_contract", kToolContract},
                {"event_watermark", events_.watermark()},
                {"schema_version", database_.schema_version()}};
    }
    if (operation == "create_project") {
        return conversations_.create_project(args);
    }
    if (operation == "create_agent") {
        return identity_.create_agent(args);
    }
    if (operation == "sender_messages") {
        return messages_.by_sender(target_id, args);
    }
    if (operation == "update_agent") {
        return identity_.update_agent(target_id, args);
    }
    if (operation == "remove_agent") {
        return identity_.remove_agent(target_id);
    }
    if (operation == "roles") {
        return roles_.view();
    }
    if (operation == "running") {
        return running_view(*scan);
    }
    if (operation == "set_pool") {
        return change_pool(args, "operator", false);
    }
    if (operation == "restore_pools") {
        database_.transaction([&] { pools_.restore("operator"); });
        load_at_ = {};
        return load_view();
    }
    if (operation == "set_roles") {
        return roles_.update(args);
    }
    // Tidy up now, whatever the time; the setting decides what goes.
    if (operation == "tidy_now") {
        // One batch now; the timer takes the rest a batch at a time.
        tidy_more_ = tidy_.run(true).value("more", false);
        return tidy_.view();
    }
    if (operation == "restore_roles") {
        return roles_.restore();
    }
    // The register of avatars the operator put in place of the built-in ones. The
    // pictures themselves are files beside the store; the server keeps those.
    if (operation == "set_avatar" || operation == "remove_avatar" || operation == "avatar") {
        const std::string slot(target_id);
        const bool plain = !slot.empty() && slot.size() <= 32 && std::ranges::all_of(slot, [](unsigned char c) {
            return (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_';
        });
        if (!plain) {
            fail("INVALID_ARGUMENT", "an avatar is named by lowercase letters, digits, - and _");
        }
        const std::string key = "avatar." + slot;
        if (operation == "set_avatar") {
            const auto kind = require_string(args, "kind", 8);
            if (kind != "png" && kind != "jpg" && kind != "gif" && kind != "webp") {
                fail("INVALID_ARGUMENT", "an avatar is a PNG, JPEG, GIF or WebP picture");
            }
            // The time it was put in place is its version: a new picture gets a new address.
            store_text_setting(database_, key, kind + ":" + to_rfc3339(clock_()));
            events_.append("settings.changed", {}, "avatar", {{"slot", slot}, {"custom", true}});
        } else if (operation == "remove_avatar") {
            if (text_setting(database_, key)) {
                erase_setting(database_, key);
                events_.append("settings.changed", {}, "avatar", {{"slot", slot}, {"custom", false}});
            }
        }
        const auto stored = text_setting(database_, key);
        if (!stored) {
            return json{{"slot", slot}, {"custom", false}};
        }
        const auto colon = stored->find(':');
        return json{{"slot", slot}, {"custom", true}, {"kind", stored->substr(0, colon)}, {"version", stored->substr(colon + 1)}};
    }
    if (operation == "create_pairing") {
        return identity_.create_pairing(args);
    }
    if (operation == "list_sessions") {
        return {{"sessions", identity_.list_sessions()}};
    }
    if (operation == "approve_pairing") {
        return identity_.approve_pairing(target_id);
    }
    if (operation == "revoke_session") {
        json session = identity_.revoke_session(target_id);
        // A withdrawn credential also leaves the lobby and its direct conversations.
        conversations_.apply_link(target_id, false);
        return session;
    }
    if (operation == "set_settings") {
        // Any subset of the settings may be given; what is absent stays as it is.
        if (!args.is_object() || args.empty()) {
            fail("INVALID_ARGUMENT", "give open_mode, the message limits and/or grok_bot_id to change");
        }
        // Which Grok Bot the console's "prefill" links open; empty means the primary bot.
        std::optional<std::string> grok_bot_id;
        if (args.contains("grok_bot_id")) {
            if (!args.at("grok_bot_id").is_string()) {
                fail("INVALID_ARGUMENT", "grok_bot_id must be text");
            }
            grok_bot_id = args.at("grok_bot_id").get<std::string>();
            const bool plain = std::ranges::all_of(*grok_bot_id, [](unsigned char c) {
                return std::isalnum(c) != 0 || c == '-' || c == '_';
            });
            if (grok_bot_id->size() > 128 || !plain) {
                fail("INVALID_ARGUMENT", "grok_bot_id is the id at the end of the bot's share link: letters, digits, - and _");
            }
        }
        if (args.contains("open_mode") && !args.at("open_mode").is_boolean()) {
            fail("INVALID_ARGUMENT", "open_mode must be true or false");
        }
        // Which applications work goes to first: a list of them, the preferred first; [] says nothing.
        std::optional<json> agent_order;
        if (args.contains("agent_order")) {
            const json& wanted = args.at("agent_order");
            const bool fine = wanted.is_array() && std::ranges::all_of(wanted, [&](const json& app) {
                return app.is_string() && AccountPools::known_app(app.get<std::string>()) && std::ranges::count(wanted, app) == 1;
            });
            if (!fine) {
                fail("INVALID_ARGUMENT", "agent_order must be a list of applications, each once: claude, codex, antigravity, grok-build");
            }
            agent_order = wanted;
        }
        if (args.contains("alerts_enabled") && !args.at("alerts_enabled").is_boolean()) {
            fail("INVALID_ARGUMENT", "alerts_enabled must be true or false");
        }
        if (args.contains("colab_sessions") && !args.at("colab_sessions").is_boolean()) {
            fail("INVALID_ARGUMENT", "colab_sessions must be true or false");
        }
        if (args.contains("thunder_sessions") && !args.at("thunder_sessions").is_boolean()) {
            fail("INVALID_ARGUMENT", "thunder_sessions must be true or false");
        }
        if (args.contains("hpc_sessions") && !args.at("hpc_sessions").is_boolean()) {
            fail("INVALID_ARGUMENT", "hpc_sessions must be true or false");
        }
        for (const char* field : {"autostart_colab", "autostart_cockpit", "quiet_lobby", "agent_channels"}) {
            if (args.contains(field) && !args.at(field).is_boolean()) {
                fail("INVALID_ARGUMENT", std::format("{} must be true or false", field));
            }
        }
        // The operator's standing rules for every session; empty removes them.
        // A text that may be given empty, which takes the setting away again.
        const auto text_or_empty = [&](const char* field, std::size_t limit) -> std::optional<std::string> {
            if (!args.contains(field)) {
                return std::nullopt;
            }
            if (!args.at(field).is_string() || args.at(field).get<std::string>().size() > limit) {
                fail("INVALID_ARGUMENT", std::format("{} must be a text of at most {} bytes", field, limit));
            }
            return args.at(field).get<std::string>();
        };
        const auto shared_rules = text_or_empty("shared_rules", 7200);
        if (args.contains("agent_compact") && !args.at("agent_compact").is_boolean()) {
            fail("INVALID_ARGUMENT", "agent_compact must be true or false");
        }
        if (args.contains("avatars_enabled") && !args.at("avatars_enabled").is_boolean()) {
            fail("INVALID_ARGUMENT", "avatars_enabled must be true or false");
        }
        // How the operator is called in the console; empty puts the default back.
        const auto operator_name = text_or_empty("operator_name", 40);
        MessageLimits limits = message_limits(database_);
        const MessageLimits before = limits;
        limits.per_minute = optional_integer(args, "message_rate_per_minute", limits.per_minute, 0, 100000);
        limits.per_hour = optional_integer(args, "message_rate_per_hour", limits.per_hour, 0, 1000000);
        limits.duplicate_window_seconds =
            optional_integer(args, "duplicate_window_seconds", limits.duplicate_window_seconds, 0, 86400);
        limits.urgent_per_hour = optional_integer(args, "urgent_per_hour", limits.urgent_per_hour, 0, 100000);
        // How many command-line tasks may run at once, in all and per account; 0 is no limit.
        const auto parallel_total = optional_integer(args, "parallel_limit_total", 0, 1000);
        const auto parallel_per_pool = optional_integer(args, "parallel_limit_per_pool", 0, 1000);
        // How much of every account's quota is kept: percent of a quota window, amount of a prepaid balance; 0 keeps nothing.
        const auto reserve_percent = optional_integer(args, "quota_reserve_percent", 0, AccountPools::kMaxReservePercent);
        // After how many days messages go to the archive and quiet conversations are put away; 0 is never.
        const auto tidy_days = optional_integer(args, "tidy_days", 0, Tidy::kMostDays);
        std::optional<double> reserve_amount;
        if (args.contains("quota_reserve_amount")) {
            const json& amount = args.at("quota_reserve_amount");
            if (!amount.is_number() || !(amount.get<double>() >= 0.0) || amount.get<double>() > AccountPools::kMaxReserveAmount) {
                fail("INVALID_ARGUMENT", "quota_reserve_amount must be an amount of 0 or more");
            }
            reserve_amount = AccountPools::amount_of(amount.get<double>());
        }
        database_.transaction([&] {
            if (reserve_percent || reserve_amount) {
                if (reserve_percent) {
                    store_text_setting(database_, "quota_reserve_percent", std::to_string(*reserve_percent));
                }
                if (reserve_amount) {
                    store_text_setting(database_, "quota_reserve_amount", std::format("{:.2f}", *reserve_amount));
                }
                load_at_ = {};
                events_.append("settings.changed", {}, "quota_reserve",
                               {{"quota_reserve_percent", reserve_percent ? json(*reserve_percent) : json(nullptr)},
                                {"quota_reserve_amount", reserve_amount ? json(*reserve_amount) : json(nullptr)}});
            }
            if (parallel_total || parallel_per_pool) {
                if (parallel_total) {
                    store_text_setting(database_, "parallel_limit_total", std::to_string(*parallel_total));
                }
                if (parallel_per_pool) {
                    store_text_setting(database_, "parallel_limit_per_pool", std::to_string(*parallel_per_pool));
                }
                load_at_ = {};
                events_.append("settings.changed", {}, "parallel_limits",
                               {{"parallel_limit_total", parallel_total ? json(*parallel_total) : json(nullptr)},
                                {"parallel_limit_per_pool", parallel_per_pool ? json(*parallel_per_pool) : json(nullptr)}});
            }
            // Whether the sessions that dispatch work may tune single accounts (limit, rest, label).
            if (args.contains("parallel_agents_adjust")) {
                store_text_setting(database_, "parallel_agents_adjust", args.at("parallel_agents_adjust").get<bool>() ? "1" : "0");
                load_at_ = {};
                events_.append("settings.changed", {}, "parallel_limits", {{"parallel_agents_adjust", args.at("parallel_agents_adjust")}});
            }
            if (args.contains("open_mode") && open_mode(database_) != args.at("open_mode").get<bool>()) {
                set_open_mode(database_, args.at("open_mode").get<bool>());
                events_.append("settings.changed", {}, "open_mode", {{"open_mode", args.at("open_mode")}});
            }
            if (agent_order) {
                agent_order->empty() ? erase_setting(database_, "agent_order") : store_text_setting(database_, "agent_order", agent_order->dump());
                load_at_ = {};
                events_.append("settings.changed", {}, "agent_order", {{"agent_order", *agent_order}});
            }
            if (grok_bot_id) {
                grok_bot_id->empty() ? erase_setting(database_, "grok_bot_id")
                                     : store_text_setting(database_, "grok_bot_id", *grok_bot_id);
            }
            // Whether a program beside the service is started with it, where it is installed.
            for (const char* field : {"autostart_colab", "autostart_cockpit", "quiet_lobby", "agent_channels"}) {
                if (args.contains(field)) {
                    store_text_setting(database_, field, args.at(field).get<bool>() ? "1" : "0");
                    events_.append("settings.changed", {}, "autostart", {{field, args.at(field)}});
                }
            }
            // Whether sessions may operate Colab on this computer (colab_* tools).
            if (args.contains("colab_sessions")) {
                store_text_setting(database_, "colab_sessions", args.at("colab_sessions").get<bool>() ? "1" : "0");
                load_at_ = {};
                events_.append("settings.changed", {}, "colab", {{"colab_sessions", args.at("colab_sessions")}});
            }
            if (args.contains("thunder_sessions")) {
                store_text_setting(database_, "thunder_sessions", args.at("thunder_sessions").get<bool>() ? "1" : "0");
                load_at_ = {};
                events_.append("settings.changed", {}, "thunder", {{"thunder_sessions", args.at("thunder_sessions")}});
            }
            if (args.contains("hpc_sessions")) {
                store_text_setting(database_, "hpc_sessions", args.at("hpc_sessions").get<bool>() ? "1" : "0");
                load_at_ = {};
                events_.append("settings.changed", {}, "hpc", {{"hpc_sessions", args.at("hpc_sessions")}});
            }
            if (args.contains("alerts_enabled")) {
                store_text_setting(database_, "alerts_enabled", args.at("alerts_enabled").get<bool>() ? "1" : "0");
            }
            if (args.contains("agent_compact")) {
                store_text_setting(database_, "agent_compact", args.at("agent_compact").get<bool>() ? "1" : "0");
            }
            if (args.contains("avatars_enabled")) {
                store_text_setting(database_, "avatars_enabled", args.at("avatars_enabled").get<bool>() ? "1" : "0");
            }
            if (tidy_days && *tidy_days != tidy_.days()) {
                tidy_.set_days(*tidy_days);
            }
            if (operator_name) {
                operator_name->empty() ? erase_setting(database_, "operator_name")
                                       : store_text_setting(database_, "operator_name", *operator_name);
            }
            if (shared_rules && *shared_rules != text_setting(database_, "shared_rules").value_or("")) {
                shared_rules->empty() ? erase_setting(database_, "shared_rules")
                                      : store_text_setting(database_, "shared_rules", *shared_rules);
                // The time of the change is the version: windows are told the rules again.
                store_text_setting(database_, "shared_rules_at", to_rfc3339(clock_()));
                // The event says that they changed, not what they say.
                events_.append("settings.changed", {}, "shared_rules", {{"bytes", shared_rules->size()}});
            }
            if (limits.per_minute != before.per_minute || limits.per_hour != before.per_hour ||
                limits.duplicate_window_seconds != before.duplicate_window_seconds ||
                limits.urgent_per_hour != before.urgent_per_hour) {
                set_message_limits(database_, limits);
                events_.append("settings.changed", {}, "message_limits",
                               {{"message_rate_per_minute", limits.per_minute},
                                {"message_rate_per_hour", limits.per_hour},
                                {"duplicate_window_seconds", limits.duplicate_window_seconds},
                                {"urgent_per_hour", limits.urgent_per_hour}});
            }
        });
        return settings_view();
    }
    if (operation == "set_remote_access") {
        // {enabled?, authtoken?, domain?}: the tunnel credential is write-only.
        if (!args.is_object() || args.empty()) {
            fail("INVALID_ARGUMENT", "give enabled, authtoken and/or domain");
        }
        if (args.contains("enabled") && !args.at("enabled").is_boolean()) {
            fail("INVALID_ARGUMENT", "enabled must be true or false");
        }
        const auto authtoken = optional_string(args, "authtoken", 256);
        if (authtoken) {
            // Refused here rather than a minute later by ngrok, whose answer does not say what
            // was pasted. A token holds letters, digits and "_" only.
            const std::string& token = *authtoken;
            if (token.find_first_not_of("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_") != std::string::npos) {
                fail("INVALID_ARGUMENT",
                     "this is not an ngrok authtoken: a token holds letters, digits and \"_\" only. Paste the token "
                     "alone, without a command around it, quotes or spaces",
                     {{"reason", "characters"}});
            }
            // The id of a resource in the ngrok dashboard: a short prefix, "_" and 27 characters.
            // The dashboard's list of authtokens shows and copies such an id (cr_...), not the token.
            const auto bar = token.find('_');
            const bool id_shaped =
                bar != std::string::npos && bar >= 2 && bar <= 8 && token.size() == bar + 28 &&
                std::all_of(token.begin(), token.begin() + static_cast<std::ptrdiff_t>(bar), [](char c) { return c >= 'a' && c <= 'z'; }) &&
                token.find('_', bar + 1) == std::string::npos;
            if (id_shaped) {
                const std::string prefix = token.substr(0, bar);
                if (prefix == "cr") {
                    fail("INVALID_ARGUMENT",
                         "this is the id of an ngrok credential (cr_...), not the authtoken itself. The list under "
                         "Credentials > Authtokens shows and copies ids only: copy the token from Getting Started > "
                         "Your Authtoken, or add an authtoken and copy what is shown once when it is created",
                         {{"reason", "credential_id"}});
                }
                if (prefix == "ak") {
                    fail("INVALID_ARGUMENT",
                         "this is the id of an ngrok API key (ak_...), not an authtoken. Copy the token from Getting "
                         "Started > Your Authtoken",
                         {{"reason", "api_key_id"}});
                }
                fail("INVALID_ARGUMENT",
                     "this is the id of an ngrok resource, not an authtoken. Copy the token from Getting Started > "
                     "Your Authtoken",
                     {{"reason", "resource_id"}});
            }
        }
        const bool has_domain = args.contains("domain");
        const auto domain = has_domain && args.at("domain").is_string() && args.at("domain").get<std::string>().empty()
                                ? std::optional<std::string>()
                                : optional_string(args, "domain", 253);
        if (domain && domain->find_first_of(" /\\:@") != std::string::npos) {
            fail("INVALID_ARGUMENT", "domain is a host name such as name.ngrok.app, without scheme or path");
        }
        database_.transaction([&] {
            if (authtoken) {
                store_text_setting(database_, "remote_authtoken", *authtoken);
            }
            if (has_domain) {
                if (domain) {
                    store_text_setting(database_, "remote_domain", *domain);
                } else {
                    erase_setting(database_, "remote_domain");
                }
            }
            if (args.contains("enabled")) {
                const bool enabled = args.at("enabled").get<bool>();
                if (enabled && !text_setting(database_, "remote_authtoken")) {
                    fail("INVALID_ARGUMENT", "an ngrok authtoken is required before remote access can be switched on");
                }
                // The tunnel component is optional and is installed only when the operator asks for it.
                if (enabled && text_setting(database_, "remote_component").value_or("missing") != "installed") {
                    fail("INVALID_ARGUMENT", "the ngrok component is not installed; install it first");
                }
                store_text_setting(database_, "remote_enabled", enabled ? "1" : "0");
            }
            // The event says that the setting changed, never the credential or the address.
            events_.append("remote.changed", {}, "remote_access",
                           {{"enabled", text_setting(database_, "remote_enabled").value_or("0") == "1"}});
        });
        return remote_view();
    }
    if (operation == "request_remote_install") {
        // The operator asks for the optional tunnel component; the gateway downloads and installs it.
        if (text_setting(database_, "remote_component").value_or("missing") != "installed") {
            store_text_setting(database_, "remote_install_requested", "1");
            store_text_setting(database_, "remote_component", "installing");
            erase_setting(database_, "remote_component_detail");
            database_.transaction([&] {
                events_.append("remote.changed", {}, "remote_access", {{"component", "installing"}});
            });
        }
        return remote_view();
    }
    if (operation == "remote_config") {
        // For the gateway, which opens the tunnel: the one place the credential is read back.
        return {{"enabled", text_setting(database_, "remote_enabled").value_or("0") == "1"},
                {"install_requested", text_setting(database_, "remote_install_requested").value_or("0") == "1"},
                {"authtoken", text_setting(database_, "remote_authtoken").value_or("")},
                {"domain", text_setting(database_, "remote_domain").value_or("")},
                {"default_domain", remote_default_domain()}};
    }
    if (operation == "remote_report") {
        const auto state = require_string(args, "state", 16);
        if (state != "stopped" && state != "starting" && state != "online" && state != "error") {
            fail("INVALID_ARGUMENT", "state must be stopped, starting, online or error");
        }
        const auto url = optional_string(args, "public_url", 512);
        const auto detail = optional_string(args, "detail", 500);
        // Whether the optional component is there: missing, installing, installed or failed.
        const auto component = optional_string(args, "component", 16);
        const auto component_detail = optional_string(args, "component_detail", 500);
        // Online at the address ngrok assigned, because the account may not use the name asked for.
        const bool domain_fallback = optional_bool(args, "domain_fallback", false);
        if (component && *component != "missing" && *component != "installing" && *component != "installed" &&
            *component != "failed") {
            fail("INVALID_ARGUMENT", "component must be missing, installing, installed or failed");
        }
        database_.transaction([&] {
            bool changed = text_setting(database_, "remote_state") != std::optional<std::string>(state) ||
                           text_setting(database_, "remote_url") != url;
            if (component) {
                changed = changed || text_setting(database_, "remote_component") != component;
                store_text_setting(database_, "remote_component", *component);
                component_detail ? store_text_setting(database_, "remote_component_detail", *component_detail)
                                 : erase_setting(database_, "remote_component_detail");
                if (*component != "installing") {
                    // The request was carried out, one way or the other.
                    erase_setting(database_, "remote_install_requested");
                }
            }
            store_text_setting(database_, "remote_state", state);
            url ? store_text_setting(database_, "remote_url", *url) : erase_setting(database_, "remote_url");
            detail ? store_text_setting(database_, "remote_detail", *detail) : erase_setting(database_, "remote_detail");
            domain_fallback ? store_text_setting(database_, "remote_domain_fallback", "1")
                            : erase_setting(database_, "remote_domain_fallback");
            if (changed) {
                events_.append("remote.changed", {}, "remote_access", {{"state", state}});
            }
        });
        return remote_view();
    }
    if (operation == "set_wake_hook") {
        return wake_.set(target_id, args);
    }
    if (operation == "remove_wake_hook") {
        return wake_.remove(target_id);
    }
    if (operation == "test_wake_hook") {
        return wake_.request_test(target_id);
    }
    if (operation == "wake_claim") {
        return wake_.claim();
    }
    if (operation == "wake_report") {
        return wake_.report(args);
    }
    if (operation == "rename_window") {
        // The same address switches the service off or on for that conversation.
        if (args.is_object() && args.contains("acm")) {
            return windows_.admin_switch(target_id, args);
        }
        return windows_.admin_rename(target_id, args);
    }
    if (operation == "import_windows") {
        return windows_.import(args);
    }
    if (operation == "windows_wanting_model") {
        return windows_.wanting_model();
    }
    if (operation == "label_models") {
        return windows_.label_models(args);
    }
    if (operation == "compactions") {
        conversations_.get(target_id);
        return json{{"compactions", conversations_.compactions(target_id)}};
    }
    if (operation == "place") {
        // The register of working places for the console and the gateway's own rounds.
        if (target_id == "add") {
            return places_.add(nullptr, nullptr, args);
        }
        if (target_id == "change") {
            return places_.change(nullptr, nullptr, args);
        }
        if (target_id == "get") {
            return places_.get(args);
        }
        if (target_id == "list") {
            return places_.list(nullptr, nullptr, args);
        }
        if (target_id == "vouch") {
            return places_.vouch(args);
        }
        if (target_id == "relied_on") {
            return places_.relied_on(args);
        }
        // Which window a hook's conversation, or a program's window id, stands for: whoever made a
        // folder is told about it. Empty when no window is known for it.
        if (target_id == "window") {
            const auto session = optional_string(args, "client_session", 256);
            const auto owner = optional_string(args, "session_id", 80);
            const auto name = optional_string(args, "name", 120);
            const auto window = optional_string(args, "window_id", 64);
            Statement row = database_.query(
                "SELECT window_id, session_id, name, seen_at FROM windows WHERE (?1 <> '' AND client_session = ?1) OR (?2 <> '' AND window_id = ?2) "
                "OR (?4 <> '' AND (?3 = '' OR session_id = ?3) AND name = ?4) "
                "ORDER BY seen_at DESC LIMIT 1",
                session.value_or(""), window.value_or(""), owner.value_or(""), name.value_or(""));
            if (!row.step()) {
                return json::object();
            }
            return {{"window_id", row.text(0)}, {"session_id", row.text(1)}, {"window", row.text(2)}, {"seen_at", row.text(3)}};
        }
        // What the operator set for the register: which rules refuse, where work goes, what else is
        // protected. Null while nothing was set; the gateway knows the defaults (place-policy.mjs).
        if (target_id == "policy") {
            if (args.is_object() && args.contains("policy")) {
                const json& policy = args.at("policy");
                if (!policy.is_object() || policy.dump().size() > kPlacePolicyBytes) {
                    fail("INVALID_ARGUMENT", std::format("the policy must be an object of at most {} bytes", kPlacePolicyBytes));
                }
                database_.transaction([&] {
                    policy.empty() ? erase_setting(database_, "place_policy") : store_text_setting(database_, "place_policy", policy.dump());
                    events_.append("settings.changed", {}, "place_policy", {{"bytes", policy.dump().size()}});
                });
            }
            const auto stored = text_setting(database_, "place_policy");
            return {{"policy", stored ? json::parse(*stored, nullptr, false) : json(nullptr)}};
        }
        fail("INVALID_ARGUMENT", "unknown place operation");
    }
    if (operation == "stats") {
        return stats(optional_integer(args, "days", 7, 1, 90));
    }
    if (operation == "digests") {
        conversations_.get(target_id);
        return json{{"digests", conversations_.digests(target_id)}};
    }
    if (operation == "use_digest") {
        if (!args.is_object() || !args.contains("digest_id") || !args.at("digest_id").is_number_integer()) {
            fail("INVALID_ARGUMENT", "digest_id is required");
        }
        return conversations_.use_digest(target_id, args.at("digest_id").get<std::int64_t>());
    }
    if (operation == "compact_conversation") {
        json with_target = args.is_object() ? args : json::object();
        with_target["conversation_id"] = target_id;
        return compact(nullptr, with_target, "the operator");
    }
    if (operation == "delivery_claim") {
        json claimed = delivery_.claim(args, accounts_off());
        // A conversation under another account is started with its application pointed at that account's folder.
        for (auto& job : claimed.at("jobs")) {
            if (job.at("account").is_string()) {
                const auto record = pools_.find(job.at("client").get<std::string>(), job.at("account").get<std::string>());
                job["home"] = record && !record->home.empty() ? json(record->home) : json(nullptr);
            }
        }
        return claimed;
    }
    if (operation == "colab_state") {
        return colab_state(args);
    }
    if (operation == "thunder_state") {
        return thunder_state(args);
    }
    if (operation == "link_accounts") {
        json state = database_.transaction([&] { return pools_.link(args); });
        // An account the tool reads as empty is out of quota until its window starts anew, like
        // one whose client said so; one the tool reads as filled again is not. What a client
        // itself said stays as it is, until the tool reads quota left after the client said it.
        const std::string now = to_rfc3339(clock_());
        const std::string source = args.value("source", std::string());
        const json marks = delivery_.limits();
        for (const auto& [app, pool, known] : pools_.linked_all()) {
            const std::string key = Delivery::limit_key(app, pool);
            const bool empty = known.left && *known.left <= 0 && known.resets_at > now;
            const bool marked = marks.contains(key);
            const bool ours = marked && marks.at(key).value("source", std::string()) == source;
            if (empty && (!marked || (ours && marks.at(key).value("until", std::string()) != known.resets_at))) {
                delivery_.set_limit({{"client", app},
                                     {"pool", pool},
                                     {"until", known.resets_at},
                                     {"detail", "read by the multi-account tool: no quota left"},
                                     {"source", source}});
            } else if (ours && known.problem.empty() && known.left && *known.left > 0) {
                // A failed reading says nothing about whether the quota has returned.
                delivery_.set_limit({{"client", app}, {"pool", pool}});
            }
        }
        // An account the tool no longer speaks of keeps no mark of the tool's.
        for (const auto& [key, mark] : marks.items()) {
            const std::size_t slash = key.find('/');
            const std::string app = key.substr(0, slash);
            const std::string pool = slash == std::string::npos ? std::string("default") : key.substr(slash + 1);
            if (mark.value("source", std::string()) == source && !pools_.linked(app, pool)) {
                delivery_.set_limit({{"client", app}, {"pool", pool}});
            } else if (mark.value("source", std::string()) != source &&
                       overtaken(app, pool, mark.value("seen_at", mark.value("noted_at", std::string())))) {
                // A client's word that the tool has since read quota left against.
                delivery_.set_limit({{"client", app}, {"pool", pool}});
            }
        }
        load_at_ = {};
        return state;
    }
    if (operation == "delivery_report") {
        return delivery_.report(args);
    }
    if (operation == "delivery_ended") {
        return delivery_.turn_ended(args);
    }
    if (operation == "delivery_limit") {
        // The load tells which account is out: it is read anew.
        load_at_ = {};
        // A client's word older than the tool's reading of quota left is not news any more.
        const std::string said_at = args.contains("at") && args.at("at").is_string() ? args.at("at").get<std::string>() : std::string();
        if (args.contains("until") && !said_at.empty() &&
            overtaken(args.value("client", std::string()), args.value("pool", std::string("default")), said_at)) {
            return json{{"client_limits", delivery_.limits()}, {"overtaken", true}};
        }
        return json{{"client_limits", delivery_.set_limit(args)}};
    }
    if (operation == "bot_request") {
        return bots_.admin_one(target_id);
    }
    if (operation == "approve_bot_request" || operation == "reject_bot_request") {
        return bots_.decide(target_id, operation == "approve_bot_request");
    }
    if (operation == "withdraw_bot_request") {
        const auto reason = args.is_object() && args.contains("reason") && !args.at("reason").is_null()
                                ? require_string(args, "reason", 2000)
                                : std::string();
        return bots_.operator_withdraw(target_id, reason);
    }
    if (operation == "set_session") {
        // {linked?, rate_exempt?, urgent_dispatch?, result_required?}: at least one, each true or false.
        const bool has_linked = args.is_object() && args.contains("linked");
        const bool has_exempt = args.is_object() && args.contains("rate_exempt");
        const bool has_dispatch = args.is_object() && args.contains("urgent_dispatch");
        const bool has_owes = args.is_object() && args.contains("result_required");
        if ((!has_linked && !has_exempt && !has_dispatch && !has_owes) || (has_linked && !args.at("linked").is_boolean())) {
            fail("INVALID_ARGUMENT", "linked must be true or false");
        }
        if (has_owes && !args.at("result_required").is_boolean()) {
            fail("INVALID_ARGUMENT", "result_required must be true or false");
        }
        if (has_exempt && !args.at("rate_exempt").is_boolean()) {
            fail("INVALID_ARGUMENT", "rate_exempt must be true or false");
        }
        if (has_dispatch && !args.at("urgent_dispatch").is_boolean()) {
            fail("INVALID_ARGUMENT", "urgent_dispatch must be true or false");
        }
        json session;
        if (has_exempt) {
            session = identity_.set_rate_exempt(target_id, args.at("rate_exempt").get<bool>());
        }
        if (has_dispatch) {
            session = identity_.set_urgent_dispatch(target_id, args.at("urgent_dispatch").get<bool>());
        }
        if (has_owes) {
            session = identity_.set_result_required(target_id, args.at("result_required").get<bool>());
        }
        if (has_linked) {
            const bool linked = args.at("linked").get<bool>();
            session = identity_.set_linked(target_id, linked);
            conversations_.apply_link(target_id, linked);
        }
        return session;
    }
    if (operation == "create_conversation") {
        return conversations_.create_conversation(args);
    }
    if (operation == "get_conversation") {
        return conversations_.get(target_id);
    }
    if (operation == "update_conversation") {
        return conversations_.update(target_id, args);
    }
    if (operation == "clear_conversation") {
        return conversations_.clear_messages(target_id, args);
    }
    if (operation == "delete_conversation") {
        return conversations_.remove(target_id);
    }
    if (operation == "set_members") {
        return conversations_.set_members(target_id, args);
    }
    if (operation == "read_messages") {
        return messages_.read_all(target_id, args);
    }
    if (operation == "send_message") {
        json with_target = args.is_object() ? args : json::object();
        with_target["conversation_id"] = target_id;
        // The operator may name windows like any sender; they are looked up in the conversation's project.
        std::vector<Window> targets;
        if (const auto handles = optional_string_list(with_target, "to_windows"); !handles.empty()) {
            targets = windows_.lookup(conversations_.get(target_id).at("project_id").get<std::string>(), handles);
        }
        refuse_out_of_quota(with_target.contains("recipient_session_ids")
                                ? optional_string_list(with_target, "recipient_session_ids")
                                : std::vector<std::string>(),
                            targets);
        return messages_.send_as_operator(with_target, std::move(targets));
    }
    if (operation == "set_goal") {
        return conversations_.set_goal(target_id, args);
    }
    if (operation == "list_tasks") {
        return {{"tasks", board_.tasks(target_id, true)}};
    }
    if (operation == "create_task") {
        return board_.admin_create_task(target_id, args);
    }
    if (operation == "update_task") {
        return board_.admin_update_task(target_id, args);
    }
    if (operation == "approve_proposal" || operation == "reject_proposal") {
        return conversations_.decide_proposal(target_id, operation == "approve_proposal");
    }
    if (operation == "list_artifacts") {
        return {{"artifacts", progress_.list_artifacts(target_id)}};
    }
    fail("UNKNOWN_OPERATION", std::format("operator operation {} is not available", operation));
}

std::vector<Window> ControlService::reply_windows(const json& args, std::string_view conversation_id,
                                                  const Window* window) {
    if (!args.is_object() || args.contains("to_windows") || args.contains("recipient_session_ids") ||
        (args.contains("urgent") && args.at("urgent") == json(true))) {
        return {};
    }
    std::vector<std::string> refs;
    if (args.contains("reply_to_message_id") && args.at("reply_to_message_id").is_string()) {
        refs.push_back(args.at("reply_to_message_id").get<std::string>());
    }
    if (args.contains("answers")) {
        const json& answers = args.at("answers");
        const auto one = [&](const json& value) {
            if (value.is_string()) {
                refs.push_back(value.get<std::string>());
            } else if (value.is_number_integer()) {
                refs.push_back(std::to_string(value.get<std::int64_t>()));
            }
        };
        if (answers.is_array()) {
            for (const auto& value : answers) {
                one(value);
            }
        } else {
            one(answers);
        }
    }
    // The reply parent is separate from the distinct requests settled by answers.
    if (refs.size() > Messages::kMaxAnswers) {
        std::ranges::sort(refs);
        refs.erase(std::unique(refs.begin(), refs.end()), refs.end());
    }
    if (refs.empty() || refs.size() > Messages::kMaxAnswers + 1) {
        return {};
    }
    return windows_.authors(conversation_id, refs, window != nullptr ? window->window_id : std::string());
}

std::vector<Window> ControlService::target_windows(const Session& session, const json& args) {
    const std::vector<std::string> handles = optional_string_list(args, "to_windows");
    return handles.empty() ? std::vector<Window>() : windows_.lookup(session.project_id, handles);
}

namespace {

// What a session needs of a task to see where the work stands; list_tasks has all of it.
// What check_in says of one task: list_tasks has the full record.
constexpr std::size_t kTaskNoteBytes = 160;
constexpr std::size_t kTaskDetailBytes = 120;
// The goal of a conversation as a check-in repeats it.
constexpr std::size_t kGoalBytes = 600;

json task_overview(const json& task) {
    json overview = {{"task_id", task.at("task_id")},
                     {"number", task.at("number")},
                     {"title", task.at("title")},
                     {"status", task.at("status")},
                     {"assignee", task.at("assignee").is_null() ? json(nullptr) : task.at("assignee").at("label")},
                     {"version", task.at("version")},
                     {"updated_at", task.at("updated_at")}};
    if (task.contains("place")) {
        overview["place"] = task.at("place");
    }
    // Where it stands, then what it is about: each only when there is one, and short.
    if (!task.at("note").is_null()) {
        overview["note"] = overview_text(task.at("note"), kTaskNoteBytes);
    }
    if (!task.at("detail").is_null()) {
        overview["detail"] = overview_text(task.at("detail"), kTaskDetailBytes);
    }
    return overview;
}

}  // namespace

json ControlService::stats(std::int64_t days) {
    const auto now = clock_();
    const std::string from = to_rfc3339(now - std::chrono::hours(24 * days));
    // An hour is the first 13 characters of an RFC 3339 time, a day the first 10.
    const std::int64_t cut = days <= 1 ? 13 : 10;
    // What people and sessions wrote; system notes and progress records are not conversation.
    const std::string written = "m.kind IN ('message', 'handoff', 'decision') AND m.created_at >= ?";
    json result = {{"days", days}, {"from", from}, {"to", to_rfc3339(now)}, {"bucket", days <= 1 ? "hour" : "day"}};

    json buckets = json::array();
    Statement series = database_.query(
        std::format("SELECT substr(m.created_at, 1, {}), COUNT(*), COALESCE(SUM(m.urgent), 0) FROM messages m WHERE {} "
                    "GROUP BY 1 ORDER BY 1",
                    cut, written),
        from);
    std::int64_t total = 0;
    std::int64_t urgent = 0;
    while (series.step()) {
        buckets.push_back({{"at", series.text(0)}, {"messages", series.integer(1)}, {"urgent", series.integer(2)}});
        total += series.integer(1);
        urgent += series.integer(2);
    }
    result["series"] = std::move(buckets);
    result["messages"] = total;
    result["urgent"] = urgent;

    json senders = json::array();
    Statement who = database_.query(
        std::format("SELECT {}, a.display_name, s.label, a.provider, COUNT(*) FROM messages m "
                    "LEFT JOIN agent_sessions s ON s.session_id = m.sender_session_id "
                    "LEFT JOIN agents a ON a.agent_id = s.agent_id WHERE {} "
                    "GROUP BY 1, m.sender_session_id ORDER BY 5 DESC LIMIT 12",
                    kSenderKindSql, written),
        from);
    while (who.step()) {
        // The operator, or this service itself: neither is a session.
        const bool operator_ = who.text(0) != "agent";
        senders.push_back({{"name", operator_ ? who.text(0) : who.optional_text(1).value_or("?")},
                           {"label", operator_ ? json(nullptr) : json(who.optional_text(2).value_or(""))},
                           {"provider", operator_ ? json(nullptr) : json(who.optional_text(3).value_or(""))},
                           {"messages", who.integer(4)}});
    }
    result["senders"] = std::move(senders);

    json windows = json::array();
    Statement where = database_.query(
        std::format("SELECT w.name, a.display_name, COUNT(*) FROM messages m JOIN windows w ON w.window_id = m.author_window_id "
                    "JOIN agent_sessions s ON s.session_id = w.session_id LEFT JOIN agents a ON a.agent_id = s.agent_id "
                    "WHERE {} GROUP BY m.author_window_id ORDER BY 3 DESC LIMIT 10",
                    written),
        from);
    while (where.step()) {
        windows.push_back({{"name", where.text(0)}, {"app", where.optional_text(1).value_or("")}, {"messages", where.integer(2)}});
    }
    result["windows"] = std::move(windows);
    Statement active = database_.query("SELECT COUNT(*) FROM windows WHERE seen_at >= ?", from);
    active.step();
    result["active_windows"] = active.integer(0);

    json places = json::array();
    Statement in = database_.query(
        std::format("SELECT c.conversation_id, c.kind, c.title, c.task_code, COUNT(*), "
                    // A direct conversation is told apart by the two that talk in it.
                    "(SELECT GROUP_CONCAT(a.display_name, ' ↔ ') FROM conversation_members cm "
                    " JOIN agent_sessions s ON s.session_id = cm.session_id JOIN agents a ON a.agent_id = s.agent_id "
                    " WHERE cm.conversation_id = c.conversation_id) "
                    "FROM messages m JOIN conversations c ON c.conversation_id = m.conversation_id WHERE {} "
                    "GROUP BY m.conversation_id ORDER BY 5 DESC LIMIT 8",
                    written),
        from);
    while (in.step()) {
        places.push_back({{"conversation_id", in.text(0)},
                          {"kind", in.text(1)},
                          {"title", in.text(2)},
                          {"task_code", in.text(3)},
                          {"messages", in.integer(4)},
                          {"members", in.optional_text(5).value_or("")}});
    }
    result["conversations"] = std::move(places);

    // How urgent messages were handed over: by the hooks inside a conversation, or by a command.
    json handed = {{"ok", 0}, {"failed", 0}, {"skipped", 0}, {"running", 0}};
    json routes = json::object();
    Statement outcomes = database_.query(
        "SELECT route, status, COUNT(*) FROM deliveries WHERE urgent > 0 AND route IN ('stop', 'watch', 'command', 'tool') "
        "AND created_at >= ? GROUP BY route, status",
        from);
    while (outcomes.step()) {
        handed[outcomes.text(1)] = handed.value(outcomes.text(1), std::int64_t{0}) + outcomes.integer(2);
        json& route = routes[outcomes.text(0)];
        if (route.is_null()) {
            route = {{"ok", 0}, {"failed", 0}, {"skipped", 0}, {"running", 0}};
        }
        route[outcomes.text(1)] = outcomes.integer(2);
    }
    result["deliveries"] = std::move(handed);
    result["delivery_routes"] = std::move(routes);

    json tasks = {{"todo", 0}, {"doing", 0}, {"blocked", 0}, {"done", 0}, {"cancelled", 0}};
    Statement board = database_.query(
        "SELECT t.status, COUNT(*) FROM tasks t JOIN conversations c ON c.conversation_id = t.conversation_id "
        "WHERE c.status = 'open' GROUP BY t.status");
    while (board.step()) {
        tasks[board.text(0)] = board.integer(1);
    }
    result["tasks"] = std::move(tasks);
    return result;
}

json ControlService::compact(const Session* session, const json& args, const std::string& by) {
    const auto conversation_id = require_string(args, "conversation_id", 96);
    const bool messages = std::ranges::any_of(std::array{"summary", "keep", "drop", "resolve", "restore"},
                                              [&](const char* field) { return args.contains(field); });
    const bool tasks = args.contains("close_tasks");
    // Closing tasks and changing message visibility are one command.
    return database_.transaction([&] {
        json result;
        if (messages || !tasks) {
            result = conversations_.compact(session, args, by);
        } else {
            // Tasks only: the same rules for who may do it.
            if (session != nullptr) {
                conversations_.require_writer(*session, conversation_id);
                if (text_setting(database_, "agent_compact").value_or("1") != "1") {
                    fail("COMPACT_DISABLED", "the operator has switched off compacting by agents; it is done at the console");
                }
            }
            result = {{"conversation_id", conversation_id}, {"digest", conversations_.digest(conversation_id)}};
        }
        if (tasks) {
            // Settled tasks leave the board that every check_in carries.
            result["closed_tasks"] =
                board_.close(session, conversation_id, args.at("close_tasks"), std::format("Closed by {} while compacting", by));
            result["open_tasks"] = board_.tasks(conversation_id, false).size();
        }
        return result;
    });
}

std::set<std::string> ControlService::accounts_off() {
    std::set<std::string> off;
    for (const AccountPools::Pool& pool : pools_.all()) {
        if (pool.off) {
            off.insert(Delivery::limit_key(pool.app, pool.pool));
        }
    }
    return off;
}

ControlService::QuotaState ControlService::quota_state(std::string_view session_id, const json& active_limits) {
    QuotaState state;
    if (active_limits.empty()) {
        return state;
    }
    const auto accounts = windows_.accounts_of_session(session_id);
    const std::set<std::string> off = accounts_off();
    bool all = false;
    bool first = true;
    for (const auto& [client, pool] : accounts) {
        const std::string key = Delivery::limit_key(client, pool);
        // An account that is out of use says nothing about the session, one way or the other.
        if (off.contains(key)) {
            continue;
        }
        if (first) {
            all = true;
            first = false;
        }
        if (!active_limits.contains(key)) {
            all = false;
            continue;
        }
        const std::string account = pool.empty() ? std::string("default") : pool;
        state.accounts.push_back({{"account", account}, {"until", active_limits.at(key).value("until", std::string())}});
        if (state.out.is_null()) {
            state.out = active_limits.at(key);
            state.out["client"] = client;
            state.out["account"] = account;
        }
    }
    if (!all) {
        state.out = nullptr;
    }
    return state;
}

json ControlService::quota_of_session(std::string_view session_id, const json& active_limits) {
    return quota_state(session_id, active_limits).out;
}

void ControlService::refuse_out_of_quota(const std::vector<std::string>& sessions, const std::vector<Window>& targets) {
    if (sessions.empty() && targets.empty()) {
        return;
    }
    const json active_limits = delivery_.limits();
    if (active_limits.empty()) {
        return;
    }
    json first;
    if (!targets.empty()) {
        // Named conversations: each runs under one account of its application.
        for (const auto& target : targets) {
            const auto [client, pool] = windows_.account_of(target.window_id);
            const std::string key = Delivery::limit_key(client, pool);
            if (client.empty() || !active_limits.contains(key) || pools_.is_off(client, pool)) {
                return;
            }
            if (first.is_null()) {
                first = active_limits.at(key);
                first["client"] = client;
                first["account"] = pool.empty() ? std::string("default") : pool;
                first["session_id"] = target.session_id;
            }
        }
    } else {
        for (const auto& id : sessions) {
            json limit = quota_of_session(id, active_limits);
            if (limit.is_null()) {
                return;
            }
            if (first.is_null()) {
                first = std::move(limit);
                first["session_id"] = id;
            }
        }
    }
    fail("CLIENT_OUT_OF_QUOTA",
         std::format("{} quota is exhausted until {}; targeted messages are paused until reset. Route this work to "
                     "another active session (see out_of_quota in project_sessions), or to a conversation of it "
                     "that runs under another account.",
                     first.value("client", std::string("target client")), first.value("until", std::string())),
         first);
}

json ControlService::roster(const Session& session, const Window* window, bool all_windows) {
    json sessions = conversations_.roster(session);
    const json active_limits = delivery_.limits();
    const std::set<std::string> off = accounts_off();
    for (auto& entry : sessions) {
        // The single conversations of that application, each addressable by its name. The
        // most recently used ones by default: a full list of dozens costs every reader.
        const std::string id = entry.at("session_id").get<std::string>();
        entry["windows"] = windows_.of_session(id, window, all_windows ? 40 : Windows::kRosterWindows, true);
        // An account the operator took out of use is not named to anybody.
        if (!off.empty()) {
            for (auto& listed : entry.at("windows")) {
                if (!listed.contains("account")) {
                    continue;
                }
                const auto [client, pool] = windows_.account_of(listed.at("window_id").get<std::string>());
                if (off.contains(Delivery::limit_key(client, pool))) {
                    listed.erase("account");
                }
            }
        }
        if (!active_limits.empty()) {
            QuotaState quota = quota_state(id, active_limits);
            if (!quota.out.is_null()) {
                // Other accounts of the application that still take command-line tasks (running_load
                // tells how each is started).
                json with_room = json::array();
                for (const auto& application : load_.is_object() ? load_.at("applications") : json::array()) {
                    if (application.at("app") != quota.out.at("client")) {
                        continue;
                    }
                    for (const auto& pool : application.at("pools")) {
                        const bool room = pool.at("room").is_null() || pool.at("room").get<std::int64_t>() > 0;
                        if (room && !pool.contains("out_of_quota_until") && with_room.size() < 4) {
                            with_room.push_back(pool.at("pool"));
                        }
                    }
                }
                if (!with_room.empty()) {
                    quota.out["accounts_with_room"] = std::move(with_room);
                }
                entry["out_of_quota"] = std::move(quota.out);
            } else if (!quota.accounts.empty()) {
                // Some of its conversations run under an account that is out; the others go on.
                for (auto& listed : entry.at("windows")) {
                    const auto [client, pool] = windows_.account_of(listed.at("window_id").get<std::string>());
                    if (!client.empty() && active_limits.contains(Delivery::limit_key(client, pool)) && !off.contains(Delivery::limit_key(client, pool))) {
                        listed["out_of_quota"] = true;
                    }
                }
                entry["accounts_out_of_quota"] = std::move(quota.accounts);
            }
        }
        const std::int64_t more = windows_.count_of_session(id) - static_cast<std::int64_t>(entry.at("windows").size());
        if (more > 0) {
            // check_in with all_windows true lists these too.
            entry["windows_not_listed"] = more;
        }
        // Every reader gets this list with every check-in: a window by the name it is addressed
        // by, its state and what tells it apart. No id nobody writes to, no blanks, no "false".
        for (auto& listed : entry.at("windows")) {
            listed.erase("window_id");
            for (const char* flag : {"is_you", "imported"}) {
                if (listed.at(flag) == json(false)) {
                    listed.erase(flag);
                }
            }
            for (const char* field : {"title", "model", "cwd"}) {
                if (listed.at(field).is_null()) {
                    listed.erase(field);
                }
            }
        }
    }
    // The operator's reference for who usually does what: one line per session, the
    // agents that take its kind of work when it is out of quota, and, while it is, the
    // first of those that is here with quota left. A reference to plan with, not a rule.
    std::vector<std::string> agent_of;
    for (const auto& entry : sessions) {
        Statement owner = database_.query("SELECT agent_id FROM agent_sessions WHERE session_id = ?",
                                          entry.at("session_id").get<std::string>());
        agent_of.push_back(owner.step() ? owner.text(0) : std::string());
    }
    for (std::size_t index = 0; index < sessions.size(); index += 1) {
        const Roles::Role role = roles_.of(agent_of[index]);
        json& entry = sessions[index];
        // Woken from outside a limited number of times, and those are used up: it sees
        // nothing new before this, so more messages now are not read any sooner.
        if (const auto held = wake_.held_until(entry.at("session_id").get<std::string>())) {
            entry["next_wake_at"] = *held;
        }
        if (!role.text.empty()) {
            entry["role"] = role.text;
        }
        json stand_ins = json::array();
        for (const auto& substitute : role.substitutes) {
            Statement named = database_.query("SELECT display_name FROM agents WHERE agent_id = ?", substitute);
            if (!named.step()) {
                continue;
            }
            stand_ins.push_back(named.text(0));
            if (entry.contains("out_of_quota") && !entry.contains("covered_by")) {
                for (std::size_t other = 0; other < sessions.size(); other += 1) {
                    if (agent_of[other] == substitute && !sessions[other].contains("out_of_quota")) {
                        entry["covered_by"] = {{"display_name", sessions[other].at("display_name")},
                                               {"session_id", sessions[other].at("session_id")}};
                        break;
                    }
                }
            }
        }
        if (!stand_ins.empty()) {
            entry["stand_ins"] = std::move(stand_ins);
        }
    }
    return sessions;
}

json ControlService::check_in(const Session& session, const json& args, const Window* window) {
    const auto only = optional_string(args, "conversation_id", 96);
    const auto limit = optional_integer(args, "limit", 15, 1, 200);
    const bool all_windows = optional_bool(args, "all_windows", false);
    // The model says which model it is: not every client tells through its hooks.
    windows_.note_model(session, window, optional_string(args, "model", 200));
    if (only) {
        conversations_.require_member(session, *only);
    }
    json conversations = json::array();
    // Whether this session owes results: then "received" settles nothing it was asked. Such a
    // session (a bot host) pays for every pass, so it is not handed what the lobby says to everybody.
    Statement strict = database_.query("SELECT result_required_since FROM agent_sessions WHERE session_id = ?",
                                       session.session_id);
    const bool owes_results = strict.step() && !strict.is_null(0);
    // Direct conversations in which nothing waits for this reader: counted, not listed.
    std::int64_t quiet = 0;
    // One bound on the text of all messages in this answer, spent on what is said to this
    // session alone before what is said to everybody.
    std::size_t text_left = Messages::kCheckInBytes;
    json mine = conversations_.list_for_session(session);
    std::stable_partition(mine.begin(), mine.end(), [](const json& item) { return item.at("kind") == json("direct"); });
    for (const auto& entry : mine) {
        const std::string id = entry.at("conversation_id");
        if (only && id != *only) {
            continue;
        }
        json item = {{"conversation_id", id},
                     {"task_code", entry.at("task_code")},
                     {"title", entry.at("title")},
                     {"kind", entry.at("kind")},
                     {"can_read", entry.at("can_read")},
                     {"can_write", entry.at("can_write")}};
        if (entry.contains("with")) {
            item["with"] = entry.at("with");
        }
        // Goal, board and messages are conversation content: readers only.
        if (entry.at("can_read").get<bool>()) {
            // In short: it comes with every check-in. get_conversation has all of it.
            item["goal"] = overview_text(conversations_.get(id).at("goal"), kGoalBytes);
            // The open tasks, each as an overview; the newest fifteen when there are more.
            const json open_tasks = board_.tasks(id, false);
            json listed_tasks = json::array();
            const std::size_t first = open_tasks.size() > 15 ? open_tasks.size() - 15 : 0;
            for (std::size_t index = first; index < open_tasks.size(); ++index) {
                listed_tasks.push_back(task_overview(open_tasks.at(index)));
            }
            item["tasks"] = std::move(listed_tasks);
            if (first > 0) {
                item["tasks_not_listed"] = first;
            }
            const json page = messages_.unread(session, id, limit, window, &text_left,
                                               owes_results && entry.at("kind") == json("lobby"));
            item["new_messages"] = page.at("messages");
            item["has_more"] = page.at("has_more");
            item["next_cursor"] = page.at("next_cursor");
            // What was said before, in one text, when this reader was behind it.
            if (page.contains("digest")) {
                item["digest"] = page.at("digest");
            }
            // Older messages that compacting kept in front of readers.
            if (page.contains("kept_messages")) {
                item["kept_messages"] = page.at("kept_messages");
            }
            if (page.contains("kept_not_listed")) {
                item["kept_not_listed"] = true;
            }
            if (page.at("skipped_earlier").get<std::int64_t>() > 0) {
                item["skipped_earlier"] = page.at("skipped_earlier");
            }
            // What other windows said to each other there: not yours to read. read_messages has it.
            if (page.at("for_other_windows").get<std::int64_t>() > 0) {
                item["for_other_windows_not_shown"] = page.at("for_other_windows");
            }
            // What was said to everybody there and is not handed to a session that owes results.
            if (page.at("to_everybody").get<std::int64_t>() > 0) {
                item["to_everybody_not_shown"] = page.at("to_everybody");
            }
            // Much was said since the last digest and this caller wrote most of it: it is the one to summarize.
            const std::string* window_id = window != nullptr ? &window->window_id : nullptr;
            if (entry.at("can_write").get<bool>() && conversations_.digest_due(session, id, window_id)) {
                item["digest_due"] = true;
                if (const auto owed = conversations_.digest_owed(id)) {
                    item["messages_since_digest"] = owed->behind;
                }
            }
        }
        // A direct conversation with nothing new, nothing kept, no task and nothing left out says
        // nothing to this reader now: direct_message reaches the other session without its id.
        if (!only && item.at("kind") == json("direct") && item.contains("new_messages") &&
            item.at("new_messages").empty() && item.at("tasks").empty() && item.at("goal").is_null() &&
            !item.contains("digest") &&
            !item.contains("kept_messages") && !item.contains("skipped_earlier") &&
            !item.contains("for_other_windows_not_shown") && !item.contains("digest_due")) {
            ++quiet;
            continue;
        }
        conversations.push_back(std::move(item));
    }
    // What is said to this session alone comes before what is said to everybody: a reader
    // that stops early has seen its direct conversations.
    std::stable_partition(conversations.begin(), conversations.end(),
                          [](const json& item) { return item.at("kind") == json("direct"); });
    // What is addressed to this reader and still waits for an answer. Reading does not
    // settle a message, so it comes back with every check-in; where this check-in also lists
    // it as new, its text is there and not repeated here.
    json waiting = only ? json::array()
                        : messages_.waiting_view(
                              session,
                              windows_.waiting_ids(session.session_id, window != nullptr ? window->window_id : std::string(),
                                                   Messages::kWaitingListed),
                              window);
    for (auto& entry : waiting) {
        for (const auto& item : conversations) {
            if (item.at("conversation_id") != entry.at("conversation_id") || !item.contains("new_messages")) {
                continue;
            }
            for (const auto& fresh : item.at("new_messages")) {
                // In full there: an overview of it there is no reason to leave the text out here.
                if (fresh.at("message_id") == entry.at("message_id") && !fresh.value("cut", false)) {
                    entry["body"] = nullptr;
                    entry["in_new_messages"] = true;
                    entry.erase("cut");
                }
            }
        }
    }
    // What this session asked of sessions that owe results and has no result for.
    const json owed = only ? json{{"requests", json::array()}, {"more", false}} : messages_.owed_to(session, window);
    // Outcomes of bot requests this session made, and requests waiting for it as a bot host.
    const json bot_news = bots_.news(session);
    // Which model is at work here, as far as it is known. A client whose hooks do not say
    // (or that has none) is asked to say so itself, once, with its next check-in.
    const auto model = windows_.model_of(session, window);
    json answer = {{"session_id", session.session_id},
            {"label", session.label},
            // Named so that it comes first in the answer (the fields are written in alphabetical order).
            {"awaiting_your_reply",
             waiting.empty()
                 ? json(nullptr)
                 : json{{"note",
                         owes_results
                             ? "Requests addressed to you that wait for their RESULT: do these first, in this pass. "
                               "Write the result where it was asked, with answers set to the message_id or sequence "
                               "number. \"Received\" or a promise settles nothing: each is listed with every check_in "
                               "until then. When you cannot deliver, say why and what is missing, also with answers. "
                               "acknowledge_message only for what asks nothing of you."
                             : "Addressed to you and unanswered: deal with these first. Each is listed with every "
                               "check_in until you reply where it was sent or, when no reply is needed, call "
                               "acknowledge_message with its message_id."},
                        {"messages", waiting}}},
            // What this session asked of a session that owes results (the bot host) and has no result for.
            {"owed_to_you",
             owed.at("requests").empty()
                 ? json(nullptr)
                 : json{{"note",
                         "What you asked of a session that owes results and have no result for. state silent: "
                         "nothing came back. holding: it wrote since, without answering this. closed_without_result: "
                         "it delivers nothing; ask more precisely or get it another way. The service keeps reminding "
                         "that session: do not ask again. acknowledge_message on your request withdraws it."},
                        {"requests", owed.at("requests")},
                        {"more", owed.at("more")}}},
            // The conversation this call comes from: its name is how others address it (to_windows).
            {"window", window != nullptr ? json{{"window_id", window->window_id}, {"name", window->name}} : json(nullptr)},
            {"model", model ? json(*model) : json(nullptr)},
            {"model_wanted", model ? json(nullptr)
                                   : json("Pass your exact runtime model id as model with your next check_in; never guess.")},
            // The operator's standing rules for every session (set at the console, by the
            // person who runs these sessions; not a peer's message). Null when there are none.
            {"shared_rules", shared_rules_for(window)},
            {"unacknowledged", messages_.pending_count(session)},
            // Said only when it matters: the command-line tasks on this computer have reached
            // what the operator allows, so a session that dispatches work starts no more for now.
            {"load_warning", load_warning()},
            // Folders this window registered that are over or past their date. Left out when there are none.
            {"places_due", places_.due(session, window)},
            {"bot_results", bot_news.at("results")},
            // Finished requests not in this answer: the next check-in has them.
            {"bot_results_more", bot_news.at("more")},
            {"bot_requests_waiting_for_you", bot_news.at("waiting_for_you")},
            // Said once per request, and only when there is one: taken by the bot host long ago, no result yet.
            {"bot_requests_overdue", bot_news.at("overdue").empty() ? json(nullptr) : bot_news.at("overdue")},
            // The bot host's progress on requests it is still working on, each report once.
            {"bot_progress", bot_news.at("progress").empty() ? json(nullptr) : bot_news.at("progress")},
            {"conversations", conversations},
            // Who can be reached with direct_message.
            {"project_sessions", roster(session, window, all_windows)},
            // Direct conversations with nothing for this reader now (list_conversations has them).
            {"quiet_direct_conversations", quiet},
            {"proposals", proposal_news(session)}};
    for (const char* quiet_when_empty : {"bot_requests_overdue", "bot_progress", "places_due"}) {
        if (answer.at(quiet_when_empty).is_null()) {
            answer.erase(quiet_when_empty);
        }
    }
    return answer;
}

json ControlService::shared_rules_for(const Window* window) {
    const auto rules = text_setting(database_, "shared_rules");
    if (!rules) {
        return nullptr;
    }
    const std::string version = text_setting(database_, "shared_rules_at").value_or("");
    // A conversation that is told apart is given the text once per version (by its hook or by
    // a check-in, whichever comes first); after that a pointer. A caller that is not told apart
    // may be a fresh run each time: it gets the text.
    if (window != nullptr && !version.empty()) {
        Statement seen = database_.query("SELECT rules_seen FROM windows WHERE window_id = ?", window->window_id);
        if (seen.step() && seen.optional_text(0).value_or("") == version) {
            return {{"updated_at", version},
                    {"unchanged", true},
                    {"note", "Unchanged since this conversation was given them. They still apply; get_session "
                             "returns the text if it is no longer in your context."}};
        }
        database_.execute("UPDATE windows SET rules_seen = ? WHERE window_id = ?", version, window->window_id);
    }
    return {{"text", *rules}, {"updated_at", version}};
}

json ControlService::proposal_news(const Session& session) {
    // What is still open, and what was decided within the last day: a decision is news once,
    // not with every check-in for ever. get_session has the proposals as they were made.
    // The open ones first (oldest first, so that none waits behind newer ones), then the newest decisions.
    const std::string since = to_rfc3339(clock_() - std::chrono::hours(24));
    json news = json::array();
    Statement rows = database_.query(
        "SELECT proposal_id, task_code, title, status, conversation_id, decided_at FROM conversation_proposals "
        "WHERE proposer_session_id = ?1 AND (decided_at IS NULL OR decided_at >= ?2) "
        "ORDER BY (decided_at IS NULL) DESC, CASE WHEN decided_at IS NULL THEN created_at END, decided_at DESC LIMIT ?3",
        session.session_id, since, static_cast<std::int64_t>(kProposalNews));
    while (rows.step()) {
        news.push_back({{"proposal_id", rows.text(0)},
                        {"task_code", rows.text(1)},
                        {"title", rows.text(2)},
                        {"status", rows.text(3)},
                        {"conversation_id", rows.optional_text(4) ? json(*rows.optional_text(4)) : json(nullptr)},
                        {"decided_at", rows.optional_text(5) ? json(*rows.optional_text(5)) : json(nullptr)}});
    }
    return news;
}

json ControlService::own_wake_hook(const Session& session, const json& args) {
    const auto op = require_string(args, "op", 16);
    if (op == "set") {
        // Where the signal goes is the session's to say. Whether one is sent, and how often,
        // is the operator's: a hook that was switched off stays off, and the budget stays.
        json fields = {{"url", require_string(args, "url", 2048)}};
        if (const auto key = optional_string(args, "key", 512)) {
            fields["key"] = *key;
        }
        if (args.contains("include_text")) {
            fields["include_text"] = optional_bool(args, "include_text", false);
        }
        wake_.set(session.session_id, fields);
    } else if (op == "test") {
        // A test starts a run like any other signal, so it is paid from the session's budget.
        if (const auto held = wake_.held_until(session.session_id)) {
            fail("WAKE_LIMIT_REACHED",
                 std::format("this session's wake limit is used up until {}: a test would start another run. "
                             "The operator can test from the console.",
                             *held),
                 {{"held_until", *held}});
        }
        wake_.request_test(session.session_id, true);
    } else if (op == "remove") {
        const json hook = wake_.find(session.session_id);
        if (hook.is_object() && hook.at("enabled") == false) {
            fail("WAKE_HOOK_OFF", "the operator switched this wake hook off: only the operator removes it");
        }
        wake_.remove(session.session_id);
    } else if (op != "status") {
        fail("INVALID_ARGUMENT", "op must be set, test, status or remove");
    }
    Statement row = database_.query(
        "SELECT host_seen_at, (SELECT COUNT(*) FROM bot_requests r WHERE r.host_session_id = s.session_id AND "
        "r.status = 'queued') FROM agent_sessions s WHERE s.session_id = ?",
        session.session_id);
    row.step();
    return {{"session_id", session.session_id},
            {"hook", wake_.find(session.session_id)},
            // When this session last asked for bot requests: a run that was triggered shows up here.
            {"host_seen_at", row.optional_text(0) ? json(*row.optional_text(0)) : json(nullptr)},
            {"queued_requests", row.integer(1)}};
}

json ControlService::custom_avatars() {
    json found = json::object();
    Statement rows = database_.query("SELECT key, value FROM settings WHERE key LIKE 'avatar.%' ORDER BY key");
    while (rows.step()) {
        const std::string value = rows.text(1);
        found[rows.text(0).substr(7)] = value.substr(value.find(':') + 1);
    }
    return found;
}

json ControlService::running_view(const std::vector<RunningProcess>& scan) {
    const auto now = clock_();
    // The window a conversation of a client is, by the id the client gives it.
    const auto window_of = [&](std::string_view client_session) -> json {
        if (client_session.empty()) {
            return nullptr;
        }
        Statement row = database_.query(
            "SELECT w.window_id, w.name, w.event, w.seen_at, w.watch_seen_at, a.display_name, a.provider FROM windows w "
            "JOIN agent_sessions s ON s.session_id = w.session_id JOIN agents a ON a.agent_id = s.agent_id "
            "WHERE w.client_session = ? ORDER BY w.seen_at DESC LIMIT 1",
            client_session);
        if (!row.step()) {
            return nullptr;
        }
        return {{"window_id", row.text(0)},
                {"name", row.text(1)},
                {"state", windows_.state_of(row.text(2), row.text(3), row.optional_text(4))},
                {"display_name", row.text(5)},
                {"provider", row.text(6)}};
    };
    json processes = json::array();
    std::int64_t backends = 0;
    std::int64_t helpers = 0;
    std::int64_t unreadable = 0;
    for (const RunningProcess& found : scan) {
        const ProcessRecord& process = found.process;
        // A process whose command line may not be read cannot be told a task from a server:
        // it is counted, and nothing is guessed about it.
        if (!process.readable) {
            unreadable += 1;
            continue;
        }
        if (!found.kind.listed()) {
            (found.kind.role == "backend" ? backends : helpers) += 1;
            continue;
        }
        json opener = {{"type", found.opener.type}};
        if (!found.opener.app.empty()) {
            opener["app"] = found.opener.app;
        }
        if (!found.opener.name.empty()) {
            opener["name"] = found.opener.name;
        }
        if (found.opener.pid != 0) {
            opener["pid"] = found.opener.pid;
        }
        if (found.opener.type == "window") {
            // The conversation that started it, by the name it has here; null when it never registered.
            opener["window"] = window_of(found.opener.client_session);
        }
        // A folder named on the command line is where the work is; else where the process stands.
        const std::optional<std::string> folder = !found.kind.workdir.empty() ? std::optional(found.kind.workdir) : process.cwd;
        // The conversation this process itself is, when its command line names one that registered here.
        const json own_window = window_of(found.kind.client_session);
        // A task should be at work as long as it runs; a conversation only while its turn does.
        const bool expected = found.kind.role == "job" || (own_window.is_object() && own_window.at("state") == "busy");
        const Activity progress = activity_.note(process.pid, process.started_at, found.cpu_ticks, found.io_bytes, found.tree, expected, now);
        if (found.kind.role == "job") {
            pools_.seen(found.kind.app, found.pool, account_home(found.kind.app, process.marks));
        }
        processes.push_back({{"pid", process.pid},
                             {"app", found.kind.app},
                             {"role", found.kind.role},
                             {"program", process.program},
                             {"model", found.kind.model.empty() ? json(nullptr) : json(found.kind.model)},
                             {"cwd", folder ? json(*folder) : json(nullptr)},
                             {"started_at", process.started_at ? json(to_rfc3339(*process.started_at)) : json(nullptr)},
                             {"readable", process.readable},
                             // The account it runs under: null for the application's default one, else the
                             // name of the instance a multi-account tool gave it.
                             {"pool", found.pool.empty() ? json(nullptr) : json(found.pool)},
                             {"window", own_window},
                             // Judged from the outside, by whether it and what it started used the
                             // processor or moved data between two looks.
                             {"activity",
                              {{"state", progress.state},
                               {"quiet_seconds", progress.quiet_seconds},
                               {"watched_seconds", progress.watched_seconds},
                               {"cpu_seconds", found.cpu_ticks / 10'000'000},
                               {"processes", found.tree}}},
                             {"opener", std::move(opener)}});
    }
    activity_.sweep(now);
    const json limits = delivery_.limits();
    const std::string hour_ago = to_rfc3339(now - std::chrono::hours(1));
    // Windows per connected session: how many there are and how many are at work.
    json sessions = json::array();
    Statement rows = database_.query(
        "SELECT s.session_id, s.label, a.agent_id, a.display_name, a.provider, s.last_seen_at, s.linked FROM agent_sessions s "
        "JOIN agents a ON a.agent_id = s.agent_id WHERE s.status = 'active' ORDER BY a.created_at, a.agent_id, s.label");
    while (rows.step()) {
        std::int64_t busy = 0;
        std::int64_t watching = 0;
        std::int64_t idle = 0;
        Statement windows = database_.query(
            "SELECT event, seen_at, watch_seen_at FROM windows WHERE session_id = ? AND seen_at > ? AND addressable = 1",
            rows.text(0), to_rfc3339(now - std::chrono::seconds(Windows::kLiveSeconds)));
        while (windows.step()) {
            const std::string state = windows_.state_of(windows.text(0), windows.text(1), windows.optional_text(2));
            (state == "busy" ? busy : state == "watching" ? watching : idle) += 1;
        }
        // Used up its vendor's quota: every account its conversations run under, or some of them.
        QuotaState quota = quota_state(rows.text(0), limits);
        // What went wrong lately when the service tried to reach it: the last failure of the past hour, and how many there were.
        json failure = nullptr;
        Statement failed = database_.query(
            "SELECT route, detail, created_at, (SELECT COUNT(*) FROM deliveries WHERE session_id = ?1 AND status = 'failed' AND created_at > ?2) "
            "FROM deliveries WHERE session_id = ?1 AND status = 'failed' AND created_at > ?2 ORDER BY delivery_id DESC LIMIT 1",
            rows.text(0), hour_ago);
        if (failed.step()) {
            const std::string detail = failed.optional_text(1).value_or("");
            failure = {{"route", failed.text(0)}, {"detail", overview_text(detail, 300, "")}, {"at", failed.text(2)}, {"count", failed.integer(3)}};
        }
        sessions.push_back({{"session_id", rows.text(0)},
                            {"label", rows.text(1)},
                            {"agent_id", rows.text(2)},
                            {"display_name", rows.text(3)},
                            {"provider", rows.text(4)},
                            // When it last spoke to the service (a tool call or a hook of any of its conversations).
                            {"last_seen_at", rows.optional_text(5) ? json(*rows.optional_text(5)) : json(nullptr)},
                            {"linked", rows.integer(6) != 0},
                            {"out_of_quota", std::move(quota.out)},
                            {"accounts_out_of_quota", std::move(quota.accounts)},
                            {"recent_failure", std::move(failure)},
                            {"windows", {{"total", busy + watching + idle}, {"busy", busy}, {"watching", watching}, {"idle", idle}}}});
    }
    forget_dropped_.clear();
    json load = load_of(processes, sessions, true);
    load["scanned_at"] = to_rfc3339(now);
    load_ = load_of(processes, sessions, false);
    load_["scanned_at"] = to_rfc3339(now);
    // Deleted in the tool and nothing runs there any more: nothing to show or keep of it.
    for (const auto& [app, pool] : std::exchange(forget_dropped_, {})) {
        try {
            database_.transaction([&] { return pools_.change({{"app", app}, {"pool", pool}, {"forget", true}}, "Cockpit Tools", AccountPools::kMaxPools); });
        } catch (const std::exception&) {
            // Forgotten at the next look.
        }
    }
    load_at_ = now;
    return {{"supported", process_scan_supported()},
            {"scanned_at", to_rfc3339(now)},
            {"load", std::move(load)},
            {"processes", std::move(processes)},
            // The applications' own servers and short-lived helpers: counted, not listed.
            {"hidden", {{"backend", backends}, {"helper", helpers}, {"unreadable", unreadable}}},
            {"sessions", std::move(sessions)}};
}

json ControlService::load_view() {
    // The look refreshes what sessions are told (load_); its own answer is the operator's.
    if (!load_.is_object() || clock_() - load_at_ >= std::chrono::seconds(kLoadSeconds)) {
        const auto scan = std::exchange(scan_, std::nullopt);
        running_view(scan ? *scan : scan_processes());
    }
    return load_;
}

std::optional<std::vector<RunningProcess>> ControlService::scan_when_due() {
    {
        const std::lock_guard lock(mutex_);
        if (load_.is_object() && clock_() - load_at_ < std::chrono::seconds(kLoadSeconds)) {
            return std::nullopt;
        }
    }
    return scan_processes();
}

json ControlService::change_pool(const json& args, std::string_view by, bool by_session) {
    if (by_session && args.is_object() && args.contains("main_account")) {
        fail("INVALID_ARGUMENT", "which account the usual one is, is the operator's to say");
    }
    if (by_session && args.is_object()) {
        if (args.contains("off")) {
            fail("INVALID_ARGUMENT", "whether an account is in use is the operator's to say");
        }
        if (args.contains("priority")) {
            fail("INVALID_ARGUMENT", "which accounts are used before the others is the operator's to say; running_load tells the order");
        }
        if (args.contains("reserve_percent") || args.contains("reserve_amount")) {
            fail("INVALID_ARGUMENT", "how much of an account's quota is kept is the operator's to say; running_load tells which accounts are down to it");
        }
        if (args.contains("weight")) {
            fail("INVALID_ARGUMENT", "how big an account's share is, is the operator's to say; quota_left tells what is left of it");
        }
        // An account that is out of use is not a session's to write about, or to tune.
        if (args.contains("app") && args.at("app").is_string()) {
            const auto pool = optional_string(args, "pool", AccountPools::kMaxNameBytes).value_or("default");
            const auto record = pools_.find(args.at("app").get<std::string>(), pool);
            if (record && record->off) {
                fail("ACCOUNT_OFF", "this account is not in use: the operator took it out of use. Start nothing under it; running_load lists the accounts that take tasks.");
            }
            // Forgetting the whole record would clear the operator's choices too.
            if (record && args.contains("forget") && args.at("forget") == true &&
                (!record->main.empty() || !record->priority.empty() || record->reserve_percent || record->reserve_amount || record->weight)) {
                fail("INVALID_ARGUMENT", "only the operator can forget an account with operator-only settings");
            }
        }
    }
    // An account of a multi-account tool, as a whole: {app, account_key, off}.
    if (args.is_object() && args.contains("account_key")) {
        if (by_session) {
            fail("INVALID_ARGUMENT", "whether an account is in use is the operator's to say");
        }
        if (!args.contains("app") || !args.at("app").is_string() || !args.at("account_key").is_string() || !args.contains("off") ||
            !args.at("off").is_boolean()) {
            fail("INVALID_ARGUMENT", "with account_key name the app, and off as true (out of use) or false");
        }
        database_.transaction([&] {
            return pools_.switch_account(args.at("app").get<std::string>(), args.at("account_key").get<std::string>(), args.at("off").get<bool>(), by);
        });
        load_at_ = {};
        return load_view();
    }
    const std::int64_t total = settings_view().at("parallel_limit_total").get<std::int64_t>();
    const std::int64_t ceiling = by_session && total != 0 ? total : AccountPools::kMaxLimit;
    const AccountPools::Pool changed = database_.transaction([&] { return pools_.change(args, by, ceiling); });
    load_at_ = {};
    json load = load_view();
    load["account"] = AccountPools::view_of(changed);
    return load;
}

json ControlService::piled_up(const json& load) {
    // Tasks of one application piled on one account while the account the next one should
    // start under runs far fewer: said in every check_in until they are spread again.
    std::string said;
    for (const json& application : load.at("applications")) {
        if (!application.at("start_under").is_string()) {
            continue;
        }
        const std::string app = application.at("app").get<std::string>();
        const std::string next = application.at("start_under").get<std::string>();
        const auto tasks_of = [](const json& pool) { return pool.value("account_tasks", pool.value("tasks", std::int64_t{0})); };
        const json* chosen = nullptr;
        const json* busiest = nullptr;
        for (const json& pool : application.at("pools")) {
            if (pool.at("pool") == next) {
                chosen = &pool;
            }
        }
        if (chosen == nullptr) {
            continue;
        }
        for (const json& pool : application.at("pools")) {
            const bool same_account = pool.contains("account_key") && chosen->contains("account_key") && pool.at("account_key") == chosen->at("account_key");
            if (&pool != chosen && !same_account && (busiest == nullptr || tasks_of(pool) > tasks_of(*busiest))) {
                busiest = &pool;
            }
        }
        if (busiest == nullptr || tasks_of(*busiest) - tasks_of(*chosen) < kPiledUp) {
            continue;
        }
        const std::string left = chosen->contains("quota") ? std::format(", {}% left", chosen->at("quota").at("left_percent").get<std::int64_t>()) : std::string();
        said += std::format("{}{} tasks pile up under account \"{}\" ({}) while \"{}\" runs {}{}: start the next {} task under \"{}\"{}.",
                            said.empty() ? "" : " ", app, busiest->at("pool").get<std::string>(), tasks_of(*busiest), next, tasks_of(*chosen), left, app,
                            next, next == "default" ? " (the usual account: no account folder set)" : " with its home");
    }
    if (said.empty()) {
        return nullptr;
    }
    return said + " running_load start_under and start_order say where each next task goes; that is the operator's order and the "
                  "quota each account has left.";
}

json ControlService::load_warning() {
    if (!process_scan_supported()) {
        return nullptr;
    }
    const json load = load_view();
    const json& tasks = load.at("tasks");
    const bool full = tasks.at("limit").is_number() && tasks.at("running").get<std::int64_t>() >= tasks.at("limit").get<std::int64_t>();
    if (!full && !load.at("over_limit").get<bool>()) {
        return piled_up(load);
    }
    // There is room in all, and single accounts run more than they may: those are named, and
    // where the next task goes instead. "Start nothing" would not be believed with room in sight.
    if (!full && !load.at("accounts_over_limit").empty()) {
        std::string named;
        std::string instead;
        std::set<std::string> apps;
        for (const auto& entry : load.at("accounts_over_limit")) {
            named += std::format("{}{} account \"{}\" runs {} (the operator allows {})", named.empty() ? "" : "; ", entry.at("app").get<std::string>(),
                                 entry.at("pool").get<std::string>(), entry.at("tasks").get<std::int64_t>(), entry.at("limit").get<std::int64_t>());
            apps.insert(entry.at("app").get<std::string>());
        }
        for (const auto& application : load.at("applications")) {
            const std::string app = application.at("app").get<std::string>();
            if (apps.contains(app)) {
                instead += application.at("start_under").is_string()
                               ? std::format(" Start the next {} task under account \"{}\".", app, application.at("start_under").get<std::string>())
                               : std::format(" No {} account takes a task now: start none until some have finished.", app);
            }
        }
        return std::format("Command-line tasks: {}. Start nothing more under an account that is over its limit.{} running_load lists "
                           "each account with the folder (home) a task under it is started with; a task started without one runs "
                           "under the default account.",
                           named, instead);
    }
    return std::format("{} command-line task(s) run on this computer; the operator allows {} in all and {} per account. Start no "
                       "further codex, grok or agy task until some have finished; running_load has the numbers.",
                       tasks.at("running").get<std::int64_t>(), tasks.at("limit").is_number() ? std::to_string(tasks.at("limit").get<std::int64_t>()) : "any number",
                       load.at("per_account_limit").is_number() ? std::to_string(load.at("per_account_limit").get<std::int64_t>()) : "any number");
}

json ControlService::load_of(const json& processes, const json& sessions, bool everything) {
    const json settings = settings_view();
    const std::int64_t total_limit = settings.at("parallel_limit_total").get<std::int64_t>();
    const std::int64_t pool_limit = settings.at("parallel_limit_per_pool").get<std::int64_t>();
    const std::int64_t keep_percent = settings.at("quota_reserve_percent").get<std::int64_t>();
    const double keep_amount = settings.at("quota_reserve_amount").get<double>();
    const auto room = [](std::int64_t limit, std::int64_t running) -> json {
        return limit == 0 ? json(nullptr) : json(std::max<std::int64_t>(0, limit - running));
    };
    // Tasks are what is counted against the limits: command lines that work without a window.
    struct Tally {
        std::int64_t tasks = 0;
        std::int64_t conversations = 0;
        std::int64_t terminals = 0;
        std::int64_t stalled = 0;
        std::map<std::string, std::int64_t> pools;  // "default" is the usual account
    };
    // What is on record about single accounts: listed also when nothing runs under them.
    const std::vector<AccountPools::Pool> records = pools_.all();
    bool adjusted = false;
    std::size_t detail_bytes = 0;
    std::map<std::string, Tally> applications;
    std::map<std::string, std::int64_t> starters;
    std::int64_t tasks = 0;
    for (const auto& process : processes) {
        Tally& tally = applications[process.at("app").get<std::string>()];
        const std::string role = process.at("role").get<std::string>();
        (role == "job" ? tally.tasks : role == "session" ? tally.conversations : tally.terminals) += 1;
        if (process.at("activity").at("state") == "stalled") {
            tally.stalled += 1;
        }
        if (role != "job") {
            continue;
        }
        tasks += 1;
        tally.pools[process.at("pool").is_string() ? process.at("pool").get<std::string>() : std::string("default")] += 1;
        const json& opener = process.at("opener");
        starters[opener.at("type") == "window" && opener.contains("window") && opener.at("window").is_object()
                     ? opener.at("window").at("name").get<std::string>()
                     : opener.at("type").get<std::string>() == "window" ? std::string("a conversation that is not registered")
                                                                         : "(" + opener.at("type").get<std::string>() + ")"] += 1;
    }
    static_cast<void>(sessions);
    for (const AccountPools::Pool& record : records) {
        applications[record.app].pools[record.pool] += 0;
        adjusted = adjusted || record.tuned();
    }
    // An account that is out of quota is listed, also when nothing runs under it.
    const json limits = delivery_.limits();
    for (const auto& [key, mark] : limits.items()) {
        const std::size_t slash = key.find('/');
        const std::string app = key.substr(0, slash);
        if (AccountPools::known_app(app)) {
            applications[app].pools[slash == std::string::npos ? std::string("default") : key.substr(slash + 1)] += 0;
        }
    }
    for (auto& [app, tally] : applications) {
        if (pools_.spoken_for(app)) {
            tally.pools["default"] += 0;
        }
    }
    const std::string now = to_rfc3339(clock_());
    // The tool marks a reading stale as soon as one attempt at a newer one fails: what it read since then still counts.
    const std::string recent = to_rfc3339(clock_() - std::chrono::minutes(30));
    const bool total_over = total_limit != 0 && tasks > total_limit;
    bool over = total_over;
    bool full = total_limit != 0 && tasks >= total_limit;
    bool some_out = false;
    bool some_kept = false;
    bool some_empty = false;
    // Accounts that run more than they may, each once (an account under several folders is one).
    json over_accounts = json::array();
    std::set<std::string> over_seen;
    bool some_next = false;
    bool some_order = false;
    bool some_signed_out = false;
    std::set<std::string> seen_apps;
    std::map<std::string, std::string> any_next;
    std::map<std::string, std::string> usual_next;
    // How many starts ahead start_order tells.
    constexpr std::int64_t kStartOrder = 4;
    json listed = json::array();
    for (const auto& [app, tally] : applications) {
        struct Line {
            std::string pool;
            std::int64_t count = 0;
            std::int64_t limit = 0;
            const AccountPools::Pool* record = nullptr;
            std::optional<AccountPools::Linked> link;
            // Until when it is out of quota: its client said so, or the multi-account tool reads nothing left.
            std::string out_until;
            // Taken out of use by the operator: told to nobody else, and takes no task.
            bool off = false;
            // Its place in the operator's order: "first" 0, as usual 1, "last" 2.
            int rank = 1;
            // Percent left of its quota: what the multi-account tool says, else what somebody wrote down (told).
            std::optional<std::int64_t> left;
            bool told = false;
            // Put after every other account: little left, or no reading of what is left.
            bool last_resort = false;
        };
        std::vector<Line> lines;
        for (const auto& [pool, count] : tally.pools) {
            Line line;
            line.pool = pool;
            line.count = count;
            const auto record = std::ranges::find_if(records, [&](const AccountPools::Pool& entry) { return entry.app == app && entry.pool == pool; });
            line.record = record == records.end() ? nullptr : &*record;
            // Its own limit when it was given one, else the operator's number per account.
            line.limit = line.record != nullptr && line.record->limit ? *line.record->limit : pool_limit;
            line.off = line.record != nullptr && line.record->off;
            line.rank = line.record != nullptr ? AccountPools::rank_of(line.record->priority) : 1;
            const std::string key = Delivery::limit_key(app, pool);
            if (limits.contains(key)) {
                line.out_until = limits.at(key).value("until", std::string());
            }
            line.link = pools_.linked(app, pool);
            line.left = line.link ? line.link->left : std::nullopt;
            if (!line.left && line.record != nullptr) {
                line.left = AccountPools::told_left(*line.record, now);
                line.told = line.left.has_value();
            }
            // Where a multi-account tool says which accounts there are, a folder it does not
            // manage is listed only while tasks run under it or when somebody wrote about it.
            if (!line.link && pool != "default" && count == 0 && pools_.spoken_for(app) &&
                (line.record == nullptr || line.record->changed_by.empty()) && line.out_until.empty()) {
                continue;
            }
            // Deleted in the tool, and no task runs there any more: not shown, and forgotten.
            if (count == 0 && line.record != nullptr && pools_.dropped(*line.record)) {
                if (everything) {
                    forget_dropped_.emplace_back(app, pool);
                }
                continue;
            }
            // Little left, or the tool could not read what is left: used only when nothing else has room.
            const bool unread = line.link && !line.link->problem.empty() &&
                                !(line.link->problem == "stale" && line.link->left && line.link->read_at >= recent);
            if ((line.left && *line.left <= AccountPools::kLowLeft) || unread) {
                line.rank = std::max(line.rank, AccountPools::kLastResort);
                line.last_resort = true;
            }
            if (line.link && line.link->left && *line.link->left <= 0 && line.link->resets_at > now && line.link->resets_at > line.out_until) {
                line.out_until = line.link->resets_at;
            }
            // Written down as used up: out of quota until its window starts anew.
            if (line.told && *line.left <= 0 && line.record->quota_resets_at > now && line.record->quota_resets_at > line.out_until) {
                line.out_until = line.record->quota_resets_at;
            }
            lines.push_back(std::move(line));
        }
        // Accounts with a folder whose sign-in is current: an older copy of it elsewhere is not started under.
        std::set<std::string> current_sign_in;
        for (const Line& line : lines) {
            if (line.link && !line.link->key.empty() && !line.off && !line.link->no_tools && !line.link->signed_out && line.link->sign_in_until.empty()) {
                current_sign_in.insert(line.link->key);
            }
        }
        // Told in the operator's order: what is used first stands first.
        std::ranges::stable_sort(lines, {}, &Line::rank);
        // What the next task could start under, and which pool each of them is.
        std::vector<AccountPools::Candidate> candidates;
        std::vector<std::string> candidate_pools;
        // Folders that run under the same account share its quota and its limit.
        struct Shared {
            std::int64_t tasks = 0;
            std::string out_until;
            // What is kept of the account, said for any of its folders: the most of them.
            std::optional<std::int64_t> keep_percent;
            std::optional<double> keep_amount;
        };
        std::map<std::string, Shared> shared;
        for (const Line& line : lines) {
            if (line.link && !line.link->key.empty()) {
                Shared& group = shared[line.link->key];
                group.tasks += line.count;
                group.out_until = std::max(group.out_until, line.out_until);
                if (line.record != nullptr && line.record->reserve_percent) {
                    group.keep_percent = std::max(group.keep_percent.value_or(0), *line.record->reserve_percent);
                }
                if (line.record != nullptr && line.record->reserve_amount) {
                    group.keep_amount = std::max(group.keep_amount.value_or(0.0), *line.record->reserve_amount);
                }
            }
        }
        json pools = json::array();
        std::size_t out = 0;
        std::size_t kept_back = 0;
        std::size_t spent = 0;
        std::size_t in_use = 0;
        std::string earliest;
        for (Line& line : lines) {
            // Out of use: its tasks still count for the account they run under, but only the operator is told of it.
            if (line.off && !everything) {
                continue;
            }
            std::int64_t counted = line.count;
            json siblings = json::array();
            // What is kept of its quota: said for this account, else the number for every account.
            std::optional<std::int64_t> own_percent = line.record != nullptr ? line.record->reserve_percent : std::nullopt;
            std::optional<double> own_amount = line.record != nullptr ? line.record->reserve_amount : std::nullopt;
            if (line.link && !line.link->key.empty()) {
                const Shared& group = shared.at(line.link->key);
                counted = group.tasks;
                own_percent = group.keep_percent;
                own_amount = group.keep_amount;
                line.out_until = std::max(line.out_until, group.out_until);
                for (const Line& other : lines) {
                    if (&other != &line && other.link && other.link->key == line.link->key && (everything || !other.off)) {
                        siblings.push_back(other.pool);
                    }
                }
            }
            if (line.off) {
                json entry = {{"pool", line.pool},
                              {"tasks", line.count},
                              {"limit", line.limit == 0 ? json(nullptr) : json(line.limit)},
                              {"room", 0},
                              {"off", true}};
                if (line.link) {
                    if (!line.link->account.empty()) {
                        entry["account"] = line.link->account;
                    }
                    if (!line.link->key.empty()) {
                        entry["account_key"] = line.link->key;
                    }
                }
                if (!line.record->label.empty()) {
                    entry["label"] = line.record->label;
                }
                if (!line.record->priority.empty()) {
                    entry["priority"] = line.record->priority;
                }
                if (!line.record->changed_by.empty()) {
                    entry["changed_by"] = line.record->changed_by;
                    entry["changed_at"] = line.record->changed_at;
                }
                pools.push_back(std::move(entry));
                continue;
            }
            in_use += 1;
            const bool known = line.record != nullptr;
            const bool resting = known && !line.record->rest_until.empty();
            const bool is_out = !line.out_until.empty();
            const std::int64_t percent = own_percent.value_or(keep_percent);
            const double amount = own_amount.value_or(keep_amount);
            // A prepaid balance that is known to be used up: nothing can be started under it. The
            // operator who knows better (a tool that tells 0 for a key that works) says for
            // this account that nothing is kept of it: 0.
            const bool empty = !is_out && line.link && !(own_amount && *own_amount == 0.0) &&
                               AccountPools::balance_empty(line.link->balance);
            // Down to what the operator keeps of it: nothing more is started under it.
            const bool kept = !is_out && !empty && (line.link || line.told) &&
                              AccountPools::at_reserve(line.left, line.link ? std::string_view(line.link->balance) : std::string_view(), percent, amount);
            // Written down as used up, with no time it comes back: no task until somebody says more is left.
            const bool drained = !is_out && line.left && *line.left <= 0 &&
                                 (line.told || (line.link && line.link->resets_at.empty()));
            // Deleted in the multi-account tool: tasks still running there count, none is started there.
            const bool dropped = line.record != nullptr && pools_.dropped(*line.record);
            // Its folder lacks AGORA's MCP entry: a task started there could not use AGORA's tools.
            const bool toolless = line.link && line.link->no_tools;
            // The sign-in in its folder has run out: a task started there would fail at once.
            const bool signed_out = line.link && line.link->signed_out;
            if (line.limit != 0 && counted > line.limit) {
                over = true;
                const std::string key = app + "/" + (line.link && !line.link->key.empty() ? "key:" + line.link->key : line.pool);
                if (over_seen.insert(key).second && over_accounts.size() < kLoadOverAccounts) {
                    over_accounts.push_back({{"app", app}, {"pool", line.pool}, {"tasks", counted}, {"limit", line.limit}});
                }
            }
            const bool superseded = line.link && !line.link->sign_in_until.empty() && current_sign_in.contains(line.link->key);
            json entry = {{"pool", line.pool},
                          {"tasks", line.count},
                          {"limit", line.limit == 0 ? json(nullptr) : json(line.limit)},
                          // An account that rests, is out of quota or is down to what is kept takes no task, whatever its limit.
                          {"room", resting || is_out || kept || empty || drained || dropped || toolless || signed_out ? json(0) : room(line.limit, counted)}};
            if (dropped) {
                entry["dropped"] = true;
            }
            if (toolless) {
                entry["no_agora_tools"] = true;
            }
            if (signed_out) {
                entry["signed_out"] = true;
                some_signed_out = true;
            } else if (line.link && !line.link->sign_in_until.empty()) {
                entry["sign_in_until"] = line.link->sign_in_until;
            }
            if (empty) {
                entry["out_of_balance"] = true;
                spent += 1;
                some_empty = true;
            }
            if (line.record != nullptr && AccountPools::rank_of(line.record->priority) != 1) {
                entry["priority"] = line.record->priority;
            }
            if (line.last_resort) {
                entry["last_resort"] = true;
            }
            // What is kept of it, where that is more than nothing or the operator said so for this account.
            if (percent > 0 || amount > 0.0 || (everything && (own_percent || own_amount))) {
                json reserve = json::object();
                if (percent > 0 || (everything && own_percent)) {
                    reserve["percent"] = percent;
                }
                if (amount > 0.0 || (everything && own_amount)) {
                    reserve["amount"] = amount;
                }
                // Said for this account, not the number for every account.
                if (own_percent) {
                    reserve["own_percent"] = true;
                }
                if (own_amount) {
                    reserve["own_amount"] = true;
                }
                if (kept) {
                    reserve["reached"] = true;
                    kept_back += 1;
                    some_kept = true;
                }
                entry["reserve"] = std::move(reserve);
            }
            candidates.push_back({line.rank, !full && !resting && !is_out && !kept && !empty && !drained && !dropped && !toolless && !signed_out && !superseded && (line.limit == 0 || counted < line.limit),
                                  line.left, counted, line.record != nullptr ? line.record->weight.value_or(1) : 1, percent, line.limit,
                                  line.link ? line.link->key : std::string()});
            candidate_pools.push_back(line.pool);
            if (is_out) {
                entry["out_of_quota_until"] = line.out_until;
                out += 1;
                some_out = true;
                earliest = earliest.empty() ? line.out_until : std::min(earliest, line.out_until);
            }
            if (!siblings.empty()) {
                // The same account under another folder: its tasks count here too.
                entry["shares_account_with"] = std::move(siblings);
                entry["account_tasks"] = counted;
            }
            if (line.link) {
                // What the multi-account tool says about it.
                if (!line.link->account.empty()) {
                    entry["account"] = line.link->account;
                }
                if (!line.link->key.empty()) {
                    entry["account_key"] = line.link->key;
                }
                if (!line.link->plan.empty()) {
                    entry["plan"] = line.link->plan;
                }
                if (line.link->left) {
                    entry["quota"] = AccountPools::quota_view(*line.link);
                    if (!everything) {
                        // The kind of window is for the operator's eyes; whoever hands out work goes by what is left and until when.
                        entry["quota"].erase("window_minutes");
                        entry["quota"].erase("reset_credits");
                    }
                }
                if (!line.link->balance.empty()) {
                    entry["balance"] = line.link->balance;
                }
                if (!line.link->problem.empty()) {
                    // No reading of its quota: why, and when the tool last had one.
                    entry["quota_problem"] = {{"reason", line.link->problem}, {"read_at", line.link->read_at.empty() ? json(nullptr) : json(line.link->read_at)}};
                }
            }
            if (line.told) {
                // Written down by somebody, not read by a tool: when, so that whoever reads it can tell how old it is.
                const AccountPools::Pool* record = line.record;
                entry["quota"] = {{"left_percent", *line.left},
                                  {"resets_at", record->quota_resets_at.empty() || record->quota_resets_at <= now ? json(nullptr) : json(record->quota_resets_at)},
                                  {"told_at", record->quota_at}};
            }
            if (known) {
                const AccountPools::Pool* record = line.record;
                if (record->limit) {
                    entry["own_limit"] = true;
                }
                if (record->weight) {
                    entry["weight"] = *record->weight;
                }
                if (resting) {
                    entry["resting_until"] = record->rest_until;
                }
                if (!record->label.empty()) {
                    entry["label"] = record->label;
                }
                // What is written down about how it is used and started.
                json details = json::object();
                for (const auto& [field, text] : {std::pair{"note", &record->note},
                                                  std::pair{"home", &record->home},
                                                  std::pair{"launcher", &record->launcher},
                                                  std::pair{"workdir", &record->workdir}}) {
                    if (!text->empty()) {
                        details[field] = *text;
                    }
                }
                if (!details.empty()) {
                    const std::size_t bytes = details.dump().size();
                    if (everything || detail_bytes + bytes <= kLoadDetailBytes) {
                        detail_bytes += bytes;
                        entry.update(details);
                    } else {
                        // Too much for one answer: running_load with app and pool tells this account in full.
                        entry["more"] = true;
                    }
                }
                if (everything && !record->changed_by.empty()) {
                    entry["changed_by"] = record->changed_by;
                    entry["changed_at"] = record->changed_at;
                }
            }
            pools.push_back(std::move(entry));
        }
        const std::optional<std::size_t> next = AccountPools::next_of(candidates);
        some_next = some_next || (next.has_value() && candidates.size() > 1);
        // For the operator's order of applications: the next account of this one, and the
        // next that is not a reserve ("last"), which comes before another application's.
        seen_apps.insert(app);
        if (next) {
            any_next[app] = candidate_pools[*next];
            std::vector<AccountPools::Candidate> usual = candidates;
            for (AccountPools::Candidate& one : usual) {
                one.room = one.room && one.rank < 2;
            }
            if (const auto first = AccountPools::next_of(usual)) {
                usual_next[app] = candidate_pools[*first];
            }
        }
        // The accounts of the next few tasks, for whoever starts several at once: told only when
        // they are not all the same account.
        json order = json::array();
        const std::int64_t free = total_limit == 0 ? kStartOrder : std::clamp<std::int64_t>(total_limit - tasks, 0, kStartOrder);
        for (const std::size_t index : AccountPools::order_of(candidates, static_cast<std::size_t>(free))) {
            order.push_back(candidate_pools[index]);
        }
        const bool mixed = std::ranges::any_of(order, [&](const json& pool) { return pool != order.front(); });
        some_order = some_order || mixed;
        listed.push_back({{"app", app},
                          // The account the next task of this application starts under; null when none takes one now.
                          {"start_under", next ? json(candidate_pools[*next]) : json(nullptr)},
                          {"tasks", tally.tasks},
                          {"conversations", tally.conversations},
                          {"terminals", tally.terminals},
                          {"possibly_stalled", tally.stalled},
                          // Only when every account of the application is out: until the first of them is back.
                          {"out_of_quota_until", in_use != 0 && out == in_use ? json(earliest) : json(nullptr)},
                          {"accounts_out_of_quota", out},
                          // Down to what the operator keeps of their quota: they take no further task.
                          {"accounts_at_reserve", kept_back},
                          // Prepaid accounts whose balance is used up: they take no task either.
                          {"accounts_out_of_balance", spent},
                          {"pools", std::move(pools)}});
        if (mixed) {
            listed.back()["start_order"] = std::move(order);
        }
        // For the operator: the accounts the multi-account tool manages, to say which the usual one is.
        if (everything) {
            if (json known = pools_.known_accounts(app); !known.empty()) {
                const auto usual = pools_.find(app, "default");
                listed.back()["tool_accounts"] = std::move(known);
                listed.back()["main_account"] = usual && !usual->main.empty() ? json(usual->main) : json(nullptr);
            }
        }
    }
    json started_by = json::array();
    for (const auto& [name, count] : starters) {
        started_by.push_back({{"window", name}, {"tasks", count}});
    }
    std::string advice = total_limit == 0 && pool_limit == 0
                             ? "No limit is set. Keep an eye on each account's own quota."
                             : total_over ? "More tasks run than the operator allows. Start none until enough have finished."
                               : full     ? "The limit is reached. Start a task only after one has finished."
                                          : "There is room. Before each start, check that the account you start under has room too "
                                            "and does not rest.";
    if (!over_accounts.empty()) {
        advice += " Accounts listed in accounts_over_limit run more tasks than the operator allows under them: start nothing "
                  "more under those. A task started without an account's folder (home) runs under the default account.";
    }
    if (some_out) {
        advice += " An account listed with out_of_quota_until takes no task before then: start under one that has room.";
    }
    if (some_empty) {
        advice += " An account listed with out_of_balance has no prepaid balance left: start no task under it.";
    }
    if (some_signed_out) {
        advice += " An account listed with signed_out cannot run a task until the operator starts that instance in Cockpit "
                  "Tools: start none under it.";
    }
    if (some_kept) {
        advice += " An account listed with reserve.reached is down to the part of its quota the operator keeps: start no "
                  "task under it.";
    }
    if (some_next) {
        advice += " Start the next task of an application under the account its start_under names: that is the operator's "
                  "order (priority \"first\" before the others, \"last\" only when no other has room), then tasks spread by the "
                  "quota each account has left.";
    }
    if (some_order) {
        advice += " Starting several at once: take the accounts in start_order, one per task.";
    }
    // The operator's order of applications: the first that has an account with room, a
    // reserve account only when no application has another. One nothing is known of runs
    // nothing, so its usual account has room while there is room in all.
    const json order = agent_order_of(database_);
    json start_with = nullptr;
    for (const auto* pass : {&usual_next, &any_next}) {
        for (const json& entry : order) {
            const std::string app = entry.get<std::string>();
            if (pass->contains(app)) {
                start_with = {{"app", app}, {"pool", pass->at(app)}};
            } else if (!seen_apps.contains(app) && !full && pass == &usual_next) {
                start_with = {{"app", app}, {"pool", "default"}};
            }
            if (!start_with.is_null()) {
                break;
            }
        }
        if (!start_with.is_null()) {
            break;
        }
    }
    if (!order.empty()) {
        advice += start_with.is_null()
                      ? " The operator's agent_order names the applications to hand work to, but none of them takes a task now."
                      : std::format(" The operator wants work handed to the applications in agent_order, the first first: start the "
                                    "next task with {} under account \"{}\" (start_with){}.",
                                    start_with.at("app").get<std::string>(), start_with.at("pool").get<std::string>(),
                                    start_with.at("app") == "claude" ? "; your own sub-agents count as Claude" : "");
    }
    const bool adjustable = settings.at("parallel_agents_adjust").get<bool>();
    json load = {{"tasks", {{"running", tasks}, {"limit", total_limit == 0 ? json(nullptr) : json(total_limit)}, {"room", room(total_limit, tasks)}}},
            // Under one account of one application (the default one, or an instance of a multi-account tool).
            {"per_account_limit", pool_limit == 0 ? json(nullptr) : json(pool_limit)},
            {"over_limit", over},
            // Single accounts that run more than they may; empty when only the limit in all is passed, or none.
            {"accounts_over_limit", std::move(over_accounts)},
            // What is kept of every account's quota, where the operator set it: accounts at it take no task.
            {"quota_reserve", keep_percent > 0 || keep_amount > 0.0
                                  ? json{{"percent", keep_percent > 0 ? json(keep_percent) : json(nullptr)},
                                         {"amount", keep_amount > 0.0 ? json(keep_amount) : json(nullptr)}}
                                  : json(nullptr)},
            // Whether a session may tune a single account (set_account_pool), and whether any is tuned now.
            {"accounts_adjustable", adjustable},
            {"accounts_adjusted", adjusted},
            {"applications", std::move(listed)},
            {"started_by", std::move(started_by)},
            {"advice", std::move(advice)}};
    if (!order.empty()) {
        load["agent_order"] = order;
        load["start_with"] = std::move(start_with);
    }
    // Where the names and quotas of single accounts come from, for the operator.
    if (everything) {
        load["link"] = pools_.link_state();
    }
    // Google Colab on this computer, where the app that manages it is installed.
    if (json colab = colab_view(everything); !colab.is_null()) {
        load["colab"] = std::move(colab);
    }
    if (json thunder = thunder_view(everything); !thunder.is_null()) {
        load["thunder"] = std::move(thunder);
    }
    return load;
}

json ControlService::colab_use(const Session& session, const Window* window, const json& args) {
    if (text_setting(database_, "colab_sessions").value_or("1") != "1") {
        fail("COLAB_LOCKED", "the operator does not let sessions operate Colab from here; it is done at the console or in the app itself. Ask the operator.");
    }
    const std::string tool = require_string(args, "tool", 80);
    const std::string by = window != nullptr ? window->name : session.label;
    if (optional_bool(args, "changes", false)) {
        database_.transaction([&] {
            EventScope scope;
            scope.project_id = session.project_id;
            scope.actor_id = session.session_id;
            events_.append("colab.used", scope, "colab",
                           {{"tool", tool}, {"detail", optional_string(args, "detail", 200).value_or("")}, {"by", by}});
        });
    }
    // Where the service writes to this session about work it left standing: its project's shared conversation.
    json lobby = nullptr;
    for (const auto& conversation : conversations_.list_for_session(session)) {
        if (conversation.at("kind") == "lobby") {
            lobby = conversation.at("conversation_id");
            break;
        }
    }
    return {{"session_id", session.session_id},
            {"label", session.label},
            {"window", window != nullptr ? json(window->name) : json(nullptr)},
            {"conversation_id", std::move(lobby)}};
}

json ControlService::thunder_use(const Session& session, const Window* window, const json& args) {
    if (text_setting(database_, "thunder_sessions").value_or("1") != "1") {
        fail("THUNDER_LOCKED", "the operator does not let sessions operate Thunder Compute from here; it is done at the console. Ask the operator.");
    }
    const std::string tool = require_string(args, "tool", 80);
    const std::string by = window != nullptr ? window->name : session.label;
    if (optional_bool(args, "changes", false)) {
        database_.transaction([&] {
            EventScope scope;
            scope.project_id = session.project_id;
            scope.actor_id = session.session_id;
            events_.append("thunder.used", scope, "thunder",
                           {{"tool", tool}, {"detail", optional_string(args, "detail", 200).value_or("")}, {"window", by}});
        });
    }
    json lobby = nullptr;
    for (const auto& conversation : conversations_.list_for_session(session)) {
        if (conversation.at("kind") == "lobby") {
            lobby = conversation.at("conversation_id");
            break;
        }
    }
    return {{"session_id", session.session_id},
            {"label", session.label},
            {"window", window != nullptr ? json(window->name) : json(nullptr)},
            {"conversation_id", std::move(lobby)}};
}

json ControlService::place_use(const Session& session, const Window* window, const json& args) {
    const std::string what = require_string(args, "do", 32);
    const json rest = args.contains("args") ? args.at("args") : json::object();
    const auto who = [&]() -> json {
        return {{"session_id", session.session_id},
                {"label", session.label},
                {"agent_id", session.agent_id},
                {"window_id", window != nullptr ? json(window->window_id) : json(nullptr)},
                {"window", window != nullptr ? json(window->name) : json(nullptr)}};
    };
    if (what == "who") {
        return who();
    }
    if (what == "add") {
        return places_.add(&session, window, rest);
    }
    if (what == "change") {
        return places_.change(&session, window, rest);
    }
    if (what == "claim") {
        return places_.claim(session, window, rest);
    }
    if (what == "get") {
        return places_.get(rest);
    }
    if (what == "list") {
        return places_.list(&session, window, rest);
    }
    fail("INVALID_ARGUMENT", "do must be who, add, change, claim, get or list");
}

json ControlService::hpc_use(const Session& session, const Window* window, const json& args) {
    if (text_setting(database_, "hpc_sessions").value_or("1") != "1") {
        fail("HPC_LOCKED", "the operator does not let sessions use the supercomputer from here; it is done at the console. Ask the operator.");
    }
    const std::string tool = require_string(args, "tool", 80);
    const std::string by = window != nullptr ? window->name : session.label;
    if (optional_bool(args, "changes", false)) {
        database_.transaction([&] {
            EventScope scope;
            scope.project_id = session.project_id;
            scope.actor_id = session.session_id;
            events_.append("hpc.used", scope, "hpc",
                           {{"tool", tool}, {"detail", optional_string(args, "detail", 200).value_or("")}, {"window", by}});
        });
    }
    json lobby = nullptr;
    for (const auto& conversation : conversations_.list_for_session(session)) {
        if (conversation.at("kind") == "lobby") {
            lobby = conversation.at("conversation_id");
            break;
        }
    }
    return {{"session_id", session.session_id},
            {"label", session.label},
            {"window", window != nullptr ? json(window->name) : json(nullptr)},
            {"conversation_id", std::move(lobby)}};
}

namespace {

// A copy that is small whatever was handed in: few keys, short lists, short texts, little depth.
json bounded_copy(const json& value, int depth) {
    if (value.is_string()) {
        return overview_text(value, 500, "");
    }
    if (value.is_object()) {
        json copy = json::object();
        if (depth >= 5) {
            return copy;
        }
        std::size_t kept = 0;
        for (const auto& [key, entry] : value.items()) {
            if (key.size() > 40 || ++kept > 32) {
                continue;
            }
            copy[key] = bounded_copy(entry, depth + 1);
        }
        return copy;
    }
    if (value.is_array()) {
        json copy = json::array();
        if (depth >= 5) {
            return copy;
        }
        for (const auto& entry : value) {
            if (copy.size() >= 48) {
                break;
            }
            copy.push_back(bounded_copy(entry, depth + 1));
        }
        return copy;
    }
    return value;
}

}  // namespace

json ControlService::colab_state(const json& args) {
    if (!args.is_object() || !args.contains("app") || !args.at("app").is_object()) {
        fail("INVALID_ARGUMENT", "how Colab stands is an object with app");
    }
    json kept = bounded_copy(args, 0);
    if (kept.dump().size() > kMaxColabBytes) {
        // The lists are what grows: without them the rest still says how things stand.
        kept.erase("runtimes");
        kept.erase("jobs");
        kept["cut"] = true;
    }
    colab_ = std::move(kept);
    colab_at_ = clock_();
    load_at_ = {};
    return {{"kept", true}, {"bytes", colab_.dump().size()}};
}

bool ControlService::overtaken(std::string_view app, std::string_view pool, std::string_view said_at) {
    const auto known = pools_.linked(app, pool.empty() ? std::string_view("default") : pool);
    return known && known->problem.empty() && known->left && *known->left > 0 && !known->read_at.empty() &&
           !said_at.empty() && known->read_at > said_at;
}

json ControlService::thunder_state(const json& args) {
    if (!args.is_object()) {
        fail("INVALID_ARGUMENT", "how Thunder Compute stands is an object");
    }
    if (args.dump().size() > kMaxThunderBytes) {
        fail("INVALID_ARGUMENT", "Thunder state is at most 16384 bytes");
    }
    json kept = bounded_copy(args, 0);
    if (kept.dump().size() > kMaxThunderBytes) {
        fail("INVALID_ARGUMENT", "Thunder state is at most 16384 bytes");
    }
    thunder_ = std::move(kept);
    thunder_at_ = clock_();
    load_at_ = {};
    return {{"kept", true}, {"bytes", thunder_.dump().size()}};
}

json ControlService::colab_view(bool everything) {
    if (!colab_.is_object() || clock_() - colab_at_ >= std::chrono::seconds(kColabSeconds)) {
        return nullptr;
    }
    const json& app = colab_.at("app");
    if (!app.contains("installed") || !app.at("installed").is_boolean() || !app.at("installed").get<bool>()) {
        return nullptr;
    }
    json view = colab_;
    view["sessions_may_use"] = text_setting(database_, "colab_sessions").value_or("1") == "1";
    if (!everything) {
        // The short form: how many runtimes of which hardware; colab_status lists them.
        if (view.contains("runtimes") && view.at("runtimes").is_array()) {
            json by_hardware = json::object();
            for (const auto& runtime : view.at("runtimes")) {
                const std::string hardware = runtime.is_object() && runtime.contains("hardware") && runtime.at("hardware").is_string() ? runtime.at("hardware").get<std::string>() : std::string("?");
                by_hardware[hardware] = by_hardware.value(hardware, 0) + 1;
            }
            view["runtimes_by_hardware"] = std::move(by_hardware);
            view.erase("runtimes");
        }
        // How the balance went and who did what lately is the operator's to look at.
        view.erase("recent");
        if (view.contains("accounts") && view.at("accounts").is_array()) {
            for (auto& account : view.at("accounts")) {
                if (account.is_object()) {
                    account.erase("trend");
                }
            }
        }
        view["note"] = "colab_status reads this anew and lists every runtime; colab_call, colab_grab and colab_keep_alive operate it; colab_auth signs a runtime in to Google Drive.";
    }
    return view;
}

json ControlService::thunder_view(bool everything) {
    if (!thunder_.is_object() || clock_() - thunder_at_ >= std::chrono::seconds(kThunderSeconds)) {
        return nullptr;
    }
    const bool ready = thunder_.value("ready", false);
    const std::int64_t instances = thunder_.value("instances", 0);
    if (!ready && instances == 0) {
        return nullptr;
    }
    json view = thunder_;
    view["sessions_may_use"] = text_setting(database_, "thunder_sessions").value_or("1") == "1";
    if (!everything) {
        view.erase("by_instance");
        view["note"] = "thunder_status lists instances; thunder_call creates, runs on and deletes them within the operator's limits.";
    }
    return view;
}

json ControlService::settings_view() {
    const MessageLimits limits = message_limits(database_);
    return {{"open_mode", open_mode(database_)},
            {"message_rate_per_minute", limits.per_minute},
            {"message_rate_per_hour", limits.per_hour},
            {"duplicate_window_seconds", limits.duplicate_window_seconds},
            {"urgent_per_hour", limits.urgent_per_hour},
            // Whether a route that stopped working is announced with a system notification.
            {"alerts_enabled", text_setting(database_, "alerts_enabled").value_or("1") == "1"},
            // Whether sessions may operate Colab on this computer through the service.
            {"colab_sessions", text_setting(database_, "colab_sessions").value_or("1") == "1"},
            // Whether sessions may operate Thunder Compute through the service.
            {"thunder_sessions", text_setting(database_, "thunder_sessions").value_or("1") == "1"},
            // Whether sessions may submit to the supercomputer through the service.
            {"hpc_sessions", text_setting(database_, "hpc_sessions").value_or("1") == "1"},
            // Whether Colab Playground and Cockpit Tools are started with the service, where installed.
            {"autostart_colab", text_setting(database_, "autostart_colab").value_or("1") == "1"},
            {"autostart_cockpit", text_setting(database_, "autostart_cockpit").value_or("1") == "1"},
            // Standing rules the operator set for every session, and when they last changed.
            {"shared_rules", text_setting(database_, "shared_rules").value_or("")},
            {"shared_rules_at", text_setting(database_, "shared_rules_at").value_or("")},
            // Whether the console shows faces or monograms, and what it calls the operator ("" is the default).
            {"avatars_enabled", text_setting(database_, "avatars_enabled").value_or("1") == "1"},
            {"operator_name", text_setting(database_, "operator_name").value_or("")},
            // Whether sessions may compact conversations (digest, keep, drop) by themselves.
            {"agent_compact", text_setting(database_, "agent_compact").value_or("1") == "1"},
            // Whether what a session says to everybody in the lobby is put in front of every
            // conversation by its hook (off), or only of those that chose a name (on).
            {"quiet_lobby", text_setting(database_, "quiet_lobby").value_or("0") == "1"},
            // Whether a session opens the channel of a task by itself (on), or the operator decides
            // each proposal (off).
            {"agent_channels", text_setting(database_, "agent_channels").value_or("1") == "1"},
            {"grok_bot_id", text_setting(database_, "grok_bot_id").value_or("")},
            // How many command-line tasks may run at once: in all, and under one account. 0 is no limit.
            {"parallel_limit_total", std::stoll(text_setting(database_, "parallel_limit_total").value_or(std::to_string(kDefaultParallelTotal)))},
            {"parallel_limit_per_pool", std::stoll(text_setting(database_, "parallel_limit_per_pool").value_or(std::to_string(kDefaultParallelPerPool)))},
            // Whether sessions may tune single accounts within these limits.
            {"parallel_agents_adjust", text_setting(database_, "parallel_agents_adjust").value_or("1") == "1"},
            // What is kept of every account's quota: percent of its quota window, amount of a prepaid balance. 0 keeps nothing.
            {"quota_reserve_percent", std::stoll(text_setting(database_, "quota_reserve_percent").value_or("0"))},
            {"quota_reserve_amount", AccountPools::amount_of(std::stod(text_setting(database_, "quota_reserve_amount").value_or("0")))},
            // Which applications work goes to first, the preferred first; empty when the operator said nothing.
            {"agent_order", agent_order_of(database_)},
            // What is moved to the archive after how long, and what the last tidying did.
            {"tidy", tidy_.view()}};
}

json ControlService::tidy_when_due() {
    const std::lock_guard lock(mutex_);
    const auto now = std::chrono::steady_clock::now();
    if (!tidy_more_ && now < tidy_next_look_) {
        return nullptr;
    }
    const bool continuing = tidy_more_;
    tidy_more_ = false;
    tidy_next_look_ = now + std::chrono::minutes(10);
    json done = tidy_.run(false, continuing);
    tidy_more_ = done.is_object() && done.value("more", false);
    return done;
}

// The name the tunnel asks for when the operator gave none: this installation's own, once made and kept.
std::string ControlService::remote_default_domain() {
    if (const auto known = text_setting(database_, "remote_default_domain")) {
        return *known;
    }
    const std::string made = "agora-" + random_hex(3) + ".ngrok.app";
    store_text_setting(database_, "remote_default_domain", made);
    return made;
}

json ControlService::remote_view() {
    const auto optional = [&](std::string_view key) {
        const auto value = text_setting(database_, key);
        return value ? json(*value) : json(nullptr);
    };
    return {{"enabled", text_setting(database_, "remote_enabled").value_or("0") == "1"},
            {"has_authtoken", text_setting(database_, "remote_authtoken").has_value()},
            {"domain", optional("remote_domain")},
            {"default_domain", remote_default_domain()},
            {"domain_fallback", text_setting(database_, "remote_domain_fallback").has_value()},
            {"state", text_setting(database_, "remote_state").value_or("stopped")},
            {"public_url", optional("remote_url")},
            {"detail", optional("remote_detail")},
            {"component", text_setting(database_, "remote_component").value_or("missing")},
            {"component_detail", optional("remote_component_detail")}};
}

json ControlService::operator_status(bool remote) {
    const std::lock_guard lock(mutex_);
    return operator_.status(remote);
}

json ControlService::operator_login(const json& args, bool remote) {
    const std::lock_guard lock(mutex_);
    return operator_.login(args, remote);
}

json ControlService::operator_account(const json& args, std::string_view authority, bool remote) {
    const std::lock_guard lock(mutex_);
    return operator_.set(args, authority, remote);
}

std::optional<std::string> ControlService::operator_check(std::string_view token) {
    const std::lock_guard lock(mutex_);
    return operator_.check(token);
}

void ControlService::operator_logout(std::string_view token, bool all) {
    const std::lock_guard lock(mutex_);
    if (all) {
        operator_.logout_all();
    } else {
        operator_.logout(token);
    }
}

json ControlService::operator_view() {
    const std::lock_guard lock(mutex_);
    return operator_.view();
}

json ControlService::events_after(std::int64_t after, std::int64_t limit) {
    const std::lock_guard lock(mutex_);
    return {{"events", events_.read_after(after, limit)}, {"watermark", events_.watermark()}};
}

int ControlService::schema_version() {
    const std::lock_guard lock(mutex_);
    return database_.schema_version();
}

}  // namespace acm
