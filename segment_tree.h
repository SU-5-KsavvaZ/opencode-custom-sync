#ifndef SEGMENT_TREE_H
#define SEGMENT_TREE_H

#include <vector>
#include <functional>
#include <algorithm>
#include <iostream>
#include <cassert>
#include <limits>
#include <cstdint>

// ============================================================================
// БАЗОВЫЙ КЛАСС Сегментное Дерево (УНИВЕРСАЛЬНЫЙ)
// ============================================================================

template<typename T, typename Op = std::function<T(const T&, const T&)>>
class BaseSegmentTree {
protected:
    std::size_t n;
    mutable std::vector<T> tree;
    mutable std::vector<T> lazy;
    mutable std::vector<bool> has_lazy;
    Op op;
    T neutral;
    
    std::size_t left_child(std::size_t node) const {
        return 2 * node + 1;
    }
    
    std::size_t right_child(std::size_t node) const {
        return 2 * node + 2;
    }
    
    T merge(const T& a, const T& b) const {
        return op(a, b);
    }
    
    void apply_lazy(std::size_t node, T value) {
        lazy[node] = op(lazy[node], value);
        has_lazy[node] = true;
    }
    
    void reset_lazy(std::size_t node) {
        if (has_lazy[node]) {
            has_lazy[node] = false;
            lazy[node] = neutral;
        }
    }
    
    void push_lazy(std::size_t node) {
        if (has_lazy[node]) {
            apply_lazy(left_child(node), lazy[node]);
            apply_lazy(right_child(node), lazy[node]);
            reset_lazy(node);
        }
    }
    
    void build_recursive(std::size_t node, std::size_t start, std::size_t end, const std::vector<T>& data) {
        if (start == end) {
            tree[node] = data[start];
        } else {
            std::size_t mid = (start + end) / 2;
            build_recursive(left_child(node), start, mid, data);
            build_recursive(right_child(node), mid + 1, end, data);
            tree[node] = merge(tree[left_child(node)], tree[right_child(node)]);
        }
    }
    
    void update_node_value(std::size_t node, std::size_t start, std::size_t end, T value) {
        tree[node] = tree[node] + value;
    }
    
    void range_set_update_recursive(std::size_t node, std::size_t start, std::size_t end, 
                                    std::size_t l, std::size_t r, T value) {
        if (l > end || r < start) {
            return;
        }
        if (l <= start && end <= r) {
            lazy[node] = value;
            has_lazy[node] = true;
            tree[node] = value;
            return;
        }
        push_lazy(node);
        std::size_t mid = (start + end) / 2;
        range_set_update_recursive(left_child(node), start, mid, l, r, value);
        range_set_update_recursive(right_child(node), mid + 1, end, l, r, value);
        tree[node] = merge(tree[left_child(node)], tree[right_child(node)]);
    }
    
    void range_update_recursive(std::size_t node, std::size_t start, std::size_t end, 
                                std::size_t l, std::size_t r, T value) {
        if (l > end || r < start) {
            return;
        }
        if (l <= start && end <= r) {
            apply_lazy(node, value);
            update_node_value(node, start, end, value);
            return;
        }
        push_lazy(node);
        std::size_t mid = (start + end) / 2;
        range_update_recursive(left_child(node), start, mid, l, r, value);
        range_update_recursive(right_child(node), mid + 1, end, l, r, value);
        tree[node] = merge(tree[left_child(node)], tree[right_child(node)]);
    }
    
    void update_recursive(std::size_t node, std::size_t start, std::size_t end, 
                          std::size_t idx, T value) {
        if (start == end) {
            tree[node] = value;
        } else {
            std::size_t mid = (start + end) / 2;
            push_lazy(node);
            if (idx <= mid) {
                update_recursive(left_child(node), start, mid, idx, value);
            } else {
                update_recursive(right_child(node), mid + 1, end, idx, value);
            }
            tree[node] = merge(tree[left_child(node)], tree[right_child(node)]);
        }
    }
    
    T query_recursive(std::size_t node, std::size_t start, std::size_t end, 
                      std::size_t l, std::size_t r) {
        if (l > end || r < start) {
            return neutral;
        }
        if (l <= start && end <= r) {
            return tree[node];
        }
        push_lazy(node);
        std::size_t mid = (start + end) / 2;
        return merge(query_recursive(left_child(node), start, mid, l, r),
                     query_recursive(right_child(node), mid + 1, end, l, r));
    }
    
public:
    BaseSegmentTree(std::size_t size, Op operation, T neutral_element)
        : n(size), tree(4 * size, neutral_element), 
          lazy(4 * size, neutral_element), has_lazy(4 * size, false),
          op(operation), neutral(neutral_element)
    {
    }
    
    BaseSegmentTree(const std::vector<T>& data, Op operation, T neutral_element)
        : BaseSegmentTree(data.size(), operation, neutral_element) {
        build_recursive(1, 0, n - 1, data);
    }
    
    T query(std::size_t l, std::size_t r) {
        if (l > r || l >= n) return neutral;
        return query_recursive(1, 0, n - 1, l, r);
    }
    
    void update(std::size_t idx, T value) {
        if (idx >= n) return;
        update_recursive(1, 0, n - 1, idx, value);
    }
    
