'use strict';
// Сумма прописью. Формат результата сохранён как в макросе:
//   «1 234,56 (одна тысяча двести тридцать четыре рубля 56 копеек)»
// Ошибки исходной функции VBA исправлены: 20 000 000 → «двадцать миллионов», поддержаны сотни
// миллионов и миллиарды, при нулевых рублях выводится «ноль рублей».

const ONES_M = ['', 'один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять'];
const ONES_F = ['', 'одна', 'две', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять'];
const TEENS = ['десять', 'одиннадцать', 'двенадцать', 'тринадцать', 'четырнадцать', 'пятнадцать',
  'шестнадцать', 'семнадцать', 'восемнадцать', 'девятнадцать'];
const TENS = ['', '', 'двадцать', 'тридцать', 'сорок', 'пятьдесят', 'шестьдесят', 'семьдесят', 'восемьдесят', 'девяносто'];
const HUNDREDS = ['', 'сто', 'двести', 'триста', 'четыреста', 'пятьсот', 'шестьсот', 'семьсот', 'восемьсот', 'девятьсот'];

// [один, два-четыре, много, женский род]
const SCALES = [
  null,
  ['тысяча', 'тысячи', 'тысяч', true],
  ['миллион', 'миллиона', 'миллионов', false],
  ['миллиард', 'миллиарда', 'миллиардов', false],
];
const MAX_RUB = 999999999999;

function plural(num, one, few, many) {
  const lastTwo = num % 100;
  const lastOne = num % 10;
  if (lastTwo >= 11 && lastTwo <= 14) return many;
  if (lastOne === 1) return one;
  if (lastOne >= 2 && lastOne <= 4) return few;
  return many;
}
const rubWord = (n) => plural(n, 'рубль', 'рубля', 'рублей');
const kopWord = (n) => plural(n, 'копейка', 'копейки', 'копеек');

// Слова для числа 1..999 (feminine - для тысяч)
function triadWords(n, feminine) {
  const words = [];
  const h = Math.floor(n / 100);
  const t = Math.floor((n % 100) / 10);
  const o = n % 10;
  if (h) words.push(HUNDREDS[h]);
  if (t === 1) {
    words.push(TEENS[o]);
  } else {
    if (t) words.push(TENS[t]);
    if (o) words.push((feminine ? ONES_F : ONES_M)[o]);
  }
  return words;
}

function integerWords(n) {
  if (n === 0) return 'ноль';
  const parts = [];
  let scale = 0;
  let rest = n;
  while (rest > 0) {
    const triad = rest % 1000;
    rest = Math.floor(rest / 1000);
    if (triad) {
      const words = triadWords(triad, scale > 0 && SCALES[scale][3]);
      if (scale > 0) {
        const s = SCALES[scale];
        words.push(plural(triad, s[0], s[1], s[2]));
      }
      parts.unshift(words.join(' '));
    }
    scale++;
  }
  return parts.join(' ');
}

// Format(rub, "#,##0") с заменой разделителя тысяч на обычный пробел
function formatRub(rub) {
  return String(rub).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}

function sumInWords(n) {
  n = Number(n);
  if (!(n > 0)) return '0,00 (ноль рублей 00 копеек)';

  let rub = Math.floor(n);
  let kop = Math.floor((n - rub) * 100 + 0.5);
  if (kop === 100) { rub += 1; kop = 0; }
  if (rub > MAX_RUB) throw new RangeError('Сумма слишком велика для записи прописью: ' + n);

  const kopText = String(kop).padStart(2, '0');
  const words = `${integerWords(rub)} ${rubWord(rub)} ${kopText} ${kopWord(kop)}`;
  return `${formatRub(rub)},${kopText} (${words})`;
}

module.exports = { sumInWords, rubWord, kopWord };
