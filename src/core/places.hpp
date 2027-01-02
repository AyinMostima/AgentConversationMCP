// The register of working places: every folder an AI session makes, on this computer or in
// a store in the cloud, with who answers for it, what it is for and until when it is needed.
//
// This module keeps the records and decides who may change them. What is on the disk, what may
// be removed and how it is removed is the gateway's work (src/mcp/places.mjs): it asks here
// before it touches anything and writes here what it did.
//
//   - A location has one live record. A second one for the same place is refused, so two
//     sessions cannot both take a folder for theirs.
//   - A record belongs to the window that made it. That window, the owner of a place above it
//     and the operator may change it; nobody else. One without an owner can be claimed.
//   - Every change names the version it is based on. Of two that start from the same version
//     one fails with VERSION_CONFLICT: that is what makes only one of two cleaners succeed.
//   - A record is never deleted. What was removed stays as "removed", with its log.
//   - A copy that something else was removed for is written down (vouches), so that two copies
//     can never be each other's reason to go.
#pragma once

#include "common.hpp"
#include "database.hpp"
#include "event_log.hpp"
#include "identity.hpp"
#include "window.hpp"

namespace acm {

class Places {
public:
    static constexpr std::int64_t kMostListed = 20000;
    static constexpr std::size_t kMaxDataBytes = 64 * 1024;
    static constexpr std::size_t kDueListed = 3;

    Places(Database& database, EventLog& events, Clock clock)
        : database_(database), events_(events), clock_(std::move(clock)) {}

    // A new record. {location, location_key, store, kind, project?, paper?, task?, purpose?,
    // parent_id?, expires_at?, supersedes?, backup_of?, transition?, state?, data?}.
    // `session` null is the operator or the gateway itself: the record then has no owner
    // unless args name one (owner: {session_id, window_id, name}).
    // Fails PLACE_TAKEN with the record that holds the location.
    json add(const Session* session, const Window* window, const json& args);

    // Changes fields of a record: {place_id, expected_version, action, set: {...}, detail?}.
    // `action` and `detail` go to its log. Fails VERSION_CONFLICT, NOT_YOURS, NOT_FOUND.
    json change(const Session* session, const Window* window, const json& args);

    // A record without an owner becomes the caller's: {place_id}.
    json claim(const Session& session, const Window* window, const json& args);

    // {place_id} or {location_key}. `log` true adds what happened to it.
    json get(const json& args);

    // {mine?, project?, state?, kind?, store?, under?, due?, ownerless?, live?, limit?}. `under` is a
    // location_key: the place itself and everything registered below it.
    json list(const Session* session, const Window* window, const json& args);

    // {for_key, by_key, plan_id, state: "planned" | "done" | "dropped"}: what is or was removed
    // because of a copy, and where that copy is.
    json vouch(const json& args);
    // {key}: what relies on a copy that lies at, above or below `key`.
    json relied_on(const json& args);

    // For a check-in: what of this window's is past its date or waits for it. Null when nothing is.
    json due(const Session& session, const Window* window);

private:
    json row(std::string_view place_id);
    bool owns(std::string_view place_id, const Session& session, const Window* window);
    void log(std::string_view place_id, std::string_view by, std::string_view action, const json& detail);

    Database& database_;
    EventLog& events_;
    Clock clock_;
};

}  // namespace acm