    void range_update(std::size_t l, std::size_t r, T value) {
        if (l > r || l >= n) return;
        range_update_recursive(1, 0, n - 1, l, r, value);
    }
    
    void range_set_update(std::size_t l, std::size_t r, T value) {
        if (l > r || l >= n) return;
        range_set_update_recursive(1, 0, n - 1, l, r, value);
    }
};

// ============================================================================
// СПЕЦИАЛИЗАЦИЯ ДЛЯ МИНИМУМА
// ============================================================================

class SegmentTreeMin : public BaseSegmentTree<int, std::function<int(const int&, const int&)>> {
public:
    using Base = BaseSegmentTree<int, std::function<int(const int&, const int&)>>;
    
    SegmentTreeMin(std::size_t size, int neutral_element)
        : Base(size, [](const int& a, const int& b) { return std::min(a, b); }, neutral_element)
    {
    }
    
    SegmentTreeMin(const std::vector<int>& data, int neutral_element)
        : Base(data, [](const int& a, const int& b) { return std::min(a, b); }, neutral_element)
    {
    }
    
    int query_min(std::size_t l, std::size_t r) {
        return this->query(l, r);
    }
    
    void update(std::size_t idx, int value) {
        Base::update(idx, value);
    }
    
    void range_min_update(std::size_t l, std::size_t r, int value) {
        if (l > r || l >= this->n) return;
        this->range_set_update(l, r, value);
    }
};

// ============================================================================
// СПЕЦИАЛИЗАЦИЯ ДЛЯ МАКСИМУМА
// ============================================================================

template<typename T>
class SegmentTreeMax : public BaseSegmentTree<T, std::function<T(const T&, const T&)>> {
public:
    using Base = BaseSegmentTree<T, std::function<T(const T&, const T&)>>;
    
    SegmentTreeMax(std::size_t size, T neutral_element)
        : Base(size, [](const T& a, const T& b) { return std::max(a, b); }, neutral_element)
    {
    }
    
    SegmentTreeMax(const std::vector<T>& data, T neutral_element)
        : Base(data, [](const T& a, const T& b) { return std::max(a, b); }, neutral_element)
    {
    }
    
    T query_max(std::size_t l, std::size_t r) {
        return this->query(l, r);
    }
    
    void update(std::size_t idx, T value) {
        Base::update(idx, value);
    }
    
    void range_max_update(std::size_t l, std::size_t r, T value) {
        if (l > r || l >= this->n) return;
        this->range_set_update(l, r, value);
    }
};

// ============================================================================
// СПЕЦИАЛИЗАЦИЯ ДЛЯ СУММЫ
// ============================================================================

template<typename T>
class SegmentTreeSum : public BaseSegmentTree<T, std::function<T(const T&, const T&)>> {
public:
    using Base = BaseSegmentTree<T, std::function<T(const T&, const T&)>>;
    
    SegmentTreeSum(std::size_t size, T neutral_element)
        : Base(size, [](const T& a, const T& b) { return a + b; }, neutral_element)
    {
    }
    
    SegmentTreeSum(const std::vector<T>& data, T neutral_element)
        : Base(data, [](const T& a, const T& b) { return a + b; }, neutral_element)
    {
    }
    
    T query_sum(std::size_t l, std::size_t r) {
        return this->query(l, r);
    }
    
    void update(std::size_t idx, T value) {
        Base::update(idx, value);
    }
    
    void range_add(std::size_t l, std::size_t r, T value) {
        if (l > r || l >= this->n) return;
        this->range_update(l, r, value);
    }
};

// ============================================================================
// СПЕЦИАЛИЗАЦИЯ ДЛЯ XOR
// ============================================================================

template<typename T>
class SegmentTreeXor : public BaseSegmentTree<T, std::function<T(const T&, const T&)>> {
public:
    using Base = BaseSegmentTree<T, std::function<T(const T&, const T&)>>;
    
    SegmentTreeXor(std::size_t size, T neutral_element)
        : Base(size, [](const T& a, const T& b) { return a ^ b; }, neutral_element)
    {
    }
    
    SegmentTreeXor(const std::vector<T>& data, T neutral_element)
        : Base(data, [](const T& a, const T& b) { return a ^ b; }, neutral_element)
    {
    }
    
    T query_xor(std::size_t l, std::size_t r) {
        return this->query(l, r);
    }
    
    void update(std::size_t idx, T value) {
        Base::update(idx, value);
    }
};

// ============================================================================
// УТИЛИТЫ
// ============================================================================

template<typename T>
SegmentTreeSum<T> create_sum_tree(const std::vector<T>& data) {
    return SegmentTreeSum<T>(data, 0);
}

SegmentTreeMin create_min_tree(const std::vector<int>& data) {
    return SegmentTreeMin(data, std::numeric_limits<int>::max());
}

template<typename T>
SegmentTreeMax<T> create_max_tree(const std::vector<T>& data) {
    return SegmentTreeMax<T>(data, std::numeric_limits<T>::min());
}

template<typename T>
SegmentTreeXor<T> create_xor_tree(const std::vector<T>& data) {
    return SegmentTreeXor<T>(data, 0);
}

#endif // SEGMENT_TREE_H
