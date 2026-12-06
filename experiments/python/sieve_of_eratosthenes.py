"""Решето Эратосфена — алгоритм поиска всех простых чисел до n."""


def sieve_of_eratosthenes(n: int) -> list[int]:
    """Возвращает список всех простых чисел, не превышающих n.

    Идея: вычёркиваем кратные каждого простого числа, начиная с его квадрата.
    Остальные числа — простые.

    Сложность: O(n log log n) по времени, O(n) по памяти.
    """
    if n < 2:
        return []

    # is_prime[i] == True означает, что i пока считается простым
    is_prime = [True] * (n + 1)
    is_prime[0] = is_prime[1] = False

    # Достаточно перебирать i до sqrt(n):
    # если у составного числа есть делитель, то хотя бы один из них <= sqrt(n)
    i = 2
    while i * i <= n:
        if is_prime[i]:
            # Вычёркиваем кратные i, начиная с i*i
            # (меньшие кратные уже вычеркнуты более простыми делителями)
            for j in range(i * i, n + 1, i):
                is_prime[j] = False
        i += 1

    return [num for num, prime in enumerate(is_prime) if prime]


if __name__ == "__main__":
    n = 50
    primes = sieve_of_eratosthenes(n)
    print(f"Простые числа до {n}:")
    print(primes)
