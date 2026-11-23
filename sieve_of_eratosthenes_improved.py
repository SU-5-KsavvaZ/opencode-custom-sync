"""
Улучшенная реализация решета Эратосфена.

Основные оптимизации:
1. Перебор только нечётных чисел
2. Срез bytearray для быстрой очистки
3. math.isqrt для точности
4. Несколько вариантов для разных сценариев
"""

from typing import List, Tuple, Union
import math


def sieve_of_eratosthenes_basic(n: int) -> List[int]:
    """
    Классическое решето с оптимизацией нечётных чисел.

    Сложность: O(n log log n) время, O(n) память.
    """
    if n < 2:
        return []

    is_prime = bytearray([1] * (n + 1))
    is_prime[0] = 0
    is_prime[1] = 0

    limit = math.isqrt(n)

    for i in range(3, limit + 1, 2):
        if is_prime[i]:
            is_prime[i*i : n + 1 : i*2] = bytearray([0]) * ((n - i*i) // (i*2) + 1)

    primes = [2]
    primes.extend(i for i in range(3, n + 1, 2) if is_prime[i])

    return primes


def sieve_of_eratosthenes_full(n: int) -> List[int]:
    """
    Классическое решето без оптимизации нечётных.

    Сложность: O(n log log n) время, O(n) память.
    """
    if n < 2:
        return []

    is_prime = bytearray([1] * (n + 1))
    is_prime[0] = 0
    is_prime[1] = 0

    limit = math.isqrt(n)

    for i in range(2, limit + 1):
        if is_prime[i]:
            is_prime[i*i : n + 1 : i] = bytearray([0]) * ((n - i*i) // i + 1)

    return [i for i in range(n + 1) if is_prime[i]]


def sieve_of_eratosthenes_with_flags(n: int) -> Tuple[List[int], bytearray]:
    """
    Возвращает и список простых, и массив флагов.
    """
    if n < 2:
        return [], bytearray()

    is_prime = bytearray([1] * (n + 1))
    is_prime[0] = 0
    is_prime[1] = 0

    limit = math.isqrt(n)

    for i in range(2, limit + 1):
        if is_prime[i]:
            is_prime[i*i : n + 1 : i] = bytearray([0]) * ((n - i*i) // i + 1)

    primes = [i for i in range(n + 1) if is_prime[i]]
    return primes, is_prime


def trial_division(n: int) -> bool:
    """
    Проверка простоты методом перебора делителей.

    Подходит для малых чисел или одиночных проверок.
    """
    if n < 2:
        return False
    if n == 2 or n == 3:
        return True
    if n % 2 == 0:
        return False

    limit = math.isqrt(n)
    i = 3
    while i <= limit:
        if n % i == 0:
            return False
        i += 2

    return True


def is_prime_cached(n: int) -> bool:
    """
    Быстрая проверка простоты с оптимизациями.
    """
    if n < 2:
        return False
    if n == 2:
        return True
    if n % 2 == 0:
        return False
    
    limit = math.isqrt(n)
    for i in range(3, limit + 1, 2):
        if n % i == 0:
            return False
    return True


def find_kth_prime(n: int) -> Union[int, None]:
    """
    Находит n-е простое число.
    """
    if n < 1:
        return None

    if n <= 6:
        estimates = [2, 3, 5, 7, 11, 13]
        if n <= len(estimates):
            return estimates[n - 1]

    estimate = int(n * (math.log(n) + math.log(math.log(n)))) + 3
    primes = sieve_of_eratosthenes_basic(estimate)

    if len(primes) >= n:
        return primes[n - 1]
    return None


def count_primes_up_to(n: int) -> int:
    """
    Считает количество простых чисел до n без полного списка.
    """
    if n < 2:
        return 0

    size = (n - 1) // 2
    is_prime = bytearray([1] * size)

    limit = math.isqrt(n)
    for i in range(1, limit):
        if is_prime[i]:
            start = (2 * i + 1) * (2 * i + 1)
            if start > n:
                break
            step = 2 * i + 1
            start_idx = i * step
            is_prime[start_idx : size : step] = bytearray([0]) * ((size - 1 - start_idx) // step + 1)

    return sum(is_prime) + 1


def primes_range(start: int, end: int) -> List[int]:
    """
    Находит простые числа в диапазоне [start, end].
    """
    if end < 2 or start > end:
        return []

    start = max(2, start)

    limit = math.isqrt(end)
    if limit < 2:
        limit = 2

    is_prime_small = bytearray([1] * (limit + 1))
    is_prime_small[0] = 0
    is_prime_small[1] = 0

    for i in range(2, limit + 1):
        if is_prime_small[i]:
            is_prime_small[i*i : limit + 1 : i] = bytearray([0]) * ((limit - i*i) // i + 1)

    size = end - start + 1
    is_prime = bytearray([1] * size)

    for i in range(2, limit + 1):
        if is_prime_small[i]:
            start_idx = max(i * i, ((start + i - 1) // i) * i)
            if start_idx > end:
                continue
            is_prime[start_idx - start : size : i] = bytearray([0]) * ((size - 1 - (start_idx - start)) // i + 1)

    if start <= 1:
        is_prime[0] = 0
    if start <= 2:
        is_prime[1] = 0

    return [start + i for i, p in enumerate(is_prime) if p]


if __name__ == "__main__":
    import time

    print("=" * 70)
    print("Бенчмарк решета Эратосфена")
    print("=" * 70)

    test_cases = [
        ("Малое n", 50),
        ("Среднее n", 10000),
        ("Большое n", 100000),
        ("Очень большое n", 1000000),
    ]

    for name, n in test_cases:
        print(f"\n{'=' * 50}")
        print(f"Тест: {name} (n = {n})")
        print("-" * 50)

        start = time.time()
        primes = sieve_of_eratosthenes_basic(n)
        time_basic = time.time() - start
        print(f"Базовое: {len(primes)} простых за {time_basic:.6f}s")

        start = time.time()
        primes, flags = sieve_of_eratosthenes_with_flags(n)
        time_flags = time.time() - start
        print(f"С флагами: {len(primes)} простых за {time_flags:.6f}s")

        # Проверка is_prime
        test_values = [2, 3, 5, 7, 100, 101, 103, 1000, 1009]
        for p in test_values:
            result = trial_division(p)
            expected = p in primes
            status = "OK" if result == expected else "FAIL"
            print(f"  {status} {p}: {result} (ожидается {expected})")
        
        time_check = time.time() - start
        print(f"Проверка trial_division: {time_check:.6f}s")

        start = time.time()
        count = count_primes_up_to(n)
        time_count = time.time() - start
        print(f"count_primes: {count} за {time_count:.6f}s")

        print(f"Первые 10: {primes[:10]}")
        print(f"Последние 10: {primes[-10:]}")

    # Тест find_kth_prime
    print("\n" + "=" * 70)
    print("Тест find_kth_prime:")
    for k in [1, 10, 100, 1000, 10000, 100000]:
        prime = find_kth_prime(k)
        print(f"  {k}-е простое число: {prime}")

    # Тест primes_range
    print("\n" + "=" * 70)
    print("Тест primes_range [1000, 1050]:")
    result = primes_range(1000, 1050)
    print(f"Простые: {result}")
    print(f"Количество: {len(result)}")

    print("\n" + "=" * 70)
    print("Сравнение методов:")
    print("=" * 70)
    print("1. sieve_basic - для получения списка простых")
    print("2. sieve_with_flags - если нужны флаги для проверок")
    print("3. trial_division - для одиночных проверок")
    print("4. count_primes - для подсчёта без списка")
    print("5. primes_range - для диапазонов (сегментированное решето)")
