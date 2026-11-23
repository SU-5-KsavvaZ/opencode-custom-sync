#include "segment_tree.h"
#include <iostream>
#include <memory>
#include <vector>
#include <limits>

int main() {
    std::cout << "Debug test for point update..." << std::endl;
    std::vector<int> data = {1, 3, 2, 5, 4};
    
    std::unique_ptr<SegmentTreeMin> tree = std::make_unique<SegmentTreeMin>(data, std::numeric_limits<int>::max(), true);
    
    std::cout << "Initial: query_min(0, 4) = " << tree->query_min(0, 4) << std::endl;
    std::cout << "Expected: 1" << std::endl;
    
    std::cout << "\nBefore update:" << std::endl;
    std::cout << "  query_min(2, 2) = " << tree->query_min(2, 2) << std::endl;
    std::cout << "Expected: 2" << std::endl;
    
    std::cout << "\nCalling update(2, 0)..." << std::endl;
    std::cout << "  Before update: tree size = " << tree->get_size() << std::endl;
    std::cout << "  Before update: tree[1] = " << tree->get_tree()[1] << std::endl;
    std::cout << "  Before update: tree size (raw) = " << tree->get_tree().size() << std::endl;
    try {
        std::cout << "  Calling update(2, 0)..." << std::endl;
        tree->update(2, 0);
    } catch (const std::exception& e) {
        std::cout << "Exception in update: " << e.what() << std::endl;
        return 1;
    }
    
    std::cout << "\nAfter update:" << std::endl;
    std::cout << "  query_min(2, 2) = " << tree->query_min(2, 2) << std::endl;
    std::cout << "Expected: 0" << std::endl;
    
    std::cout << "  query_min(0, 4) = " << tree->query_min(0, 4) << std::endl;
    std::cout << "Expected: 0" << std::endl;
    
    return 0;
}
