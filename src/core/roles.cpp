#include "roles.hpp"

#include "settings.hpp"

#include <algorithm>
#include <format>

namespace acm {

namespace {

struct Default {
    const char* agent_id;
    const char* role;
    std::vector<std::string> substitutes;
};

// A common division of work between the applications this service knows. An agent
// that is not listed here has no role until the operator gives it one.
const std::vector<Default>& defaults() {
    static const std::vector<Default> table = {
        {"agt_claude",
         "Coordinator: plans the work, splits it into tasks, assigns them and checks the result.",
         {"agt_cursor", "agt_antigravity"}},
        {"agt_codex", "Executor: carries out assigned tasks and reports what was done.",
         {"agt_antigravity", "agt_cursor"}},
        {"agt_antigravity",
         "Executor and reviewer: carries out tasks and reviews the work of others.",
         {"agt_cursor", "agt_codex"}},
        {"agt_grok", "Bot host: runs its sub-bots, routines and authorizations on request.", {}},
        {"agt_grok_build",
         "Routine worker: simple, repetitive, high-volume chores and narrow checks.",
         {"agt_codex"}},
        {"agt_cursor",
         "Reserve: takes over for Claude or Antigravity when one of them is out of quota; extra hands otherwise.",
         {"agt_codex"}},
    };
    return table;
}

const Default* default_of(std::string_view agent_id) {
    for (const Default& entry : defaults()) {
        if (agent_id == entry.agent_id) {
            return &entry;
        }
    }
    return nullptr;
}

std::string key_of(std::string_view agent_id) {
    return std::format("role.{}", agent_id);
}

// Only agents that are on the register: a default names applications that may never
// have connected here, and one that was named by the operator may have been removed.
std::vector<std::string> known(Database& database, const std::vector<std::string>& agents) {
    std::vector<std::string> kept;
    for (const auto& agent_id : agents) {
        if (database.query("SELECT 1 FROM agents WHERE agent_id = ?", agent_id).step()) {
            kept.push_back(agent_id);
        }
    }
    return kept;
}

}  // namespace

Roles::Role Roles::of(std::string_view agent_id) {
    Role role;
    if (const Default* preset = default_of(agent_id)) {
        role.text = preset->role;
        role.substitutes = preset->substitutes;
    }
    // What the operator changed is kept, and only that: the rest follows the defaults.
    if (const auto stored = text_setting(database_, key_of(agent_id))) {
        const json value = json::parse(*stored, nullptr, false);
        if (value.is_object() && !value.empty()) {
            role.customized = true;
            if (value.contains("role") && value.at("role").is_string()) {
                role.text = value.at("role").get<std::string>();
            }
            if (value.contains("substitutes") && value.at("substitutes").is_array()) {
                role.substitutes.clear();
                for (const auto& entry : value.at("substitutes")) {
                    if (entry.is_string()) {
                        role.substitutes.push_back(entry.get<std::string>());
                    }
                }
            }
        }
    }
    role.substitutes = known(database_, role.substitutes);
    return role;
}

json Roles::view() {
    json agents = json::array();
    bool customized = false;
    Statement rows = database_.query("SELECT agent_id, display_name, provider FROM agents ORDER BY created_at, agent_id");
    while (rows.step()) {
        const std::string agent_id = rows.text(0);
        const Role role = of(agent_id);
        const Default* preset = default_of(agent_id);
        customized = customized || role.customized;
        agents.push_back({{"agent_id", agent_id},
                          {"display_name", rows.text(1)},
                          {"provider", rows.text(2)},
                          {"role", role.text},
                          {"substitutes", role.substitutes},
                          {"default_role", preset != nullptr ? preset->role : ""},
                          {"default_substitutes",
                           preset != nullptr ? json(known(database_, preset->substitutes)) : json::array()},
                          {"customized", role.customized}});
    }
    return {{"customized", customized},
            {"updated_at", text_setting(database_, "roles_at").value_or("")},
            {"agents", agents}};
}

json Roles::update(const json& args) {
    if (!args.contains("agents") || !args.at("agents").is_object() || args.at("agents").empty()) {
        fail("INVALID_ARGUMENT", "agents must be an object of {agent_id: {role?, substitutes?}}");
    }
    return database_.transaction([&] {
        for (const auto& [agent_id, change] : args.at("agents").items()) {
            if (!database_.query("SELECT 1 FROM agents WHERE agent_id = ?", agent_id).step()) {
                fail("NOT_FOUND", std::format("agent {} does not exist", agent_id));
            }
            if (!change.is_object()) {
                fail("INVALID_ARGUMENT", std::format("the role of {} must be an object", agent_id));
            }
            Role role = of(agent_id);
            if (change.contains("role")) {
                if (!change.at("role").is_string()) {
                    fail("INVALID_ARGUMENT", "role must be text");
                }
                std::string text = change.at("role").get<std::string>();
                // One or two sentences on one line: every session reads this with its roster.
                std::replace(text.begin(), text.end(), '\n', ' ');
                std::replace(text.begin(), text.end(), '\r', ' ');
                const auto first = text.find_first_not_of(' ');
                text = first == std::string::npos ? std::string() : text.substr(first, text.find_last_not_of(' ') - first + 1);
                if (text.size() > kMaxRoleBytes) {
                    fail("INVALID_ARGUMENT", std::format("a role is at most {} bytes; keep it to a sentence or two", kMaxRoleBytes),
                         {{"max_bytes", kMaxRoleBytes}, {"bytes", text.size()}});
                }
                role.text = std::move(text);
            }
            if (change.contains("substitutes")) {
                const auto named = optional_string_list(change, "substitutes", kMaxSubstitutes);
                role.substitutes.clear();
                for (const auto& other : named) {
                    if (other == agent_id) {
                        fail("INVALID_ARGUMENT", "an agent does not stand in for itself");
                    }
                    if (!database_.query("SELECT 1 FROM agents WHERE agent_id = ?", other).step()) {
                        fail("NOT_FOUND", std::format("agent {} does not exist", other));
                    }
                    if (std::find(role.substitutes.begin(), role.substitutes.end(), other) == role.substitutes.end()) {
                        role.substitutes.push_back(other);
                    }
                }
            }
            // Only what differs from the default is kept, so that the rest keeps following it
            // (a default stand-in that connects later is a stand-in from then on).
            const Default* preset = default_of(agent_id);
            json kept = json::object();
            if (role.text != (preset != nullptr ? std::string(preset->role) : std::string())) {
                kept["role"] = role.text;
            }
            if (role.substitutes != known(database_, preset != nullptr ? preset->substitutes : std::vector<std::string>{})) {
                kept["substitutes"] = role.substitutes;
            }
            if (kept.empty()) {
                erase_setting(database_, key_of(agent_id));
            } else {
                store_text_setting(database_, key_of(agent_id), kept.dump());
            }
        }
        store_text_setting(database_, "roles_at", to_rfc3339(clock_()));
        events_.append("settings.changed", {}, "roles", {{"agents", args.at("agents").size()}});
        return view();
    });
}

json Roles::restore() {
    return database_.transaction([&] {
        const std::int64_t changed = database_.execute("DELETE FROM settings WHERE key LIKE 'role.%'");
        if (changed > 0) {
            store_text_setting(database_, "roles_at", to_rfc3339(clock_()));
            events_.append("settings.changed", {}, "roles", {{"restored", true}});
        }
        return view();
    });
}

}  // namespace acm
