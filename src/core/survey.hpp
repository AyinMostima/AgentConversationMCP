// A look over the folders of this computer: how much each holds, how many files,
// when something in it last changed. It reads names, sizes and dates and nothing
// else: no file is opened, nothing is written. `acm-core survey` runs it in a
// process of its own, so that the service does not wait for a disk.
#pragma once

#include "common.hpp"

#include <cstdint>
#include <filesystem>
#include <string>
#include <vector>

namespace acm::survey {

struct Options {
    std::filesystem::path root;
    // Folders that are named and not looked into: keys and sign-ins.
    std::vector<std::filesystem::path> closed;
    // A folder deeper than this is told only when it holds at least `least` bytes.
    int levels = 2;
    std::uint64_t least = 16ull * 1024 * 1024;
    // At most this many folders are told; the smallest of the deep ones go first.
    std::size_t most = 6000;
    // How many folders are read at the same time.
    unsigned readers = 6;
};

// {root, at, ms, used, free, total, denied: [path], tree: node}. A node is short, there are
// thousands: n name, b bytes on the disk, o of those directly in it, f files, d folders below,
// t when something last changed (seconds), s bytes that count elsewhere (a file with several
// names is counted once), x folders that could not be read, l links that were not followed,
// m folders in it that are not told, c: it was not looked into, k the folders in it.
json look(const Options& options);

// The drives of this computer: [{drive, disk, total, free, label}]. A drive without a disk of
// its own (a mounted cloud, a virtual one) is not among them, nor one that is taken out and put in.
json drives();

// `acm-core survey --drives`, or `acm-core survey --root <folder> [--closed <folder>]... [--levels n]
// [--least bytes] [--most n] [--readers n]`: the answer as one line of JSON.
int main(int argc, wchar_t** argv);

}  // namespace acm::survey
