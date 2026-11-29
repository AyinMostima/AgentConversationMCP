// Reference roles: what the operator usually uses each agent for, and which
// agents take its kind of work when it is out of quota.
//
// This is a reference for the sessions, not a rule: what the user asks for in a
// conversation decides who does what. The built-in defaults describe a common
// division (one agent coordinates, others carry out and review, one takes the
// simple repetitive work, one is the reserve); the operator changes any of them
// at the console and can put the defaults back at once.
//
// Kept small on purpose, because every session reads it with its roster: a role
// is one or two sentences (kMaxRoleBytes), and an agent names at most
// kMaxSubstitutes others.
#pragma once

#include "common.hpp"
#include "database.hpp"
#include "event_log.hpp"

#include <optional>
#include <string>
#include <vector>

namespace acm {

class Roles {
public:
    static constexpr std::size_t kMaxRoleBytes = 400;
    static constexpr std::size_t kMaxSubstitutes = 4;

    Roles(Database& database, EventLog& events, Clock clock)
        : database_(database), events_(events), clock_(std::move(clock)) {}

    // What an agent is for and who stands in for it, as it is in force now.
    struct Role {
        std::string text;
        std::vector<std::string> substitutes;  // agent ids, in the order they are asked
        bool customized = false;
    };
    Role of(std::string_view agent_id);

    // Operator: every agent with its role {agent_id, display_name, provider, role,
    // substitutes, default_role, default_substitutes, customized}, and whether
    // anything differs from the defaults.
    json view();
    // Operator: {agents: {<agent_id>: {role?, substitutes?}}}. Only what is named changes.
    json update(const json& args);
    // Operator: the built-in defaults again, for every agent.
    json restore();

private:
    Database& database_;
    EventLog& events_;
    Clock clock_;
};

}  // namespace acm
