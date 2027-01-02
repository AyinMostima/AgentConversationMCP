#include "database.hpp"

#include <iterator>
#include <stdexcept>

namespace acm {

namespace {

[[noreturn]] void throw_sqlite(sqlite3* connection, const char* operation) {
    throw std::runtime_error(std::string("SQLite ") + operation + " failed: " + sqlite3_errmsg(connection));
}

// Ordered, append-only migrations tracked by PRAGMA user_version. Never edit
// or reorder an applied entry; add a new one so existing data migrates forward.
constexpr const char* kMigrations[] = {
    // 001 - projects, logical agents and paired session instances.
    R"sql(
    CREATE TABLE projects (
        project_id  TEXT PRIMARY KEY,
        name        TEXT NOT NULL,
        root_path   TEXT,
        created_at  TEXT NOT NULL
    );
    CREATE TABLE agents (
        agent_id      TEXT PRIMARY KEY,
        provider      TEXT NOT NULL,
        client_kind   TEXT NOT NULL,
        display_name  TEXT NOT NULL,
        created_at    TEXT NOT NULL
    );
    CREATE TABLE agent_sessions (
        session_id           TEXT PRIMARY KEY,
        agent_id             TEXT NOT NULL REFERENCES agents(agent_id),
        project_id           TEXT NOT NULL REFERENCES projects(project_id),
        label                TEXT NOT NULL,
        token_hash           TEXT NOT NULL UNIQUE,
        status               TEXT NOT NULL
            CHECK (status IN ('pending', 'requested', 'active', 'revoked', 'expired')),
        binding_version      INTEGER NOT NULL DEFAULT 1,
        pairing_expires_at   TEXT NOT NULL,
        claimed_client_kind  TEXT,
        claimed_cwd          TEXT,
        claimed_run_id       TEXT,
        external_session_id  TEXT,
        created_at           TEXT NOT NULL,
        requested_at         TEXT,
        approved_at          TEXT,
        revoked_at           TEXT,
        last_seen_at         TEXT
    );
    CREATE INDEX idx_agent_sessions_project ON agent_sessions(project_id, status);
    CREATE TABLE events (
        event_id         INTEGER PRIMARY KEY AUTOINCREMENT,
        schema_version   INTEGER NOT NULL,
        event_type       TEXT NOT NULL,
        occurred_at      TEXT NOT NULL,
        project_id       TEXT,
        conversation_id  TEXT,
        actor_id         TEXT,
        correlation_id   TEXT,
        entity_id        TEXT,
        payload          TEXT NOT NULL
    );
    )sql",
    // 002 - task conversations and which session instances may read or write them.
    R"sql(
    CREATE TABLE conversations (
        conversation_id  TEXT PRIMARY KEY,
        project_id       TEXT NOT NULL REFERENCES projects(project_id),
        task_code        TEXT NOT NULL,
        title            TEXT NOT NULL,
        purpose          TEXT,
        status           TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'archived')),
        config_version   INTEGER NOT NULL DEFAULT 1,
        next_seq         INTEGER NOT NULL DEFAULT 1,
        created_at       TEXT NOT NULL,
        UNIQUE (project_id, task_code)
    );
    CREATE TABLE conversation_members (
        conversation_id  TEXT NOT NULL REFERENCES conversations(conversation_id),
        session_id       TEXT NOT NULL REFERENCES agent_sessions(session_id),
        role             TEXT NOT NULL,
        can_read         INTEGER NOT NULL,
        can_write        INTEGER NOT NULL,
        added_at         TEXT NOT NULL,
        removed_at       TEXT,
        PRIMARY KEY (conversation_id, session_id)
    );
    CREATE INDEX idx_conversation_members_session ON conversation_members(session_id, removed_at);
    )sql",
    // 003 - messages with a per-conversation sequence and one receipt row per recipient.
    R"sql(
    CREATE TABLE messages (
        message_id           TEXT PRIMARY KEY,
        conversation_id      TEXT NOT NULL REFERENCES conversations(conversation_id),
        seq                  INTEGER NOT NULL,
        sender_kind          TEXT NOT NULL CHECK (sender_kind IN ('agent', 'operator', 'system')),
        sender_session_id    TEXT REFERENCES agent_sessions(session_id),
        kind                 TEXT NOT NULL
            CHECK (kind IN ('message', 'handoff', 'progress', 'artifact', 'decision', 'system')),
        body                 TEXT NOT NULL,
        payload              TEXT,
        reply_to_message_id  TEXT REFERENCES messages(message_id),
        directed             INTEGER NOT NULL,
        idempotency_key      TEXT,
        request_hash         TEXT,
        created_at           TEXT NOT NULL,
        UNIQUE (conversation_id, seq)
    );
    CREATE UNIQUE INDEX idx_messages_idempotency
        ON messages(sender_kind, COALESCE(sender_session_id, ''), idempotency_key)
        WHERE idempotency_key IS NOT NULL;
    CREATE TABLE message_recipients (
        message_id       TEXT NOT NULL REFERENCES messages(message_id),
        session_id       TEXT NOT NULL REFERENCES agent_sessions(session_id),
        status           TEXT NOT NULL CHECK (status IN ('available', 'read', 'acknowledged')),
        read_at          TEXT,
        acknowledged_at  TEXT,
        PRIMARY KEY (message_id, session_id)
    );
    CREATE INDEX idx_message_recipients_inbox ON message_recipients(session_id, status);
    )sql",
    // 004 - progress reports and artifact references attached to timeline messages.
    R"sql(
    CREATE TABLE artifact_refs (
        artifact_id           TEXT PRIMARY KEY,
        conversation_id       TEXT NOT NULL REFERENCES conversations(conversation_id),
        project_id            TEXT NOT NULL REFERENCES projects(project_id),
        publisher_session_id  TEXT NOT NULL REFERENCES agent_sessions(session_id),
        message_id            TEXT NOT NULL REFERENCES messages(message_id),
        name                  TEXT NOT NULL,
        format                TEXT,
        direction             TEXT NOT NULL CHECK (direction IN ('input', 'output')),
        relative_path         TEXT NOT NULL,
        sha256                TEXT NOT NULL,
        size_bytes            INTEGER NOT NULL,
        row_count             INTEGER,
        unit                  TEXT,
        timezone              TEXT,
        summary               TEXT,
        version               INTEGER NOT NULL,
        created_at            TEXT NOT NULL
    );
    CREATE INDEX idx_artifact_refs_conversation ON artifact_refs(conversation_id, relative_path, version);
    CREATE TABLE progress_events (
        progress_id      TEXT PRIMARY KEY,
        message_id       TEXT NOT NULL REFERENCES messages(message_id),
        conversation_id  TEXT NOT NULL REFERENCES conversations(conversation_id),
        session_id       TEXT NOT NULL REFERENCES agent_sessions(session_id),
        stage            TEXT NOT NULL,
        run_state        TEXT NOT NULL
            CHECK (run_state IN ('running', 'waiting', 'completed', 'failed', 'cancelled')),
        source           TEXT NOT NULL
            CHECK (source IN ('agent_reported', 'adapter_observed', 'command_measured')),
        percent          REAL,
        count_done       INTEGER,
        count_total      INTEGER,
        summary          TEXT NOT NULL,
        created_at       TEXT NOT NULL
    );
    CREATE TABLE message_artifacts (
        message_id   TEXT NOT NULL REFERENCES messages(message_id),
        artifact_id  TEXT NOT NULL REFERENCES artifact_refs(artifact_id),
        PRIMARY KEY (message_id, artifact_id)
    );
    )sql",
    // 005 - collaboration surface: a goal per conversation, a shared task board,
    // per-member read cursors, forwarded-message provenance and agent proposals
    // for new conversations that an operator must approve.
    R"sql(
    ALTER TABLE conversations ADD COLUMN goal TEXT;
    ALTER TABLE conversations ADD COLUMN goal_updated_at TEXT;
    ALTER TABLE conversation_members ADD COLUMN read_seq INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE messages ADD COLUMN forwarded_from TEXT REFERENCES messages(message_id);
    CREATE TABLE tasks (
        task_id              TEXT PRIMARY KEY,
        conversation_id      TEXT NOT NULL REFERENCES conversations(conversation_id),
        number               INTEGER NOT NULL,
        title                TEXT NOT NULL,
        detail               TEXT,
        status               TEXT NOT NULL
            CHECK (status IN ('todo', 'doing', 'blocked', 'done', 'cancelled')),
        assignee_session_id  TEXT REFERENCES agent_sessions(session_id),
        created_by           TEXT REFERENCES agent_sessions(session_id),
        updated_by           TEXT REFERENCES agent_sessions(session_id),
        note                 TEXT,
        version              INTEGER NOT NULL DEFAULT 1,
        created_at           TEXT NOT NULL,
        updated_at           TEXT NOT NULL,
        UNIQUE (conversation_id, number)
    );
    CREATE INDEX idx_tasks_conversation ON tasks(conversation_id, status);
    CREATE TABLE conversation_proposals (
        proposal_id          TEXT PRIMARY KEY,
        project_id           TEXT NOT NULL REFERENCES projects(project_id),
        proposer_session_id  TEXT NOT NULL REFERENCES agent_sessions(session_id),
        task_code            TEXT NOT NULL,
        title                TEXT NOT NULL,
        purpose              TEXT,
        goal                 TEXT,
        member_session_ids   TEXT NOT NULL,
        status               TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
        conversation_id      TEXT REFERENCES conversations(conversation_id),
        created_at           TEXT NOT NULL,
        decided_at           TEXT
    );
    )sql",
    // 006 - default interconnection: installation settings, the kind of a
    // conversation (topic, lobby, direct) and whether a session takes part.
    R"sql(
    CREATE TABLE settings (
        key    TEXT PRIMARY KEY,
        value  TEXT NOT NULL
    );
    ALTER TABLE conversations ADD COLUMN kind TEXT NOT NULL DEFAULT 'topic'
        CHECK (kind IN ('topic', 'lobby', 'direct'));
    ALTER TABLE agent_sessions ADD COLUMN linked INTEGER NOT NULL DEFAULT 1;
    )sql",
    // 007 - why a membership ended, so only what the link switch took away is
    // given back by it; service-opened conversations move to the reserved "@"
    // codes; read cursors that were pushed past the end are pulled back.
    R"sql(
    ALTER TABLE conversation_members ADD COLUMN removed_reason TEXT;
    UPDATE conversations SET task_code = '@lobby' WHERE kind = 'lobby';
    UPDATE conversations SET task_code = '@dm-' || lower(substr(task_code, 4)) WHERE kind = 'direct';
    UPDATE conversation_members SET read_seq = MIN(read_seq,
        (SELECT c.next_seq - 1 FROM conversations c WHERE c.conversation_id = conversation_members.conversation_id));
    )sql",
    // 008 - bot control: requests one session queues for the session that hosts
    // bots, and when a session last listened for them.
    R"sql(
    CREATE TABLE bot_requests (
        request_id            TEXT PRIMARY KEY,
        project_id            TEXT NOT NULL REFERENCES projects(project_id),
        requester_session_id  TEXT NOT NULL REFERENCES agent_sessions(session_id),
        host_session_id       TEXT NOT NULL REFERENCES agent_sessions(session_id),
        action                TEXT NOT NULL,
        bot                   TEXT,
        text                  TEXT,
        status                TEXT NOT NULL CHECK (status IN ('held', 'queued', 'taken', 'done', 'failed', 'rejected')),
        hold_reason           TEXT,
        result                TEXT,
        idempotency_key       TEXT NOT NULL,
        seen_by_requester     INTEGER NOT NULL DEFAULT 0,
        created_at            TEXT NOT NULL,
        taken_at              TEXT,
        finished_at           TEXT,
        UNIQUE (requester_session_id, idempotency_key)
    );
    CREATE INDEX bot_requests_by_host ON bot_requests (host_session_id, status, created_at);
    CREATE INDEX bot_requests_by_requester ON bot_requests (requester_session_id, created_at);
    ALTER TABLE agent_sessions ADD COLUMN host_seen_at TEXT;
    CREATE INDEX messages_by_sender_time ON messages (sender_session_id, created_at);
    )sql",
    // 009 - wake hooks: where to signal a session that work is waiting, and what
    // became of each signal.
    R"sql(
    CREATE TABLE wake_hooks (
        session_id       TEXT PRIMARY KEY REFERENCES agent_sessions(session_id),
        url              TEXT NOT NULL,
        key              TEXT NOT NULL,
        enabled          INTEGER NOT NULL DEFAULT 1,
        test_requested   INTEGER NOT NULL DEFAULT 0,
        last_attempt_at  TEXT,
        last_status      TEXT,
        last_detail      TEXT,
        last_ok_at       TEXT
    );
    CREATE TABLE wake_attempts (
        attempt_id   INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id   TEXT NOT NULL REFERENCES agent_sessions(session_id),
        created_at   TEXT NOT NULL,
        reason       TEXT NOT NULL,
        status       TEXT NOT NULL,
        http_status  INTEGER,
        detail       TEXT
    );
    CREATE INDEX wake_attempts_by_session ON wake_attempts (session_id, created_at);
    )sql",
    // 010 - delivery through a wake hook: whether the signal carries the waiting
    // instructions themselves, and which signal carried a request.
    R"sql(
    ALTER TABLE wake_hooks ADD COLUMN include_text INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE bot_requests ADD COLUMN delivery_attempt_id INTEGER;
    )sql",
    // 011 - a session may be exempt from the flood limits (the bot host is, by
    // default), and each bridge reports how many tools it offers so a client
    // that still runs an older bridge can be recognised.
    R"sql(
    ALTER TABLE agent_sessions ADD COLUMN rate_exempt INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE agent_sessions ADD COLUMN bridge_tools INTEGER;
    UPDATE agent_sessions SET rate_exempt = 1 WHERE agent_id = 'agt_grok';
    )sql",
    // 012 - what a wake signal has already announced, by row position rather than
    // by time, so work created in the same instant as a signal is neither missed
    // nor announced twice.
    R"sql(
    ALTER TABLE wake_hooks ADD COLUMN seen_request_rowid INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE wake_hooks ADD COLUMN seen_message_rowid INTEGER NOT NULL DEFAULT 0;
    )sql",
    // 013 - delivery into a client's own conversation: messages may be marked
    // urgent; each session records when its client last ran one of our hooks and
    // what those hooks have already put in front of the model; and what became of
    // every urgent delivery.
    R"sql(
    ALTER TABLE messages ADD COLUMN urgent INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE agent_sessions ADD COLUMN urgent_dispatch INTEGER NOT NULL DEFAULT 1;
    CREATE TABLE client_hooks (
        session_id      TEXT PRIMARY KEY REFERENCES agent_sessions(session_id),
        client          TEXT NOT NULL DEFAULT '',
        event           TEXT NOT NULL,
        seen_at         TEXT NOT NULL,
        client_session  TEXT,
        cwd             TEXT,
        runs            INTEGER NOT NULL DEFAULT 0,
        shown_rowid     INTEGER NOT NULL DEFAULT 0,
        urgent_rowid    INTEGER NOT NULL DEFAULT 0,
        watch_seen_at   TEXT,
        watch_session   TEXT
    );
    CREATE TABLE deliveries (
        delivery_id  INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id   TEXT NOT NULL REFERENCES agent_sessions(session_id),
        created_at   TEXT NOT NULL,
        route        TEXT NOT NULL CHECK (route IN ('start', 'prompt', 'stop', 'watch', 'command')),
        status       TEXT NOT NULL CHECK (status IN ('running', 'ok', 'failed')),
        upto_rowid   INTEGER NOT NULL,
        messages     INTEGER NOT NULL,
        urgent       INTEGER NOT NULL,
        detail       TEXT
    );
    CREATE INDEX deliveries_by_session ON deliveries (session_id, created_at);
    )sql",
    // 014 - telling an out-of-date bridge from a current one: which sessions
    // come through a bridge at all (they registered themselves), and which
    // version of the tool contract that bridge offered when it started. A bridge
    // from before these columns reports neither.
    R"sql(
    ALTER TABLE agent_sessions ADD COLUMN self_enrolled INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE agent_sessions ADD COLUMN bridge_contract INTEGER;
    UPDATE agent_sessions SET self_enrolled = 1 WHERE session_id IN (
        SELECT entity_id FROM events WHERE event_type = 'pairing.created' AND payload LIKE '%"self_enrolled":true%');
    )sql",
    // 015 - windows: the single conversations of a client application. What the
    // hooks remember moves from one row per session to one row per window, a
    // message records which window wrote it and which windows it is meant for,
    // and each window keeps its own read cursor.
    R"sql(
    CREATE TABLE windows (
        window_id       TEXT PRIMARY KEY,
        session_id      TEXT NOT NULL REFERENCES agent_sessions(session_id),
        client          TEXT NOT NULL DEFAULT '',
        client_session  TEXT NOT NULL,
        name            TEXT NOT NULL,
        cwd             TEXT,
        event           TEXT NOT NULL,
        seen_at         TEXT NOT NULL,
        runs            INTEGER NOT NULL DEFAULT 0,
        hooked          INTEGER NOT NULL DEFAULT 0,
        shown_rowid     INTEGER NOT NULL DEFAULT 0,
        urgent_rowid    INTEGER NOT NULL DEFAULT 0,
        watch_seen_at   TEXT,
        watch_id        TEXT,
        addressable     INTEGER NOT NULL DEFAULT 1,
        created_at      TEXT NOT NULL,
        UNIQUE (session_id, client_session)
    );
    CREATE INDEX windows_by_session ON windows (session_id, seen_at);
    CREATE TABLE window_cursors (
        window_id        TEXT NOT NULL REFERENCES windows(window_id),
        conversation_id  TEXT NOT NULL REFERENCES conversations(conversation_id),
        read_seq         INTEGER NOT NULL,
        PRIMARY KEY (window_id, conversation_id)
    );
    CREATE TABLE message_windows (
        message_id  TEXT NOT NULL REFERENCES messages(message_id),
        window_id   TEXT NOT NULL REFERENCES windows(window_id),
        PRIMARY KEY (message_id, window_id)
    );
    ALTER TABLE messages ADD COLUMN author_window_id TEXT;
    ALTER TABLE deliveries ADD COLUMN window_id TEXT;
    INSERT INTO windows (window_id, session_id, client, client_session, name, cwd, event, seen_at, runs, hooked,
                         shown_rowid, urgent_rowid, watch_seen_at, watch_id, created_at)
        SELECT 'win_' || lower(hex(randomblob(16))), session_id, client, client_session,
               CASE WHEN client = '' THEN 'window' ELSE client END || '-' || lower(hex(randomblob(2))), cwd, event, seen_at,
               runs, 1, shown_rowid, urgent_rowid, watch_seen_at, watch_session, seen_at
        FROM client_hooks WHERE client_session IS NOT NULL;
    INSERT INTO window_cursors (window_id, conversation_id, read_seq)
        SELECT w.window_id, cm.conversation_id, cm.read_seq FROM windows w
        JOIN conversation_members cm ON cm.session_id = w.session_id WHERE cm.removed_at IS NULL;
    )sql",
    // 016 - a bridge that takes the tool list from the running service instead of
    // carrying its own copy: such a bridge never has to be restarted for new tools.
    R"sql(
    ALTER TABLE agent_sessions ADD COLUMN bridge_relay INTEGER NOT NULL DEFAULT 0;
    )sql",
    // 017 - a start that found no conversation to continue is "skipped", not
    // "failed": the route works, the conversation was simply not there any more
    // (a helper thread its client never stored, or one that was deleted). The
    // check on the column cannot be changed in place, so the table is rebuilt.
    R"sql(
    CREATE TABLE deliveries_next (
        delivery_id  INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id   TEXT NOT NULL REFERENCES agent_sessions(session_id),
        created_at   TEXT NOT NULL,
        route        TEXT NOT NULL CHECK (route IN ('start', 'prompt', 'stop', 'watch', 'command')),
        status       TEXT NOT NULL CHECK (status IN ('running', 'ok', 'failed', 'skipped')),
        upto_rowid   INTEGER NOT NULL,
        messages     INTEGER NOT NULL,
        urgent       INTEGER NOT NULL,
        detail       TEXT,
        window_id    TEXT
    );
    INSERT INTO deliveries_next (delivery_id, session_id, created_at, route, status, upto_rowid, messages, urgent, detail, window_id)
        SELECT delivery_id, session_id, created_at, route,
               CASE WHEN status = 'failed' AND (detail LIKE '%no rollout found%' OR detail LIKE '%thread not found%'
                                                OR detail LIKE '%unknown thread%' OR detail LIKE '%session not found%')
                    THEN 'skipped' ELSE status END,
               upto_rowid, messages, urgent, detail, window_id
        FROM deliveries;
    DROP TABLE deliveries;
    ALTER TABLE deliveries_next RENAME TO deliveries;
    CREATE INDEX deliveries_by_session ON deliveries (session_id, created_at);
    )sql",
    // 018 - where a delivery started: together with upto_rowid it says which
    // messages a route put in front of a window, so that an urgent message that
    // woke a window is not listed for it a second time by the next prompt.
    R"sql(
    ALTER TABLE deliveries ADD COLUMN from_rowid INTEGER;
    CREATE INDEX deliveries_by_window ON deliveries (window_id, route);
    )sql",
    // 019 - a command that only hands a message to a running application (it does
    // not run the turn itself) proves nothing about a turn having started: such a
    // delivery waits for a sign of life from the window, and is tried another way
    // when none comes.
    R"sql(
    ALTER TABLE deliveries ADD COLUMN unconfirmed INTEGER;
    )sql",
    // 020 - a window that was taken from its client's own record of conversations
    // and has not been heard of by itself yet. It can be addressed and woken by
    // name; it is not woken by a message to everybody.
    R"sql(
    ALTER TABLE windows ADD COLUMN imported INTEGER NOT NULL DEFAULT 0;
    )sql",
    // 021 - handing a message to a client can take more than one step (put it in
    // the conversation's queue, then have the application open the conversation):
    // which step a delivery was. deliveries.unconfirmed now holds how many seconds
    // a sign of life may take, instead of a flag.
    R"sql(
    ALTER TABLE deliveries ADD COLUMN attempt INTEGER NOT NULL DEFAULT 0;
    UPDATE deliveries SET unconfirmed = 90 WHERE unconfirmed = 1;
    )sql",
    // 022 - which version of the operator's shared rules a window was last shown,
    // so that each window is told them once, and again when they change.
    R"sql(
    ALTER TABLE windows ADD COLUMN rules_seen TEXT;
    )sql",
    // 023 - the title a client itself shows for a conversation, beside the name the
    // window is addressed by: with it another session can tell what a window is for.
    R"sql(
    ALTER TABLE windows ADD COLUMN title TEXT;
    )sql",
    // 024 - a delivery that went to a stand-in says so, instead of forgetting where
    // it started: when the stand-in's turn fails later, the window can be started
    // again for the same messages.
    R"sql(
    ALTER TABLE deliveries ADD COLUMN stand_in INTEGER NOT NULL DEFAULT 0;
    UPDATE deliveries SET stand_in = 1 WHERE route = 'command' AND from_rowid IS NULL AND detail LIKE '%stand-in%';
    )sql",
    // 025 - a digest: what a conversation said up to some message, written by one of
    // its members. A reader that is behind gets the digest in place of the messages
    // it covers, so that catching up does not cost a context full of history. Each
    // window notes which digest it was shown.
    R"sql(
    ALTER TABLE conversations ADD COLUMN digest TEXT;
    ALTER TABLE conversations ADD COLUMN digest_seq INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE conversations ADD COLUMN digest_at TEXT;
    ALTER TABLE conversations ADD COLUMN digest_by TEXT;
    ALTER TABLE window_cursors ADD COLUMN digest_seen INTEGER NOT NULL DEFAULT 0;
    )sql",
    // 026 - compacting: what of a conversation is read into a reader's context. A
    // message can be kept (1: it stays in front of readers although a digest covers
    // its time), dropped (-1: it is no longer put in front of anybody; it stays in
    // the history) or resolved (-2: the same, because it was dealt with). 0 is the
    // ordinary case.
    R"sql(
    ALTER TABLE messages ADD COLUMN context INTEGER NOT NULL DEFAULT 0;
    )sql",
    // 027 - a delivery in the middle of a turn, after a tool call of the
    // conversation ("tool"). The check on the route cannot be changed in place,
    // so the table is rebuilt once more.
    R"sql(
    CREATE TABLE deliveries_next (
        delivery_id  INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id   TEXT NOT NULL REFERENCES agent_sessions(session_id),
        created_at   TEXT NOT NULL,
        route        TEXT NOT NULL CHECK (route IN ('start', 'prompt', 'stop', 'watch', 'command', 'tool')),
        status       TEXT NOT NULL CHECK (status IN ('running', 'ok', 'failed', 'skipped')),
        upto_rowid   INTEGER NOT NULL,
        messages     INTEGER NOT NULL,
        urgent       INTEGER NOT NULL,
        detail       TEXT,
        window_id    TEXT,
        from_rowid   INTEGER,
        unconfirmed  INTEGER,
        attempt      INTEGER NOT NULL DEFAULT 0,
        stand_in     INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO deliveries_next (delivery_id, session_id, created_at, route, status, upto_rowid, messages, urgent, detail,
                                 window_id, from_rowid, unconfirmed, attempt, stand_in)
        SELECT delivery_id, session_id, created_at, route, status, upto_rowid, messages, urgent, detail,
               window_id, from_rowid, unconfirmed, attempt, stand_in
        FROM deliveries;
    DROP TABLE deliveries;
    ALTER TABLE deliveries_next RENAME TO deliveries;
    CREATE INDEX deliveries_by_session ON deliveries (session_id, created_at);
    CREATE INDEX deliveries_by_window ON deliveries (window_id, route);
    )sql",
    // 028 - every digest a conversation was given, not only the one in use. The
    // conversation's own digest columns stay the one readers get; the operator can
    // put an earlier one back in their place.
    R"sql(
    CREATE TABLE digests (
        digest_id        INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id  TEXT NOT NULL REFERENCES conversations(conversation_id) ON DELETE CASCADE,
        text             TEXT NOT NULL,
        upto_seq         INTEGER NOT NULL,
        written_at       TEXT NOT NULL,
        written_by       TEXT
    );
    CREATE INDEX digests_by_conversation ON digests (conversation_id, digest_id);
    INSERT INTO digests (conversation_id, text, upto_seq, written_at, written_by)
        SELECT conversation_id, digest, digest_seq, COALESCE(digest_at, ''), digest_by
        FROM conversations WHERE digest IS NOT NULL;
    )sql",
    // 029 - which model is at work: per window (its client's hooks say so, or the
    // model itself when it checks in), per session as a fallback, and on every
    // message as it was when the message was written.
    R"sql(
    ALTER TABLE windows ADD COLUMN model TEXT;
    ALTER TABLE agent_sessions ADD COLUMN model TEXT;
    ALTER TABLE messages ADD COLUMN author_model TEXT;
    )sql",
    // 030 - windows whose model became known under 029 get it on what they wrote before, as
    // every window does from now on when its model is first known.
    R"sql(
    UPDATE messages SET author_model = (SELECT w.model FROM windows w WHERE w.window_id = messages.author_window_id)
    WHERE author_model IS NULL AND author_window_id IS NOT NULL;
    )sql",
    // 031 - under 029 a window's report was also kept for its whole session; a session's own
    // entry is only for what the application says in a call that no window is known for.
    R"sql(
    UPDATE agent_sessions SET model = NULL
    WHERE EXISTS (SELECT 1 FROM windows w WHERE w.session_id = agent_sessions.session_id);
    )sql",
    // 032 - when a window was last reminded of the messages that wait for its answer.
    R"sql(
    ALTER TABLE windows ADD COLUMN reminded_at TEXT;
    )sql",
    // 033 - signing in to the console with an account: the logins it issued (their digests
    // only) and the failed attempts that slow guessing down. The account itself is two settings.
    R"sql(
    CREATE TABLE operator_logins (
        token_hash TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        used_at    TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        remote     INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID;
    CREATE TABLE operator_login_failures (
        at     TEXT NOT NULL,
        remote INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX operator_login_failures_at ON operator_login_failures (remote, at);
    )sql",
    // 034 - a conversation that switched the service off for itself: since when, and who did it
    // (the conversation by a tool call or a line of a prompt, or the operator).
    R"sql(
    ALTER TABLE windows ADD COLUMN off_at TEXT;
    ALTER TABLE windows ADD COLUMN off_by TEXT;
    )sql",
    // 035 - the account a conversation runs under, when it is not its application's usual one:
    // the name of the folder a multi-account tool pointed the application at.
    R"sql(
    ALTER TABLE windows ADD COLUMN pool TEXT;
    )sql",
    // 036 - sessions that owe results: since when a reply that only says "received" no longer
    // settles what they were asked (NULL: any reply settles it, as before). The bot host is
    // such a session from now on: what it was asked before stays as it was settled. And which reply
    // answered which request, or that its asker withdrew it. And when a window was last told
    // by its hook that a digest falls to it.
    R"sql(
    ALTER TABLE agent_sessions ADD COLUMN result_required_since TEXT;
    UPDATE agent_sessions SET result_required_since = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE agent_id = 'agt_grok';
    CREATE TABLE message_answers (
      message_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('answered', 'withdrawn')),
      answer_message_id TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (message_id, session_id, kind)
    );
    ALTER TABLE windows ADD COLUMN digest_asked_at TEXT;
    )sql",
    // 037 - when a window was last told by its hook to open a channel for the task it runs
    // in the lobby.
    R"sql(
    ALTER TABLE windows ADD COLUMN channel_asked_at TEXT;
    )sql",
    // 038 - the operator's budget for waking a session: at most this many signals in any
    // hour and in any day (0: no limit). Each signal starts a run of the woken client. The
    // kind of a message that has to be acted on at once (data_request, colab_auth), which
    // is announced whatever the budget says. Per signal: after which message the urgent
    // ones it announced came (to announce them again while it did not get through), and
    // whether it was sent without an answer (it may have started a run all the same).
    // Per receipt: when a client's hook first put the message in front of the session's
    // model. That is not reading it (check_in still has it as unread), but the operator
    // sees that it reached the session.
    // And indexes on the columns that point at a message, so that deleting messages does
    // not search every table that may point at each of them.
    R"sql(
    ALTER TABLE agent_sessions ADD COLUMN wake_per_hour INTEGER NOT NULL DEFAULT 2;
    ALTER TABLE agent_sessions ADD COLUMN wake_per_day INTEGER NOT NULL DEFAULT 16;
    ALTER TABLE messages ADD COLUMN instant TEXT;
    ALTER TABLE wake_attempts ADD COLUMN urgent_from_rowid INTEGER;
    ALTER TABLE wake_attempts ADD COLUMN maybe_delivered INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE message_recipients ADD COLUMN shown_at TEXT;
    -- The messages a started window was handed (JSON array of ids): once it reports them
    -- delivered they count as shown to the session, and no other window of it is given them meanwhile.
    ALTER TABLE deliveries ADD COLUMN message_ids TEXT;
    CREATE INDEX messages_by_reply ON messages (reply_to_message_id);
    CREATE INDEX messages_by_forward ON messages (forwarded_from);
    CREATE INDEX progress_events_by_message ON progress_events (message_id);
    CREATE INDEX artifact_refs_by_message ON artifact_refs (message_id);
    CREATE INDEX message_artifacts_by_message ON message_artifacts (message_id);
    )sql",
    // A request the bot host took and has not answered for long: whether its requester was told.
    R"sql(
    ALTER TABLE bot_requests ADD COLUMN overdue_told INTEGER NOT NULL DEFAULT 0;
    -- What the host reported on a request it is still working on, when, and whether its requester saw it.
    ALTER TABLE bot_requests ADD COLUMN progress TEXT;
    ALTER TABLE bot_requests ADD COLUMN progress_at TEXT;
    ALTER TABLE bot_requests ADD COLUMN progress_seen INTEGER NOT NULL DEFAULT 1;
    )sql",
    // 040 - requester and operator withdrawal of an open bot request. Rebuild the
    // table because SQLite cannot alter the existing status CHECK constraint.
    R"sql(
    ALTER TABLE bot_requests RENAME TO bot_requests_before_withdraw;
    CREATE TABLE bot_requests (
        request_id            TEXT PRIMARY KEY,
        project_id            TEXT NOT NULL REFERENCES projects(project_id),
        requester_session_id  TEXT NOT NULL REFERENCES agent_sessions(session_id),
        host_session_id       TEXT NOT NULL REFERENCES agent_sessions(session_id),
        action                TEXT NOT NULL,
        bot                   TEXT,
        text                  TEXT,
        status                TEXT NOT NULL CHECK (status IN ('held', 'queued', 'taken', 'done', 'failed', 'rejected', 'withdrawn')),
        hold_reason           TEXT,
        result                TEXT,
        idempotency_key       TEXT NOT NULL,
        seen_by_requester     INTEGER NOT NULL DEFAULT 0,
        created_at            TEXT NOT NULL,
        taken_at              TEXT,
        finished_at           TEXT,
        delivery_attempt_id   INTEGER,
        overdue_told          INTEGER NOT NULL DEFAULT 0,
        progress              TEXT,
        progress_at           TEXT,
        progress_seen         INTEGER NOT NULL DEFAULT 1,
        withdrawn_at          TEXT,
        withdrawn_by          TEXT,
        withdraw_reason       TEXT,
        withdrawn_told        INTEGER NOT NULL DEFAULT 0,
        UNIQUE (requester_session_id, idempotency_key)
    );
    -- rowid is kept: wake hooks remember the last announced request by rowid.
    INSERT INTO bot_requests (
        rowid, request_id, project_id, requester_session_id, host_session_id, action, bot, text, status,
        hold_reason, result, idempotency_key, seen_by_requester, created_at, taken_at, finished_at,
        delivery_attempt_id, overdue_told, progress, progress_at, progress_seen
    ) SELECT rowid, request_id, project_id, requester_session_id, host_session_id, action, bot, text, status,
        hold_reason, result, idempotency_key, seen_by_requester, created_at, taken_at, finished_at,
        delivery_attempt_id, overdue_told, progress, progress_at, progress_seen
      FROM bot_requests_before_withdraw;
    DROP TABLE bot_requests_before_withdraw;
    CREATE INDEX bot_requests_by_host ON bot_requests (host_session_id, status, created_at);
    CREATE INDEX bot_requests_by_requester ON bot_requests (requester_session_id, created_at);
    )sql",
    // 041 - the register of working places (see places.hpp): every folder a session makes on
    // this computer or in a cloud store, what happened to it, and which copy each removal
    // relied on. A location has one live record; records and their log are never deleted.
    R"sql(
    CREATE TABLE places (
        place_id       TEXT PRIMARY KEY,
        parent_id      TEXT REFERENCES places(place_id),
        store          TEXT NOT NULL CHECK (store IN ('local', 'b2', 'drive', 'hpc', 'colab', 'thunder')),
        location       TEXT NOT NULL,
        location_key   TEXT NOT NULL,
        kind           TEXT NOT NULL CHECK (kind IN ('final', 'support', 'work', 'worktree', 'backup', 'trial', 'cache', 'task', 'env')),
        state          TEXT NOT NULL CHECK (state IN ('open', 'closed', 'cleaning', 'removed', 'kept', 'asking')),
        project        TEXT,
        paper          TEXT,
        task           TEXT,
        purpose        TEXT,
        session_id     TEXT,
        window_id      TEXT,
        owner          TEXT,
        created_at     TEXT NOT NULL,
        expires_at     TEXT,
        closed_at      TEXT,
        supersedes     TEXT,
        superseded_by  TEXT,
        backup_of      TEXT,
        bytes          INTEGER,
        files          INTEGER,
        measured_at    TEXT,
        transition     INTEGER NOT NULL DEFAULT 0,
        data           TEXT NOT NULL DEFAULT '{}',
        version        INTEGER NOT NULL DEFAULT 1,
        updated_at     TEXT NOT NULL
    );
    CREATE UNIQUE INDEX places_one_per_location ON places (location_key) WHERE state <> 'removed';
    CREATE INDEX places_by_owner ON places (session_id, window_id, state);
    CREATE INDEX places_by_task ON places (task) WHERE task IS NOT NULL;
    CREATE TABLE place_log (
        log_id    INTEGER PRIMARY KEY,
        place_id  TEXT NOT NULL REFERENCES places(place_id),
        at        TEXT NOT NULL,
        by_name   TEXT NOT NULL,
        action    TEXT NOT NULL,
        detail    TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX place_log_by_place ON place_log (place_id, log_id);
    -- for_key was or is to be removed because by_key holds the same content.
    CREATE TABLE place_vouches (
        for_key  TEXT NOT NULL,
        by_key   TEXT NOT NULL,
        plan_id  TEXT NOT NULL,
        state    TEXT NOT NULL CHECK (state IN ('planned', 'done')),
        at       TEXT NOT NULL,
        PRIMARY KEY (for_key, by_key, plan_id)
    ) WITHOUT ROWID;
    CREATE INDEX place_vouches_by_copy ON place_vouches (by_key);
    )sql",
};

}  // namespace

