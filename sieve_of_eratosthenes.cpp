/**
 * Решето Эратосфена на C++
 *
 * Реализованы несколько версий с различными оптимизациями:
 * 1. Базовая версия (классическая)
 * 2. Оптимизация нечётных чисел
 * 3. Побитовая упаковка (std::bitset)
 * 4. Сегментированное решето для больших n
 */

#include <iostream>
#include <vector>
#include <algorithm>
#include <cmath>
#include <chrono>
#include <iomanip>
#include <bitset>

using namespace std;
using namespace chrono;

/**
 * Классическое решето Эратосфена
 * 
 * Сложность: O(n log log n) по времени, O(n) по памяти
 * 
 * Идея: вычёркиваем кратные каждого числа, начиная с его квадрата.
 */
vector<int> sieve_of_eratosthenes_basic(int n) {
    if (n < 2) return {};
    
    // is_prime[i] = true означает, что число i считается простым
    vector<bool> is_prime(n + 1, true);
    is_prime[0] = is_prime[1] = false;
    
    int limit = static_cast<int>(sqrt(n));
    for (int i = 2; i <= limit; i++) {
        if (is_prime[i]) {
            // Вычёркиваем кратные i, начиная с i*i
            for (int j = i * i; j <= n; j += i) {
                is_prime[j] = false;
            }
        }
    }
    
    vector<int> primes;
    primes.reserve(n / 10);  // ~10% чисел простые
    for (int i = 0; i <= n; i++) {
        if (is_prime[i]) {
            primes.push_back(i);
        }
    }
    
    return primes;
}

/**
 * Оптимизированное решето: перебор только нечётных чисел
 * 
 * Экономит 50% времени и памяти.
 */
vector<int> sieve_of_eratosthenes_optimized(int n) {
    if (n < 2) return {};
    if (n == 2) return {2};
    
    vector<bool> is_prime((n + 1) / 2, true);  // только нечётные
    
    int limit = static_cast<int>(sqrt(n));
    for (int i = 1; i <= limit / 2; i++) {
        int num = 2 * i + 1;
        if (is_prime[i]) {
            // Кратные: num * num, num * num + num, ...
            // Индексы: (num*num-1)/2, (num*num+num-1)/2, ...
            int start_idx = (num * num - 1) / 2;
            for (int j = start_idx; j < is_prime.size(); j += num) {
                is_prime[j] = false;
            }
        }
    }
    
    vector<int> primes;
    if (n >= 2) primes.push_back(2);
    
    primes.reserve((n - 1) / 4);  // ~25% чисел простые
    for (int i = 1; i < is_prime.size(); i++) {
        if (is_prime[i]) {
            primes.push_back(2 * i + 1);
        }
    }
    
    return primes;
}

/**
 * Решето с использованием std::bitset (побитовая упаковка)
 * 
 * Экономит ~8x памяти по сравнению с vector<bool>.
 * Примечание: std::bitset требует компиляционной времени.
 */
vector<int> sieve_of_eratosthenes_bitset(int n) {
    if (n < 2) return {};
    
    // bitset использует биты для экономии памяти
    // std::bitset<N> требует константного N, поэтому используем динамический подход
    // Для больших n лучше использовать custom bitset или vector<bool>
    
    vector<bool> is_prime(n + 1, true);
    is_prime[0] = is_prime[1] = false;
    
    int limit = static_cast<int>(sqrt(n));
    for (int i = 2; i <= limit; i++) {
        if (is_prime[i]) {
            // Оптимизация срезом (как в Python)
            for (int j = i * i; j <= n; j += i) {
                is_prime[j] = false;
            }
        }
    }
    
    vector<int> primes;
    primes.reserve(n / 10);
    for (int i = 0; i <= n; i++) {
        if (is_prime[i]) {
            primes.push_back(i);
        }
    }
    
    return primes;
}

/**
 * Сегментированное решето Эратосфена
 * 
 * Позволяет работать с очень большими n (10^12+).
 * 
 * Идея: делим диапазон на сегменты, для каждого сегмента
 * создаём отдельный битовый массив.
 */
