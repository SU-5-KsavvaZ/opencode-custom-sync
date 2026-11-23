#include <iostream>
#include <conio.h>
#include <windows.h>
#include <vector>
#include <cstdlib>
#include <ctime>
#include <chrono>
#include <algorithm>

// Позиция на поле
struct Position {
    int x, y;
    bool operator==(const Position& other) const {
        return x == other.x && y == other.y;
    }
};

// Размер поля
const int COLS = 40;   // логических колонок
const int ROWS = 20;   // логических строк
const int INITIAL_SPEED = 150; // мс между кадрами

enum Direction { UP, DOWN, LEFT, RIGHT };

class SnakeGame {
private:
    std::vector<Position> snake;
    Position food;
    Direction direction;
    Direction nextDirection;
    int score;
    bool gameOver;
    int speed;
    bool wallWrap; // true = стены телепортируют, false = смерть от стен

    void drawFrame();
    void generateFood();
    void update();
    void handleInput();

public:
    SnakeGame();
    void run();
};

SnakeGame::SnakeGame() : direction(RIGHT), nextDirection(RIGHT), score(0),
                           gameOver(false), speed(INITIAL_SPEED), wallWrap(false) {
    // Начальная длина змейки — 3 сегмента
    snake.push_back({5, 5});
    snake.push_back({4, 5});
    snake.push_back({3, 5});
    generateFood();
}

void SnakeGame::generateFood() {
    do {
        food.x = rand() % (COLS - 2) + 1;
        food.y = rand() % (ROWS - 2) + 1;
    } while (std::find(snake.begin(), snake.end(), food) != snake.end());
}

void SnakeGame::drawFrame() {
    // Перемещаем курсор в начало
    COORD coord = {0, 0};
    SetConsoleCursorPosition(GetStdHandle(STD_OUTPUT_HANDLE), coord);

    // Верхняя рамка (каждая ячейка = 2 символа)
    std::cout << "+";
    for (int i = 0; i < COLS; i++) std::cout << "--";
    std::cout << "+\n";

    // Игровое поле (каждая ячейка = 2 символа)
    for (int y = 0; y < ROWS; y++) {
        std::cout << "|";
        for (int x = 0; x < COLS; x++) {
            char ch = ' ';

            // Граница змейки
            for (size_t i = 0; i < snake.size(); i++) {
                if (snake[i].x == x && snake[i].y == y) {
                    ch = (i == 0) ? 'O' : 'o';
                    break;
                }
            }

            if (ch == ' ' && food.x == x && food.y == y) {
                ch = '*';
            }

            // Каждый символ растягиваем в 2 колонки
            std::cout << ch << ch;
        }
        std::cout << "|\n";
    }

    // Нижняя рамка
    std::cout << "+";
    for (int i = 0; i < COLS; i++) std::cout << "--";
    std::cout << "+\n";

    // Счёт и управление
    std::cout << "\n  Счёт: " << score
              << "  |  Скорость: " << speed
              << "\n  Управление: WASD / Стрелки\n"
              << "  W - Вверх  S - Вниз  A - Влево  D - Вправо\n"
              << "  R - Стены: " << (wallWrap ? "телепорт" : "смерть")
              << "  |  Q - Выход\n"
              << "  Пробел - Пауза  ENTER - Перезапуск\n";
}

void SnakeGame::handleInput() {
    if (_kbhit()) {
        char key = _getch();
        switch (key) {
            case 'w': case 'W':
                if (direction != DOWN) nextDirection = UP;
                break;
            case 's': case 'S':
                if (direction != UP) nextDirection = DOWN;
                break;
            case 'a': case 'A':
                if (direction != RIGHT) nextDirection = LEFT;
                break;
            case 'd': case 'D':
                if (direction != LEFT) nextDirection = RIGHT;
                break;
            case 72: // Стрелка вверх
                if (direction != DOWN) nextDirection = UP;
                break;
            case 80: // Стрелка вниз
                if (direction != UP) nextDirection = DOWN;
                break;
            case 75: // Стрелка влево
                if (direction != RIGHT) nextDirection = LEFT;
                break;
            case 77: // Стрелка вправо
                if (direction != LEFT) nextDirection = RIGHT;
                break;
            case 'r': case 'R':
                wallWrap = !wallWrap;
                break;
            case 'q': case 'Q':
                gameOver = true;
                break;
            case ' ':
                // Пауза
                while (!_kbhit() || _getch() != ' ') {
                    drawFrame();
                    Sleep(100);
                }
                break;
            case 13: // Enter
                // Перезапуск
                *this = SnakeGame();
                return;
        }
    }
}

void SnakeGame::update() {
    direction = nextDirection;

    Position head = snake.front();

    switch (direction) {
        case UP:    head.y--; break;
        case DOWN:  head.y++; break;
        case LEFT:  head.x--; break;
        case RIGHT: head.x++; break;
    }

    // Обработка стен
    if (wallWrap) {
        if (head.x < 0) head.x = COLS - 1;
        if (head.x >= COLS) head.x = 0;
        if (head.y < 0) head.y = ROWS - 1;
        if (head.y >= ROWS) head.y = 0;
    } else {
        if (head.x < 0 || head.x >= COLS || head.y < 0 || head.y >= ROWS) {
            gameOver = true;
            return;
        }
    }

    // Проверка столкновения с собой
    for (const auto& segment : snake) {
        if (head == segment) {
            gameOver = true;
            return;
        }
    }

    snake.insert(snake.begin(), head);

    // Проверка еды
    if (head == food) {
        score += 10;
        speed = std::max(50, speed - 3); // Ускоряем, минимум 50 мс
        generateFood();
    } else {
        snake.pop_back();
    }
}

void SnakeGame::run() {
    // Скрываем курсор
    CONSOLE_CURSOR_INFO cursorInfo = {1, FALSE};
    SetConsoleCursorInfo(GetStdHandle(STD_OUTPUT_HANDLE), &cursorInfo);

    srand(time(nullptr));

    auto lastUpdate = std::chrono::steady_clock::now();

    while (!gameOver) {
        handleInput();
        drawFrame();

        auto now = std::chrono::steady_clock::now();
        if (std::chrono::duration_cast<std::chrono::milliseconds>(now - lastUpdate).count() >= speed) {
            update();
            lastUpdate = now;
        }

        Sleep(30); // Небольшая задержка для плавности
    }

    drawFrame();

    std::cout << "\n\n  ================================\n";
    std::cout << "          ИГРА ОКОНЧЕНА\n";
    std::cout << "  ================================\n\n";
    std::cout << "  Ваш счёт: " << score << "\n\n";
    std::cout << "  Нажмите ENTER для перезапуска\n";
    std::cout << "  Нажмите Q для выхода\n\n";

    while (true) {
        if (_kbhit()) {
            char key = _getch();
            if (key == 13) {
                *this = SnakeGame();
                run();
                return;
            } else if (key == 'q' || key == 'Q') {
                std::cout << "\n  Спасибо за игру!\n";
                return;
            }
        }
        Sleep(50);
    }
}

int main() {
    // Устанавливаем UTF-8 для консоли
    SetConsoleOutputCP(65001);
    SetConsoleCP(65001);

    std::cout << "========================================\n";
    std::cout << "       Добро пожаловать в Змейку!\n";
    std::cout << "========================================\n\n";
    std::cout << "Запускаю игру...\n";
    Sleep(1500);

    SnakeGame game;
    game.run();

    return 0;
}
