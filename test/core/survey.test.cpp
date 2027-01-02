#include "core/survey.hpp"
#include "test_support.hpp"

#include <catch2/catch_test_macros.hpp>

#include <filesystem>
#include <fstream>

using acm::json;
namespace fs = std::filesystem;

namespace {

struct Tree {
    fs::path root = fs::temp_directory_path() / ("acm-survey-" + acm::random_hex(6));
    Tree() { fs::create_directories(root); }
    ~Tree() {
        std::error_code ignored;
        fs::remove_all(root, ignored);
    }
    fs::path file(const std::string& path, std::size_t bytes) const {
        const fs::path at = root / path;
        fs::create_directories(at.parent_path());
        std::ofstream(at, std::ios::binary) << std::string(bytes, 'x');
        return at;
    }
    json look(int levels = 2, std::uint64_t least = 1, std::size_t most = 1000, std::vector<fs::path> closed = {}) const {
        return acm::survey::look({root, std::move(closed), levels, least, most, 4});
    }
};

const json* find(const json& node, std::initializer_list<const char*> path) {
    const json* at = &node;
    for (const char* name : path) {
        const json* next = nullptr;
        if (at->contains("k")) {
            for (const auto& each : at->at("k")) {
                if (each.at("n") == name) {
                    next = &each;
                }
            }
        }
        if (next == nullptr) {
            return nullptr;
        }
        at = next;
    }
    return at;
}

}  // namespace

TEST_CASE("every folder is added up, the largest first", "[survey]") {
    Tree tree;
    tree.file("small/a.bin", 20'000);
    tree.file("large/deep/b.bin", 300'000);
    tree.file("large/c.bin", 100'000);
    tree.file("top.bin", 50'000);
    fs::create_directories(tree.root / "empty");
    const json seen = tree.look();
    const json& all = seen.at("tree");
    REQUIRE(all.at("f") == 4);
    REQUIRE(all.at("d") == 4);
    REQUIRE(all.at("b").get<std::uint64_t>() >= 470'000);
    REQUIRE(all.at("o").get<std::uint64_t>() >= 50'000);
    REQUIRE(all.at("t").get<std::int64_t>() > 1'700'000'000);
    REQUIRE(all.at("k").at(0).at("n") == "large");
    REQUIRE(all.at("k").at(2).at("n") == "empty");
    REQUIRE(find(all, {"large", "deep"})->at("b").get<std::uint64_t>() >= 300'000);
    REQUIRE(seen.at("total").get<std::uint64_t>() > seen.at("free").get<std::uint64_t>());
    REQUIRE(seen.at("denied").empty());
}

TEST_CASE("a file with two names is counted once, and a link is not followed", "[survey]") {
    Tree tree;
    const fs::path file = tree.file("one/a.bin", 400'000);
    fs::create_directories(tree.root / "two");
    fs::create_hard_link(file, tree.root / "two" / "a.bin");
    const fs::path outside = tree.file("kept/b.bin", 200'000);
    const std::string junction = "cmd /c mklink /J \"" + (tree.root / "two" / "link").string() + "\" \"" + outside.parent_path().string() + "\" >nul";
    REQUIRE(std::system(junction.c_str()) == 0);
    const json seen = tree.look();
    const json& all = seen.at("tree");
    REQUIRE(all.at("b").get<std::uint64_t>() < 700'000);
    REQUIRE(all.at("s").get<std::uint64_t>() >= 400'000);
    REQUIRE(find(all, {"two"})->at("b") == 0);
    REQUIRE(find(all, {"two"})->at("l") == 1);
    fs::remove(tree.root / "two" / "link");
}

TEST_CASE("a folder of keys is named and not looked into", "[survey]") {
    Tree tree;
    tree.file("open/a.bin", 10'000);
    tree.file("keys/inner/secret.txt", 10'000);
    const json seen = tree.look(2, 1, 1000, {tree.root / "KEYS"});
    const json* keys = find(seen.at("tree"), {"keys"});
    REQUIRE(keys->at("c") == 1);
    REQUIRE(keys->at("f") == 0);
    REQUIRE_FALSE(keys->contains("k"));
    REQUIRE(seen.dump().find("inner") == std::string::npos);
}

TEST_CASE("deep folders are told while they are large, and only as many as there is room for", "[survey]") {
    Tree tree;
    for (int index = 0; index < 30; ++index) {
        tree.file("a/b/c" + std::to_string(index) + "/x.bin", static_cast<std::size_t>(10'000 * (index + 1)));
    }
    const json by_size = tree.look(2, 200'000);
    const json* inner = find(by_size.at("tree"), {"a", "b"});
    REQUIRE(inner->at("k").size() >= 11);
    REQUIRE(inner->at("k").size() + inner->at("m").get<std::size_t>() == 30);
    const json by_count = tree.look(2, 1, 8);
    const json* few = find(by_count.at("tree"), {"a", "b"});
    REQUIRE(few->at("k").size() == 5);
    REQUIRE(few->at("m") == 25);
    REQUIRE(few->at("k").at(0).at("n") == "c29");
    // What is not told one by one is in the sum all the same.
    REQUIRE(few->at("f") == 30);
}

TEST_CASE("only drives with a disk of their own are told", "[survey]") {
    const json all = acm::survey::drives();
    REQUIRE_FALSE(all.empty());
    for (const auto& each : all) {
        REQUIRE(each.at("drive").get<std::string>().size() == 2);
        REQUIRE(each.at("disk").get<int>() >= 0);
        REQUIRE(each.at("total").get<std::uint64_t>() > 0);
    }
}
