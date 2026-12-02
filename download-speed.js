'use strict';

const http = require('node:http');
const https = require('node:https');

const REQUESTS = 10;
const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 120_000;
const KIB = 1024;
const MIB = KIB * KIB;
const SUMMARY_LABEL_WIDTH = 24;

function printUsage() {
  console.log(
    [
      'Использование: node download-speed.js <URL>',
      '',
      'Пример:',
      '  node download-speed.js https://example.com/big.jpg',
    ].join('\n'),
  );
}

function parseArgs(argv) {
  const [value, ...rest] = argv;

  if (value === '-h' || value === '--help') {
    return { help: true };
  }

  if (!value || rest.length > 0) {
    return { error: 'нужно передать ровно один URL' };
  }

  let url;
  try {
    url = new URL(value);
  } catch {
    return { error: `некорректный URL: ${value}` };
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { error: `поддерживаются только http:// и https://, получено ${url.protocol}` };
  }

  return { url: url.toString() };
}

function elapsedMs(startedAt) {
  return Number(process.hrtime.bigint() - startedAt) / 1e6;
}

function normalizeRequestError(err) {
  if (err.name === 'TimeoutError' || err.name === 'AbortError') {
    return new Error(`таймаут ${TIMEOUT_MS / 1000} с`);
  }
  return err;
}

function requestOnce(url, deadline) {
  return new Promise((resolve, reject) => {
    const remainingMs = deadline - Date.now();

    if (remainingMs <= 0) {
      reject(new Error('истёк общий таймаут запроса'));
      return;
    }

    const client = url.protocol === 'https:' ? https : http;
    let bytes = 0;
    let settled = false;

    const succeed = (value) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };

    const fail = (err) => {
      if (!settled) {
        settled = true;
        reject(normalizeRequestError(err));
      }
    };

    const req = client.get(
      url,
      {
        headers: {
          Accept: '*/*',
          'Accept-Encoding': 'identity',
          'User-Agent': 'download-speed/1.0',
        },
        signal: AbortSignal.timeout(remainingMs),
      },
      (res) => {
        const status = res.statusCode ?? 0;

        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();

          res.on('end', () => {
            try {
              succeed({ redirect: new URL(res.headers.location, url).toString() });
            } catch {
              fail(new Error(`некорректный Location в редиректе: ${res.headers.location}`));
            }
          });
          res.on('error', fail);
          return;
        }

        if (status < 200 || status >= 300) {
          res.resume();
          const statusText = res.statusMessage ? ` ${res.statusMessage}` : '';
          fail(new Error(`HTTP ${status}${statusText}`));
          return;
        }

        res.on('data', (chunk) => {
          bytes += chunk.length;
        });
        res.on('end', () => succeed({ bytes }));
        res.on('error', fail);
      },
    );

    req.on('error', fail);
  });
}

async function download(urlString) {
  const startedAt = process.hrtime.bigint();
  const deadline = Date.now() + TIMEOUT_MS;
  let currentUrl = urlString;

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    const result = await requestOnce(new URL(currentUrl), deadline);

    if (!result.redirect) {
      return { bytes: result.bytes, durationMs: elapsedMs(startedAt) };
    }

    currentUrl = result.redirect;
  }

  throw new Error(`слишком много редиректов (больше ${MAX_REDIRECTS})`);
}

function formatBytes(bytes) {
  if (bytes < KIB) {
    return `${bytes} B`;
  }

  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / KIB;
  let unit = 0;

  while (value >= KIB && unit < units.length - 1) {
    value /= KIB;
    unit += 1;
  }

  return `${value.toFixed(2)} ${units[unit]}`;
}

function formatTime(ms) {
  return ms < 1000 ? `${ms.toFixed(1)} ms` : `${(ms / 1000).toFixed(2)} s`;
}

function formatMegabytesPerSecond(bytesPerSecond) {
  return `${(bytesPerSecond / MIB).toFixed(2)} MB/s`;
}

function formatSpeed(bytesPerSecond) {
  const megabitsPerSecond = (bytesPerSecond * 8) / 1e6;
  return `${formatMegabytesPerSecond(bytesPerSecond)} (${megabitsPerSecond.toFixed(2)} Mbps)`;
}

function formatRow(label, value) {
  return `  ${label.padEnd(SUMMARY_LABEL_WIDTH)}${value}`;
}

function describeResult({ bytes, durationMs }) {
  const bytesPerSecond = bytes / (durationMs / 1000);
  return `${formatBytes(bytes)} за ${formatTime(durationMs)} (${formatMegabytesPerSecond(bytesPerSecond)})`;
}

function summarize(results) {
  const totalBytes = results.reduce((sum, result) => sum + result.bytes, 0);
  const totalMs = results.reduce((sum, result) => sum + result.durationMs, 0);

  return {
    totalBytes,
    totalMs,
    averageBytes: totalBytes / results.length,
    averageMs: totalMs / results.length,
    averageSpeed: totalBytes / (totalMs / 1000),
  };
}

function printSummary(results) {
  console.log('---');
  console.log('Итоги:');
  console.log(formatRow('Успешных запросов:', `${results.length}/${REQUESTS}`));

  if (results.length === 0) {
    console.log(formatRow('Средняя скорость:', 'не удалось измерить — все запросы завершились ошибкой'));
    return;
  }

  const summary = summarize(results);

  console.log(formatRow('Среднее время запроса:', formatTime(summary.averageMs)));
  console.log(formatRow('Средний объём ответа:', formatBytes(summary.averageBytes)));
  console.log(formatRow('Скачано всего:', formatBytes(summary.totalBytes)));
  console.log(formatRow('Общее время загрузки:', formatTime(summary.totalMs)));
  console.log(formatRow('Средняя скорость:', formatSpeed(summary.averageSpeed)));
}

async function measure(url) {
  console.log(`URL: ${url}`);
  console.log(`Количество запросов: ${REQUESTS}`);
  console.log('---');

  const results = [];

  for (let i = 1; i <= REQUESTS; i += 1) {
    process.stdout.write(`Запрос ${i}/${REQUESTS}... `);

    try {
      const result = await download(url);
      results.push(result);
      console.log(describeResult(result));
    } catch (err) {
      console.log(`ошибка: ${err.message}`);
    }
  }

  printSummary(results);

  return results.length > 0 ? 0 : 1;
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));

  if (parsed.help) {
    printUsage();
    return 0;
  }

  if (parsed.error) {
    console.error(`Ошибка: ${parsed.error}\n`);
    printUsage();
    return 2;
  }

  return measure(parsed.url);
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error(`Непредвиденная ошибка: ${err.stack || err.message}`);
    process.exitCode = 1;
  });