Statement::Statement(sqlite3* connection, std::string_view sql) {
    if (sqlite3_prepare_v2(connection, sql.data(), static_cast<int>(sql.size()), &handle_, nullptr) != SQLITE_OK) {
        throw_sqlite(connection, "prepare");
    }
}

Statement::~Statement() {
    sqlite3_finalize(handle_);
}

void Statement::bind(int index, std::string_view value) {
    if (sqlite3_bind_text(handle_, index, value.data(), static_cast<int>(value.size()), SQLITE_TRANSIENT) !=
        SQLITE_OK) {
        throw_sqlite(sqlite3_db_handle(handle_), "bind text");
    }
}

void Statement::bind(int index, std::int64_t value) {
    if (sqlite3_bind_int64(handle_, index, value) != SQLITE_OK) {
        throw_sqlite(sqlite3_db_handle(handle_), "bind integer");
    }
}

void Statement::bind(int index, double value) {
    if (sqlite3_bind_double(handle_, index, value) != SQLITE_OK) {
        throw_sqlite(sqlite3_db_handle(handle_), "bind real");
    }
}

void Statement::bind(int index, std::nullptr_t) {
    if (sqlite3_bind_null(handle_, index) != SQLITE_OK) {
        throw_sqlite(sqlite3_db_handle(handle_), "bind null");
    }
}

