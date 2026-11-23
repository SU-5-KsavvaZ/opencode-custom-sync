#include "segment_tree.h"
#include <iostream>
#include <vector>
#include <cassert>

void test_min_tree() {
    std::cout << "Testing SegmentTreeMin..." << std::endl;
    std::vector<int> data = {1, 3, 2, 5, 4};
    SegmentTreeMin tree(data, std::numeric_limits<int>::max());
    
    assert(tree.query_min(0, 4) == 1);
    assert(tree.query_min(1, 3) == 2);
    assert(tree.query_min(2, 2) == 2);
    
    tree.update(2, 0);
    assert(tree.query_min(0, 4) == 0);
    
    tree.range_min_update(1, 3, 1);
    assert(tree.query_min(1, 3) == 1);
    
    std::cout << "  MIN tree: PASSED" << std::endl;
}

void test_max_tree() {
    std::cout << "Testing SegmentTreeMax..." << std::endl;
    std::vector<int> data = {1, 3, 2, 5, 4};
    SegmentTreeMax tree(data, std::numeric_limits<int>::min());
    
    assert(tree.query_max(0, 4) == 5);
    assert(tree.query_max(1, 3) == 5);
    assert(tree.query_max(2, 2) == 2);
    
    tree.update(2, 10);
    assert(tree.query_max(0, 4) == 10);
    
    tree.range_max_update(1, 3, 8);
    assert(tree.query_max(1, 3) == 8);
    
    std::cout << "  MAX tree: PASSED" << std::endl;
}

void test_sum_tree() {
    std::cout << "Testing SegmentTreeSum..." << std::endl;
    std::vector<int> data = {1, 2, 3, 4, 5};
    SegmentTreeSum tree(data, 0);
    
    assert(tree.query_sum(0, 4) == 15);
    assert(tree.query_sum(1, 3) == 9);
    assert(tree.query_sum(2, 2) == 3);
    
    tree.update(2, 10);
    assert(tree.query_sum(0, 4) == 22);
    
    tree.range_add(1, 3, 5);
    // [1, 7, 15, 9, 5] → query_sum(1,3) = 7 + 15 + 9 = 31
    assert(tree.query_sum(1, 3) == 31);
    
    std::cout << "  SUM tree: PASSED" << std::endl;
}

void test_xor_tree() {
    std::cout << "Testing SegmentTreeXor..." << std::endl;
    std::vector<int> data = {1, 2, 3, 4, 5};
    SegmentTreeXor tree(data, 0);
    
    assert(tree.query_xor(0, 4) == 1 ^ 2 ^ 3 ^ 4 ^ 5);
    assert(tree.query_xor(1, 3) == 2 ^ 3 ^ 4);
    assert(tree.query_xor(2, 2) == 3);
    
    tree.update(2, 10);
    assert(tree.query_xor(0, 4) == 1 ^ 2 ^ 10 ^ 4 ^ 5);
    
    std::cout << "  XOR tree: PASSED" << std::endl;
}

void test_base_tree() {
    std::cout << "Testing BaseSegmentTree..." << std::endl;
    std::vector<int> data = {1, 2, 3, 4, 5};
    BaseSegmentTree<int, std::function<int(const int&, const int&)>> tree(data, 
        [](const int& a, const int& b) { return a > b ? a : b; },
        std::numeric_limits<int>::min());
    
    assert(tree.query(0, 4) == 5);
    assert(tree.query(1, 3) == 4);
    
    tree.update(2, 10);
    assert(tree.query(0, 4) == 10);
    
    std::cout << "  Base tree: PASSED" << std::endl;
}

int main() {
    std::cout << "=== Segment Tree Tests ===" << std::endl;
    std::cout << std::endl;
    
    test_min_tree();
    test_max_tree();
    test_sum_tree();
    test_xor_tree();
    test_base_tree();
    
    std::cout << std::endl;
    std::cout << "=== All Tests PASSED ===" << std::endl;
    
    return 0;
}
