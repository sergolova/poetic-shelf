/**
 * ==========================================================================
 * tests/quiz_test.js
 * Тесты отображения скрытого текста в режиме «Стихи сами себя не вспомнят».
 *
 * Метод renderQuizSecretText() загружается из реального assets/app.js через
 * node:vm вместе с escapeHtml() из assets/utilities.js, чтобы проверялся
 * браузерный код, а не его копия в тесте.
 *
 * Запуск:  npm test
 * ==========================================================================
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP_PATH = path.join(__dirname, '..', 'assets', 'app.js');
const UTILITIES_PATH = path.join(__dirname, '..', 'assets', 'utilities.js');
const INDEX_PATH = path.join(__dirname, '..', 'index.html');

const appSource = fs.readFileSync(APP_PATH, 'utf8');
const utilitiesSource = fs.readFileSync(UTILITIES_PATH, 'utf8');

/** Достаёт renderQuizSecretText() из app.js без выполнения класса и DOM. */
function loadRenderQuizSecretText() {
    const start = appSource.indexOf('    /** Оборачивает текст в скрытые плашки викторины');
    const end = appSource.indexOf('    /** Синхронизирует радиокнопки уровня', start);
    if (start < 0 || end < 0) throw new Error('В app.js не найден renderQuizSecretText()');
    const code = [
        utilitiesSource,
        `const quiz = { ${appSource.slice(start, end)} };`,
        ';quiz.renderQuizSecretText;'
    ].join('\n');
    const sandbox = { Map, Set };
    vm.createContext(sandbox);
    return vm.runInContext(code, sandbox, { filename: APP_PATH });
}

const renderQuizSecretText = loadRenderQuizSecretText();

/** Возвращает видимые по умолчанию буквы из разметки. */
function visibleLetters(html) {
    return [...html.matchAll(/<span class="memorize-char is-visible">([^<]+)<\/span>/gu)]
        .map(match => match[1]).join('');
}

test('уровень 1 скрывает строку целиком одной плашкой', () => {
    const html = renderQuizSecretText('Луч света', 1);
    assert.strictEqual((html.match(/class="one-line-quiz-secret"/gu) || []).length, 1);
    assert.strictEqual(visibleLetters(html), '');
    assert.ok(html.includes('class="memorize-char">Л<'));
});

test('уровень 2 скрывает каждое слово отдельно, оставляя пробелы', () => {
    const html = renderQuizSecretText('Луч света', 2);
    assert.strictEqual((html.match(/class="one-line-quiz-secret"/gu) || []).length, 2);
    assert.ok(html.includes('</span> <span class="one-line-quiz-secret">'));
    assert.strictEqual(visibleLetters(html), '');
});

test('уровень 3 оставляет пунктуацию видимой', () => {
    const html = renderQuizSecretText('Луч, свет!', 3);
    assert.ok(html.includes(','));
    assert.ok(html.includes('!'));
    assert.ok(!html.includes('<span class="one-line-quiz-secret">,</span>'));
});

test('уровень 4 открывает только первую букву первой строки', () => {
    const html = renderQuizSecretText('Луч ясный свет', 4);
    assert.strictEqual(visibleLetters(html), 'Л');
});

test('уровень 5 открывает первые буквы всех слов', () => {
    const html = renderQuizSecretText('Луч ясный свет', 5);
    assert.strictEqual(visibleLetters(html), 'Ляс');
});

test('уровень 6 открывает первые и последние буквы слов', () => {
    const html = renderQuizSecretText('Луч ясный свет', 6);
    assert.strictEqual(visibleLetters(html), 'Лчяйст');
});

test('экранирует HTML в скрытом тексте на всех уровнях', () => {
    for (let level = 1; level <= 6; level++) {
        const html = renderQuizSecretText('<img src=x onerror=alert(1)>', level);
        assert.ok(!html.includes('<img'));
        assert.ok(html.includes('&lt;'));
    }
});

test('в модальном окне викторины уровень находится в строке выбора тегов', () => {
    const html = fs.readFileSync(INDEX_PATH, 'utf8');
    const modalStart = html.indexOf('id="oneLineQuizModal"');
    const modalEnd = html.indexOf('id="libraryErrorsModal"', modalStart);
    const modal = html.slice(modalStart, modalEnd);
    const filterEnd = modal.indexOf('id="oneLineQuizAuthor"');
    const filterRow = modal.slice(modal.indexOf('class="one-line-quiz-tag-filter'), filterEnd);

    assert.ok(filterRow.includes('id="oneLineQuizTagToggle"'));
    assert.ok(filterRow.includes('one-line-quiz-level-controls'));
    assert.strictEqual((filterRow.match(/class="btn-check one-line-quiz-level-input"/gu) || []).length, 6);
});