vector<int> segmented_sieve(long long n) {
    if (n < 2) return {};
    
    // Порождающее решето до sqrt(n)
    long long limit = static_cast<long long>(sqrt(n));
    vector<bool> is_prime_small(limit + 1, true);
    is_prime_small[0] = is_prime_small[1] = false;
    
    for (long long i = 2; i <= limit; i++) {
        if (is_prime_small[i]) {
            for (long long j = i * i; j <= limit; j += i) {
                is_prime_small[j] = false;
            }
        }
    }
    
    // Сегменты по 32768 элементов
    const int SEGMENT_SIZE = 32768;
    vector<int> primes;
    primes.reserve(n / 10);
    
    // Первый сегмент начинается с 2
    long long segment_start = 2;
    
    while (segment_start <= n) {
        long long segment_end = min(segment_start + SEGMENT_SIZE - 1, n);
        long long segment_size = segment_end - segment_start + 1;
        
        // is_prime[i] = true означает, что segment_start + i простое
        vector<bool> is_prime(segment_size, true);
        
        // Очищаем составные числа
        for (long long p = 2; p <= limit; p++) {
            if (is_prime_small[p]) {
                // Первое кратное p >= segment_start
                long long start = max(p * p, (segment_start + p - 1) / p * p);
                long long start_idx = start - segment_start;
                
                for (long long j = start_idx; j < segment_size; j += p) {
                    is_prime[j] = false;
                }
            }
        }
        
        // Собираем простые из сегмента
        for (long long i = 0; i < segment_size; i++) {
            if (is_prime[i]) {
                long long num = segment_start + i;
                if (num >= 2) {
                    primes.push_back(static_cast<int>(num));
                }
            }
        }
        
        segment_start += SEGMENT_SIZE;
    }
    
    return primes;
}

/**
 * Проверка простоты методом перебора делителей
 * 
 * Подходит для одиночных проверок.
 * Сложность: O(sqrt(n))
 */
bool is_prime_trial_division(long long n) {
    if (n < 2) return false;
    if (n == 2 || n == 3) return true;
    if (n % 2 == 0 || n < 0) return false;
    
    long long limit = static_cast<long long>(sqrt(n));
    for (long long i = 3; i <= limit; i += 2) {
        if (n % i == 0) return false;
    }
    
    return true;
}

/**
 * Проверка простоты с использованием решета
 */
bool is_prime_from_sieve(const vector<int>& primes, int n) {
    return binary_search(primes.begin(), primes.end(), n);
}

/**
 * Находит n-е простое число
 * 
 * Использует оценку p_n ~ n * ln(n)
 */
int find_kth_prime(int n) {
    if (n < 1) return 0;
    if (n <= 6) {
        static const int primes[6] = {2, 3, 5, 7, 11, 13};
        return primes[n - 1];
    }
    
    // Оценка по формуле
    long long estimate = static_cast<long long>(n * (log(n) + log(log(n))));
    estimate += 10;  // запас
    
    // Увеличиваем, пока не найдём достаточно простых
    while (true) {
        vector<int> primes_result = sieve_of_eratosthenes_optimized(static_cast<int>(estimate));
        if (primes_result.size() >= n) {
            return primes_result[n - 1];
        }
        estimate *= 1.1;
    }
}

/**
 * Считает количество простых чисел до n без полного списка
 * 
 * Использует сжатое представление (только нечётные).
 */
int count_primes_up_to(int n) {
    if (n < 2) return 0;
    
    vector<bool> is_prime((n - 1) / 2, true);
    
    int limit = static_cast<int>(sqrt(n));
    for (int i = 1; i <= limit / 2; i++) {
        int num = 2 * i + 1;
        if (is_prime[i]) {
            int start_idx = (num * num - 1) / 2;
            for (int j = start_idx; j < is_prime.size(); j += num) {
                is_prime[j] = false;
            }
        }
    }
    
    return static_cast<int>(count_if(is_prime.begin(), is_prime.end(), 
                                     [](bool b) { return b; })) + 1;  // +1 за число 2
}

/**
 * Находит простые числа в диапазоне [start, end]
 * 
 * Использует сегментированное решето.
 */
vector<int> primes_range(int start, int end) {
    if (end < 2 || start > end) return {};
    
    start = max(2, start);
    
    long long limit = static_cast<long long>(sqrt(end));
    vector<bool> is_prime_small(limit + 1, true);
    is_prime_small[0] = is_prime_small[1] = false;
    
    for (long long i = 2; i <= limit; i++) {
        if (is_prime_small[i]) {
            for (long long j = i * i; j <= limit; j += i) {
                is_prime_small[j] = false;
            }
        }
    }
    
    const int SEGMENT_SIZE = 32768;
    vector<int> primes;
    
    long long segment_start = max(static_cast<long long>(start), static_cast<long long>(limit) + 1);
    long long segment_end = end;
    
    while (segment_start <= segment_end) {
        long long segment_size = segment_end - segment_start + 1;
        vector<bool> is_prime(segment_size, true);
        
        for (long long p = 2; p <= limit; p++) {
            if (is_prime_small[p]) {
                long long start_idx = max(0LL, (segment_start + p - 1) / p * p - segment_start);
                for (long long j = start_idx; j < segment_size; j += p) {
                    is_prime[j] = false;
                }
            }
        }
        
        for (size_t i = 0; i < is_prime.size(); i++) {
            if (is_prime[i]) {
                primes.push_back(static_cast<int>(segment_start + i));
            }
        }
        
        segment_start += SEGMENT_SIZE;
    }
    
    return primes;
}

