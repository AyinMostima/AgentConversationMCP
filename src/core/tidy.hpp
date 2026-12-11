#pragma once

// Tidying up: keeping what the store holds, and so what any read can reach, to
// what is still of use. Every kEverySeconds, unless the operator switched it off
// (tidy_days 0), and whenever the operator asks:
//
//   - Messages older than tidy_days are moved out of the store: each is written to
//     the archive and only then deleted, with everything that hangs on it. Stay:
//       what compacting kept in front of readers;
//       what is still owed to somebody (for kOpenRequestDays): a request to a
//       session that owes results which it has not delivered, and a message for
//       one session or window alone that it has not read yet;
//       a message that registered an artifact;
//       the latest message each window wrote in a direct conversation or a channel,
//       and the latest that named it there (they tell which windows it belongs to);
//       a message no digest covers yet, until it is twice as old.
//   - Conversations nobody wrote to for tidy_days are put away (archived): a task
//     channel without open tasks, a direct conversation (which comes back by
//     itself when one of the two writes again). Not one that still owes somebody
//     something as above, and never the lobby. Nothing in them is deleted; the
//     operator can restore them.
//   - Records that only matter for a while (events, hook deliveries, wake
//     attempts) are deleted after kRecordsDays.
//
// The archive: <data>/archive/<conversation_id>/<run id>-<batch>.jsonl, one JSON
// object per message with everything it said, who it was for, and what replied to
// it. Each batch makes new files, writes them through to the disk before the
// messages leave the store, and removes them again when it fails: a message is
// either still in the store or in a complete file. A batch moves at most `batch`
// messages, so the store is not held for long. A run that has more to do is kept
// as such in the store and goes on with the next call, also after a failure or a
// restart.

#include "common.hpp"
#include "conversation.hpp"
#include "database.hpp"
#include "event_log.hpp"

#include <filesystem>
#include <vector>

namespace acm {

class Tidy {
public:
    static constexpr std::int64_t kDefaultDays = 7;
    static constexpr std::int64_t kMostDays = 365;
    static constexpr std::int64_t kEverySeconds = 6 * 3600;
    static constexpr std::int64_t kRecordsDays = 30;
    static constexpr std::int64_t kOpenRequestDays = 30;
    static constexpr std::int64_t kBatch = 2000;

    Tidy(Database& database, EventLog& events, Conversations& conversations, std::filesystem::path archive_dir,
         Clock clock, std::int64_t batch = kBatch);

    // One batch: of the run under way when it has more to do, else of a new run when
    // one is due (force: a new run whatever the time; continuing: only the run under
    // way). Returns the run's record, with "more": true when another batch may have
    // work, or null when nothing ran.
    json run(bool force, bool continuing = false);

    // The operator's setting and what the last run did:
    // {days, every_hours, archive_dir, last: {at, archived_messages, put_away, pruned_records} | null}.
    json view();
    std::int64_t days();
    void set_days(std::int64_t days);

private:
    std::int64_t archive_messages(std::int64_t days, const std::string& stamp, std::vector<std::filesystem::path>& written,
                                  bool& more);
    std::int64_t put_away(std::int64_t days);
    std::int64_t prune_records();

    Database& database_;
    EventLog& events_;
    Conversations& conversations_;
    std::filesystem::path archive_dir_;
    Clock clock_;
    std::int64_t batch_;
};

}  // namespace acm