bool Statement::step() {
    const int result = sqlite3_step(handle_);
    if (result == SQLITE_ROW) {
        return true;
    }
    if (result != SQLITE_DONE) {
        throw_sqlite(sqlite3_db_handle(handle_), "step");
    }
    return false;
}

bool Statement::is_null(int column) const {
    return sqlite3_column_type(handle_, column) == SQLITE_NULL;
}

std::string Statement::text(int column) const {
    const auto* bytes = sqlite3_column_text(handle_, column);
    return bytes == nullptr
               ? std::string()
               : std::string(reinterpret_cast<const char*>(bytes),
                             static_cast<std::size_t>(sqlite3_column_bytes(handle_, column)));
}

std::optional<std::string> Statement::optional_text(int column) const {
    return is_null(column) ? std::nullopt : std::optional<std::string>(text(column));
}

std::int64_t Statement::integer(int column) const {
    return sqlite3_column_int64(handle_, column);
}

std::optional<std::int64_t> Statement::optional_integer(int column) const {
    return is_null(column) ? std::nullopt : std::optional<std::int64_t>(integer(column));
}

std::optional<double> Statement::optional_real(int column) const {
    return is_null(column) ? std::nullopt : std::optional<double>(sqlite3_column_double(handle_, column));
}

Database::Database(const std::filesystem::path& file) {
    if (file.has_parent_path()) {
        std::filesystem::create_directories(file.parent_path());
    }
    // u8string keeps non-ASCII Windows paths intact; SQLite expects UTF-8.
    const auto utf8 = file.u8string();
    if (sqlite3_open_v2(reinterpret_cast<const char*>(utf8.c_str()), &connection_,
                        SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX, nullptr) != SQLITE_OK) {
        const std::string reason = connection_ != nullptr ? sqlite3_errmsg(connection_) : "out of memory";
        sqlite3_close(connection_);
        throw std::runtime_error("cannot open database " + file.string() + ": " + reason);
    }
    sqlite3_busy_timeout(connection_, 5000);
    // 16 MB of pages are kept at hand: with SQLite's usual 2 MB every look at the messages goes to the disk again.
    script("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA cache_size = -16384;");
    migrate();
    indexes();
}