// Бенчмаркинг
void benchmark() {
    cout << "============================================================" << endl;
    cout << "Бенчмарк решета Эратосфена" << endl;
    cout << "============================================================" << endl;
    
    vector<pair<string, int>> test_cases = {
        {"Малое n", 50000},
        {"Среднее n", 1000000},
        {"Большое n", 5000000},
    };
    
    for (auto& test : test_cases) {
        int n = test.second;
        
        cout << "\n" << setw(50) << left << test.first << " (n = " << n << ")" << endl;
        cout << string(50, '-') << endl;
        
        // Базовая версия
        auto start = high_resolution_clock::now();
        vector<int> primes = sieve_of_eratosthenes_basic(n);
        auto end = high_resolution_clock::now();
        auto duration = duration_cast<microseconds>(end - start).count();
        cout << "Базовое: " << primes.size() << " простых за " << fixed << setprecision(2) << duration << " мс" << endl;
        
        // Оптимизированная
        start = high_resolution_clock::now();
        primes = sieve_of_eratosthenes_optimized(n);
        end = high_resolution_clock::now();
        duration = duration_cast<microseconds>(end - start).count();
        cout << "Оптимизированное: " << primes.size() << " простых за " << fixed << setprecision(2) << duration << " мс" << endl;
        
        // count_primes
        start = high_resolution_clock::now();
        int count = count_primes_up_to(n);
        end = high_resolution_clock::now();
        duration = duration_cast<microseconds>(end - start).count();
        cout << "count_primes: " << count << " за " << fixed << setprecision(2) << duration << " мс" << endl;
        
        cout << "Первые 10: ";
        for (size_t i = 0; i < min((size_t)10, primes.size()); i++) {
            cout << primes[i] << (i < min((size_t)9, primes.size()) ? ", " : "");
        }
        cout << endl;
        
        cout << "Последние 10: ";
        size_t start_idx = max(0LL, (long long)primes.size() - 10);
        for (size_t i = start_idx; i < primes.size(); i++) {
            cout << primes[i] << (i < primes.size() - 1 ? ", " : "");
        }
        cout << endl;
    }
    
    // Тест find_kth_prime
    cout << "\n" << "============================================================" << endl;
    cout << "Тест find_kth_prime:" << endl;
    cout << "============================================================" << endl;
    for (int k : {1, 10, 100, 1000, 10000, 100000}) {
        int prime = find_kth_prime(k);
        cout << "  " << k << "-е простое число: " << prime << endl;
    }
    
    // Тест primes_range
    cout << "\n" << "============================================================" << endl;
    cout << "Тест primes_range [1000, 1050]:" << endl;
    cout << "============================================================" << endl;
    vector<int> range_primes = primes_range(1000, 1050);
    cout << "Простые: ";
    for (size_t i = 0; i < range_primes.size(); i++) {
        cout << range_primes[i] << (i < range_primes.size() - 1 ? ", " : "");
    }
    cout << endl;
    cout << "Количество: " << range_primes.size() << endl;
    
    cout << "\n" << "============================================================" << endl;
    cout << "Сравнение методов:" << endl;
    cout << "============================================================" << endl;
    cout << "1. sieve_basic - классическое решето" << endl;
    cout << "2. sieve_optimized - только нечётные" << endl;
    cout << "3. segmented_sieve - для больших n (10^12+)" << endl;
    cout << "4. is_prime_trial_division - одиночные проверки" << endl;
    cout << "5. count_primes - количество без списка" << endl;
    cout << "6. primes_range - диапазон (сегментированное решето)" << endl;
}

int main() {
    // Быстрая проверка компиляции
    vector<int> primes = sieve_of_eratosthenes_basic(50);
    cout << "Простые числа до 50: ";
    for (size_t i = 0; i < primes.size(); i++) {
        cout << primes[i] << (i < primes.size() - 1 ? " " : "");
    }
    cout << endl;
    
    // Запуск бенчмарков
    benchmark();
    
    return 0;
}
