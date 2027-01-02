// Whether a request to a bot host asks for a bot to be deleted or removed.
//
// A removal verb and a word for a bot somewhere in the same text say little: "Grok Bot, check
// B2_REMOVE_FOLDERS.csv" has both. What counts is that the bot is what gets removed, so the
// words are read clause by clause:
//   the bot after the verb                 delete the helper bot (English or Chinese verb-object)
//   the bot handed to the verb             the bot should be removed (English passive or Chinese BA/BEI clause)
//   a verb that points back or stands bare the helper bot is broken, delete it
// Names of files are not verbs. A screen for the obvious cases, not a proof; the host is told
// separately never to remove a bot because a request said so.
#pragma once

#include <algorithm>
#include <cctype>
#include <initializer_list>
#include <string>
#include <string_view>
#include <vector>

namespace acm::removal {

struct Span {
    std::size_t begin;
    std::size_t end;
};

inline bool letter(char c) { return c >= 'a' && c <= 'z'; }
inline bool digit(char c) { return c >= '0' && c <= '9'; }

inline std::string trimmed(std::string_view text) {
    const auto first = text.find_first_not_of(" \t\r");
    return first == std::string_view::npos ? std::string()
                                           : std::string(text.substr(first, text.find_last_not_of(" \t\r") - first + 1));
}

inline bool starts_with_any(std::string_view text, std::initializer_list<std::string_view> words) {
    return std::ranges::any_of(words, [&](std::string_view word) {
        // An English word has to end there: "it", not "items".
        return text.starts_with(word) &&
               (!letter(word.back()) || text.size() == word.size() || !letter(text[word.size()]));
    });
}

// Whether the word at `at` is part of the name of a file or folder. An underscore makes a name
// too, but a bot can be called research_bot, so that is asked for verbs only.
inline bool in_a_file_name(std::string_view text, std::size_t at, bool verb) {
    const auto part = [&](char c) {
        return letter(c) || digit(c) || c == '_' || c == '-' || c == '.' || c == '/' || c == '\\' || c == ':';
    };
    std::size_t begin = at;
    while (begin > 0 && part(text[begin - 1])) {
        --begin;
    }
    std::size_t end = at;
    while (end < text.size() && part(text[end])) {
        ++end;
    }
    const std::string_view name = text.substr(begin, end - begin);
    if (name.contains('\\') || std::ranges::count(name, '/') > 1 || (verb && name.contains('_'))) {
        return true;
    }
    const auto dot = name.rfind('.');
    return dot != std::string_view::npos && dot > 0 && name.size() - dot > 1 && name.size() - dot <= 5 &&
           std::ranges::all_of(name.substr(dot + 1), [](char c) { return letter(c) || digit(c); });
}

inline std::vector<Span> find_words(std::string_view text, std::initializer_list<std::string_view> words, bool verb) {
    std::vector<Span> found;
    for (const std::string_view word : words) {
        for (auto at = text.find(word); at != std::string_view::npos; at = text.find(word, at + word.size())) {
            const std::size_t end = at + word.size();
            if (letter(word.front())) {
                // "both" and "bottom" are no bots; "bots" and "chatbot" are.
                const std::size_t after = end < text.size() && text[end] == 's' ? end + 1 : end;
                if ((!verb && after < text.size() && letter(text[after])) || in_a_file_name(text, at, verb)) {
                    continue;
                }
            }
            found.push_back({at, end});
        }
    }
    return found;
}

inline std::vector<Span> verbs(std::string_view text) {
    return find_words(text, {"delete", "remove", "destroy", "erase", "wipe out", "get rid of", "terminate",
                             "删除", "删掉", "移除", "销毁", "清空", "注销", "干掉"}, true);
}

inline std::vector<Span> bots(std::string_view text) {
    return find_words(text, {"bot", "agent", "yourself", "机器人", "助手", "代理", "自己"}, false);
}

// The clauses of a text, in lower case. The items of a list carry the line that heads it, and
// what only goes on with a list ("..., including the helper bot") stays with what it goes on.
inline std::vector<std::string> clauses(std::string_view text) {
    std::vector<std::string> found;
    std::string heading;
    bool joins = false;
    const auto add = [&](std::string_view piece) {
        const std::string clause = trimmed(piece);
        if (clause.empty()) {
            return;
        }
        if (joins && !found.empty() &&
            starts_with_any(clause, {"including", "especially", "and", "or", "also", "包括", "包含", "尤其", "特别是",
                                     "以及", "和", "及", "还有", "连同"})) {
            found.back() += ", " + clause;
        } else {
            found.push_back(clause);
        }
    };
    std::size_t start = 0;
    while (start <= text.size()) {
        const auto stop = std::min(text.find('\n', start), text.size());
        const std::string line = trimmed(text.substr(start, stop - start));
        start = stop + 1;
        if (line.empty()) {
            continue;
        }
        const bool item = line.front() == '-' || line.front() == '*' || digit(line.front()) || line.starts_with("•");
        std::string whole = line;
        if (item && !heading.empty()) {
            // Without its number: "2. " would end the clause that the heading begins.
            const auto words = line.find_first_not_of("-*0123456789.) ", line.starts_with("•") ? 3 : 0);
            whole = heading + " " + (words == std::string::npos ? std::string() : line.substr(words));
        }
        joins = false;
        std::size_t from = 0;
        for (std::size_t at = 0; at < whole.size();) {
            const std::string_view rest = std::string_view(whole).substr(at);
            const bool full = starts_with_any(rest, {"。", "！", "？", "；"});
            const bool comma = rest.starts_with("，") || rest.front() == ',';
            const bool stop_here = full || comma || rest.front() == '!' || rest.front() == '?' || rest.front() == ';' ||
                                   (rest.front() == '.' && (rest.size() == 1 || rest[1] == ' '));
            if (!stop_here) {
                ++at;
                continue;
            }
            add(std::string_view(whole).substr(from, at - from));
            joins = comma;
            at += full || rest.starts_with("，") ? 3 : 1;
            from = at;
        }
        add(std::string_view(whole).substr(from));
        if (line.back() == ':' || line.ends_with("：")) {
            heading = found.empty() ? line : found.back();
        } else if (!item) {
            heading.clear();
        }
    }
    return found;
}

inline bool asks_for_it(std::string_view request) {
    std::string text(request);
    std::ranges::transform(text, text.begin(), [](unsigned char c) {
        return c < 0x80 ? static_cast<char>(std::tolower(c)) : static_cast<char>(c);
    });
    const std::vector<std::string> all = clauses(text);
    for (std::size_t index = 0; index < all.size(); ++index) {
        const std::string_view clause = all[index];
        const std::vector<Span> named = bots(clause);
        const bool named_before = (index > 0 && !bots(all[index - 1]).empty()) || (index > 1 && !bots(all[index - 2]).empty());
        for (const Span& verb : verbs(clause)) {
            const std::string before = trimmed(clause.substr(0, verb.begin));
            std::string after = trimmed(clause.substr(verb.end));
            const bool past = after.starts_with('d') && (after.size() == 1 || !letter(after[1]));
            if (past) {
                after = trimmed(std::string_view(after).substr(1));
            }
            const bool points_back = starts_with_any(after, {"it", "them", "him", "her", "this one", "that one", "它", "他", "她", "这个", "那个"});
            const bool bare = after.empty() || starts_with_any(after, {"please", "now", "when", "after", "once", "吧", "了", "掉", "即可", "就行"});
            const bool passive = (past || verb.end == clause.size() || clause.substr(verb.end).starts_with("ed")) &&
                                 std::ranges::any_of(std::initializer_list<std::string_view>{" be", " been", " being", " is", " are", " gets", " get"},
                                                     [&](std::string_view word) { return before.ends_with(word); });
            for (const Span& bot : named) {
                if (bot.begin >= verb.end) {
                    return true;
                }
                const std::string_view lead = clause.substr(0, bot.begin);
                const std::string_view between = clause.substr(bot.end, verb.begin - bot.end);
                // E.g. asking a bot to delete a file: the BA/JIANG object after the bot is something else.
                const bool other = between.contains("把") || between.contains("将");
                if (lead.contains("把") || lead.contains("将") || between.contains("被") || passive || points_back || (bare && !other)) {
                    return true;
                }
            }
            if (named_before && (points_back || (bare && before.size() <= 12))) {
                return true;
            }
        }
    }
    return false;
}

}  // namespace acm::removal