// Ways to find things, not data: made when they are missing, and without a schema version of
// their own, so that an earlier build still opens the same file.
void Database::indexes() {
    script(
        // A conversation's messages of a span of time, and how many there are of each kind.
        "CREATE INDEX IF NOT EXISTS messages_by_time ON messages (conversation_id, created_at, context);"
        // The windows that wrote something of which the model is not known yet, asked every minute.
        "CREATE INDEX IF NOT EXISTS messages_without_model ON messages (author_window_id, created_at) WHERE author_model IS NULL;"
        // A conversation by the id its application gives it, whichever session it belongs to.
        "CREATE INDEX IF NOT EXISTS windows_by_client_session ON windows (client_session, seen_at);"
        // What is told of a session's windows as a whole, without reading the windows.
        "CREATE INDEX IF NOT EXISTS windows_told ON windows (session_id, hooked, seen_at, runs, watch_seen_at, client_session);");
}

Database::~Database() {
    sqlite3_close(connection_);
}

void Database::script(const char* sql) {
    char* message = nullptr;
    if (sqlite3_exec(connection_, sql, nullptr, nullptr, &message) != SQLITE_OK) {
        const std::string reason = message != nullptr ? message : "unknown error";
        sqlite3_free(message);
        throw std::runtime_error("SQLite exec failed: " + reason);
    }
}

int Database::schema_version() {
    Statement statement = query("PRAGMA user_version");
    statement.step();
    return static_cast<int>(statement.integer(0));
}

void Database::migrate() {
    const int applied = schema_version();
    const int known = static_cast<int>(std::size(kMigrations));
    if (applied > known) {
        throw std::runtime_error("database schema version " + std::to_string(applied) +
                                 " is newer than this build supports (" + std::to_string(known) + ")");
    }
    for (int index = applied; index < known; ++index) {
        // Each migration and its version bump commit together or not at all.
        transaction([&] {
            script(kMigrations[index]);
            script(("PRAGMA user_version = " + std::to_string(index + 1)).c_str());
        });
    }
}

}  // namespace acm
