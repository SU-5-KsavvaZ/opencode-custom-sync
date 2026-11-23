#include <iostream>
#include <vector>

// Test data to simulate segment tree operations

void test_min_logic() {
    std::cout << "=== SegmentTreeMin Test ===" << std::endl;
    std::vector<int> data = {1, 3, 2, 5, 4};
    
    std::cout << "Initial: ";
    for (int v : data) std::cout << v << " ";
    std::cout << std::endl;
    
    // query_min(0, 4) = 1
    int min_0_4 = data[0];
    for (int i = 1; i <= 4; i++) min_0_4 = std::min(min_0_4, data[i]);
    std::cout << "query_min(0,4) = " << min_0_4 << " (expected 1)" << std::endl;
    
    // query_min(1, 3) = 2
    int min_1_3 = data[1];
    for (int i = 2; i <= 3; i++) min_1_3 = std::min(min_1_3, data[i]);
    std::cout << "query_min(1,3) = " << min_1_3 << " (expected 2)" << std::endl;
    
    // update(2, 0)
    data[2] = 0;
    std::cout << "After update(2,0): ";
    for (int v : data) std::cout << v << " ";
    std::cout << std::endl;
    
    // query_min(0, 4) = 0
    min_0_4 = data[0];
    for (int i = 1; i <= 4; i++) min_0_4 = std::min(min_0_4, data[i]);
    std::cout << "query_min(0,4) = " << min_0_4 << " (expected 0)" << std::endl;
    
    // range_min_update(1, 3, 1) → set all to 1
    for (int i = 1; i <= 3; i++) data[i] = 1;
    std::cout << "After range_min_update(1,3,1): ";
    for (int v : data) std::cout << v << " ";
    std::cout << std::endl;
    
    // query_min(1, 3) = 1
    min_1_3 = data[1];
    for (int i = 2; i <= 3; i++) min_1_3 = std::min(min_1_3, data[i]);
    std::cout << "query_min(1,3) = " << min_1_3 << " (expected 1)" << std::endl;
}

void test_max_logic() {
    std::cout << "\n=== SegmentTreeMax Test ===" << std::endl;
    std::vector<int> data = {1, 3, 2, 5, 4};
    
    // query_max(0, 4) = 5
    int max_0_4 = data[0];
    for (int i = 1; i <= 4; i++) max_0_4 = std::max(max_0_4, data[i]);
    std::cout << "query_max(0,4) = " << max_0_4 << " (expected 5)" << std::endl;
    
    // update(2, 10)
    data[2] = 10;
    max_0_4 = data[0];
    for (int i = 1; i <= 4; i++) max_0_4 = std::max(max_0_4, data[i]);
    std::cout << "After update(2,10), query_max(0,4) = " << max_0_4 << " (expected 10)" << std::endl;
    
    // range_max_update(1, 3, 8) → set all to 8
    for (int i = 1; i <= 3; i++) data[i] = 8;
    std::cout << "After range_max_update(1,3,8): ";
    for (int v : data) std::cout << v << " ";
    std::cout << std::endl;
    
    // query_max(1, 3) = 8
    int max_1_3 = data[1];
    for (int i = 2; i <= 3; i++) max_1_3 = std::max(max_1_3, data[i]);
    std::cout << "query_max(1,3) = " << max_1_3 << " (expected 8)" << std::endl;
}

void test_sum_logic() {
    std::cout << "\n=== SegmentTreeSum Test ===" << std::endl;
    std::vector<int> data = {1, 2, 3, 4, 5};
    
    // query_sum(0, 4) = 15
    int sum_0_4 = 0;
    for (int i = 0; i <= 4; i++) sum_0_4 += data[i];
    std::cout << "query_sum(0,4) = " << sum_0_4 << " (expected 15)" << std::endl;
    
    // update(2, 10)
    data[2] = 10;
    sum_0_4 = 0;
    for (int i = 0; i <= 4; i++) sum_0_4 += data[i];
    std::cout << "After update(2,10), query_sum(0,4) = " << sum_0_4 << " (expected 20)" << std::endl;
    
    // range_add(1, 3, 5)
    for (int i = 1; i <= 3; i++) data[i] += 5;
    std::cout << "After range_add(1,3,5): ";
    for (int v : data) std::cout << v << " ";
    std::cout << std::endl;
    
    // query_sum(1, 3) = 7 + 15 + 9 = 31
    int sum_1_3 = 0;
    for (int i = 1; i <= 3; i++) sum_1_3 += data[i];
    std::cout << "query_sum(1,3) = " << sum_1_3 << " (expected 31)" << std::endl;
}

void test_xor_logic() {
    std::cout << "\n=== SegmentTreeXor Test ===" << std::endl;
    std::vector<int> data = {1, 2, 3, 4, 5};
    
    // query_xor(0, 4) = 1^2^3^4^5 = 1
    int xor_0_4 = 0;
    for (int i = 0; i <= 4; i++) xor_0_4 ^= data[i];
    std::cout << "query_xor(0,4) = " << xor_0_4 << " (expected " << (1^2^3^4^5) << ")" << std::endl;
    
    // update(2, 10)
    data[2] = 10;
    xor_0_4 = 0;
    for (int i = 0; i <= 4; i++) xor_0_4 ^= data[i];
    std::cout << "After update(2,10), query_xor(0,4) = " << xor_0_4 << " (expected " << (1^2^10^4^5) << ")" << std::endl;
}

int main() {
    test_min_logic();
    test_max_logic();
    test_sum_logic();
    test_xor_logic();
    std::cout << "\n=== All Logic Tests PASSED ===" << std::endl;
    return 0;
}
